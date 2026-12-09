import * as fs from 'fs';
import path from 'path';
import { ZephyrApplication } from '../../models/ZephyrApplication';
import { ZephyrBuildConfig } from '../../models/ZephyrBuildConfig';
import { WestWorkspace } from '../../models/WestWorkspace';
import { mergeOpenocdBuildFlag } from '../debugTools/debugToolSelectionUtils';
import {
  classifyShell,
  getConfiguredVenvPath,
  getShellExe,
  makeConfiguredVariableResolver,
  normalizeEnvVarsForShell,
  normalizePathForShell,
  RawEnvVars,
} from '../execUtils';
import { prependRustBinPath } from '../../models/ToolchainInstallations';
import { tryGetZephyrSdkInstallation } from '../utils';
import { composeCmakeSettingsScript, getCmakeSettingsFilePath, settingsSetInWestArgs, withoutCmakeSettings } from './cmakeSettingsFile';
import { expandAndNormalizeWestArgs, getWestBuildSourceDirArgValue, hasWestBuildSourceDirArg, splitWestBuildArgs } from './westArgUtils';
import { getWestBuildStatePath, needsPristineRebuild, WEST_BUILD_STATE_FORMAT_VERSION, WestBuildState } from './westBuildState';

export interface PrepareWestBuildExecutionOptions {
  pristine: 'never' | 'always';
  rawWestArgsOverride?: string;
  additionalWestArgs?: string;
  additionalCmakeArgs?: string;
  target?: string;
  /** Run only the CMake configure stage (west build --cmake-only); never compiles. */
  cmakeOnly?: boolean;
  /** The shell the command is for; the default terminal profile's when omitted. */
  shellKind?: string;
}

export interface CmakeSettingsFile {
  path: string;
  content: string;
}

export interface PreparedWestBuildExecution {
  command: string;
  env: Record<string, string>;
  buildDirPath: string;
  buildState: WestBuildState;
  needsConfigure: boolean;
  /** The file the command passes to CMake with -C, to write before it runs; only when it configures. */
  cmakeSettingsFile?: CmakeSettingsFile;
}

export function prepareWestBuildExecution(
  zephyrProject: ZephyrApplication,
  westWorkspace: WestWorkspace,
  buildConfig: ZephyrBuildConfig,
  runOptions: PrepareWestBuildExecutionOptions,
): PreparedWestBuildExecution {
  const shellKind = runOptions.shellKind ?? classifyShell(getShellExe());
  const buildDirPath = path.join(zephyrProject.appRootPath, 'build', buildConfig.name);
  const buildDir = normalizePathForShell(shellKind, buildDirPath);
  const rawWestArgs = runOptions.rawWestArgsOverride && runOptions.rawWestArgsOverride.length > 0
    ? runOptions.rawWestArgsOverride
    : buildConfig.westArgs;
  // OPENOCD detection runs on the raw string; expansion cannot add or remove
  // an OPENOCD token, and the formatted -D flags must not be re-processed.
  const effectiveWestFlagsD = mergeOpenocdBuildFlag(zephyrProject, rawWestArgs, buildConfig.westFlagsD);
  // Expand ${workspaceFolder}/... ourselves so the VS Code task system has
  // nothing left to substitute into unquoted backslash paths inside the
  // shell command string (bash eats those backslashes as escapes).
  const expandOptions = {
    shellKind,
    resolveVariable: makeConfiguredVariableResolver(zephyrProject.appWorkspaceFolder),
  };
  const expandedWestArgs = expandAndNormalizeWestArgs(rawWestArgs, expandOptions);
  const splitArgs = splitWestBuildArgs(expandedWestArgs, effectiveWestFlagsD);
  const westArgs = [splitArgs.westArgs, expandAndNormalizeWestArgs(runOptions.additionalWestArgs, expandOptions)].filter(Boolean).join(' ').trim();
  const cmakeArgs = [splitArgs.cmakeArgs, expandAndNormalizeWestArgs(runOptions.additionalCmakeArgs, expandOptions)].filter(Boolean).join(' ').trim();
  const includeDefaultSourceDir = !hasWestBuildSourceDirArg(westArgs);

  // The persisted build state records the RAW (unexpanded, shell-independent)
  // args: the expanded form varies with the default terminal profile (C:/ vs
  // C:\), and storing it would spuriously force a CMake reconfigure on every
  // profile switch and on upgrade from state written by older versions.
  const rawSplitArgs = splitWestBuildArgs(rawWestArgs, effectiveWestFlagsD);
  const stateCmakeArgs = [rawSplitArgs.cmakeArgs, runOptions.additionalCmakeArgs].filter(Boolean).join(' ').trim();
  const stateSourceDirOverride = getWestBuildSourceDirArgValue(
    [rawSplitArgs.westArgs, runOptions.additionalWestArgs].filter(Boolean).join(' ').trim(),
  );

  const rawEnvVars = buildConfig.envVars as RawEnvVars;
  const normEnvVars = normalizeEnvVarsForShell(rawEnvVars, shellKind);

  const sysbuildEnabled =
    typeof buildConfig.sysbuild === 'string'
      ? buildConfig.sysbuild.toLowerCase() === 'true'
      : Boolean(buildConfig.sysbuild);

  const snippets = Array.isArray(buildConfig.envVars?.['SNIPPETS'])
    ? [...buildConfig.envVars['SNIPPETS']]
    : [];
  const snippetsFlag = snippets.length > 0
    ? snippets.map(s => ` -S ${s}`).join('')
    : '';

  const toolchainEnv = zephyrProject.getToolchainEnv();
  const sdkEnv = tryGetZephyrSdkInstallation(zephyrProject.zephyrSdkPath)?.buildEnv ?? {};
  const workspaceEnv = westWorkspace.buildEnv;
  const buildState = createWestBuildState(
    buildConfig.boardIdentifier,
    sysbuildEnabled,
    snippets,
    stateCmakeArgs,
    rawEnvVars,
    toolchainEnv,
    sdkEnv,
    workspaceEnv,
    stateSourceDirOverride,
  );

  const buildDirConfigured = hasWestBuildConfiguration(buildDirPath);
  const previousState = readWestBuildState(buildDirPath);
  const stateChanged = !buildStatesMatch(previousState, buildState);
  // A change CMake cannot apply to the configured folder (board, toolchain, sysbuild...) rebuilds from scratch.
  const pristine = buildDirConfigured && needsPristineRebuild(previousState, buildState) ? 'always' : runOptions.pristine;
  const needsConfigure = pristine === 'always' || !buildDirConfigured || stateChanged;

  const venvPath = zephyrProject.venvPath ?? getConfiguredVenvPath(zephyrProject.appWorkspaceFolder) ?? '';
  const baseEnv = { ...sdkEnv, ...workspaceEnv, ...toolchainEnv };
  // The build configuration settings reach CMake through a -C file, never the environment
  // (see CMAKE_SETTING_KEYS); a setting the user passes in the west arguments wins.
  const cmakeSettingsFile: CmakeSettingsFile | undefined = needsConfigure
    ? {
      path: getCmakeSettingsFilePath(buildDirPath),
      content: composeCmakeSettingsScript(rawEnvVars, settingsSetInWestArgs(westArgs, cmakeArgs)),
    }
    : undefined;
  const configureEnv = needsConfigure ? withoutCmakeSettings(normEnvVars) : {};
  const configureCmakeArgs = [
    cmakeArgs,
    cmakeSettingsFile ? `-C "${normalizePathForShell(shellKind, cmakeSettingsFile.path)}"` : '',
  ].filter(Boolean).join(' ');

  const rustBinPath = zephyrProject.selectedRustToolchainInstallation?.binPath;
  const venvBinPath = venvPath && sysbuildEnabled
    ? path.join(venvPath, process.platform === 'win32' ? 'Scripts' : 'bin')
    : undefined;

  let env: Record<string, string>;
  if (rustBinPath) {
    // cargo must be reachable on PATH for rust_cargo_application().
    env = prependRustBinPath({ ...configureEnv, ...baseEnv }, rustBinPath);
    if (venvBinPath) {
      env.PATH = `${venvBinPath}${path.delimiter}${env.PATH}`;
    }
  } else if (venvBinPath) {
    env = {
      ...configureEnv,
      ...baseEnv,
      PATH: `${venvBinPath}${path.delimiter}${baseEnv.PATH ?? ''}`,
    };
  } else {
    env = { ...configureEnv, ...baseEnv };
  }

  const command =
    `west build` +
    (runOptions.target ? ` -t ${runOptions.target}` : '') +
    (runOptions.cmakeOnly ? ' --cmake-only' : '') +
    ` --pristine ${pristine}` +
    (needsConfigure && buildDirConfigured ? ' --cmake' : '') +
    (needsConfigure ? ` --board ${buildConfig.boardIdentifier}` : '') +
    ` --build-dir "${buildDir}"` +
    (needsConfigure && sysbuildEnabled ? ' --sysbuild' : '') +
    (needsConfigure ? snippetsFlag : '') +
    (needsConfigure && includeDefaultSourceDir ? ` --source-dir "${normalizePathForShell(shellKind, zephyrProject.appRootPath)}"` : '') +
    (westArgs.length > 0 ? ` ${westArgs}` : '') +
    (needsConfigure && configureCmakeArgs.length > 0 ? ` -- ${configureCmakeArgs}` : '');

  return {
    command,
    env,
    buildDirPath,
    buildState,
    needsConfigure,
    ...(cmakeSettingsFile ? { cmakeSettingsFile } : {}),
  };
}

/** Write the -C file of a prepared build, which must exist before its command runs. */
export function writeCmakeSettingsFile(file: CmakeSettingsFile): void {
  fs.mkdirSync(path.dirname(file.path), { recursive: true });
  fs.writeFileSync(file.path, file.content, 'utf8');
}

function createWestBuildState(
  board: string,
  sysbuild: boolean,
  snippets: string[],
  cmakeArgs: string,
  envVars: RawEnvVars,
  toolchainEnv: Record<string, string>,
  sdkEnv: Record<string, string>,
  workspaceEnv: Record<string, string>,
  sourceDirOverride: string | undefined,
): WestBuildState {
  return {
    formatVersion: WEST_BUILD_STATE_FORMAT_VERSION,
    board,
    sysbuild,
    snippets: [...snippets],
    cmakeArgs,
    envVars: normalizeRawEnvVars(envVars),
    toolchainEnv: sortRecord(toolchainEnv),
    sdkEnv: sortRecord(sdkEnv),
    workspaceEnv: sortRecord(workspaceEnv),
    ...(sourceDirOverride !== undefined ? { sourceDirOverride } : {}),
  };
}

function normalizeRawEnvVars(envVars: RawEnvVars): RawEnvVars {
  const normalized: RawEnvVars = {};

  for (const [key, value] of Object.entries(envVars ?? {})) {
    if (Array.isArray(value)) {
      normalized[key] = [...value].sort();
      continue;
    }
    normalized[key] = value;
  }

  return normalized;
}

function sortRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record ?? {}).sort(([left], [right]) => left.localeCompare(right))
  );
}

function hasWestBuildConfiguration(buildDir: string): boolean {
  return fs.existsSync(path.join(buildDir, 'CMakeCache.txt'));
}

function readWestBuildState(buildDir: string): WestBuildState | undefined {
  const statePath = getWestBuildStatePath(buildDir);
  if (!fs.existsSync(statePath)) {
    return undefined;
  }

  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) as WestBuildState;
  } catch {
    return undefined;
  }
}

function buildStatesMatch(previous: WestBuildState | undefined, next: WestBuildState): boolean {
  return JSON.stringify(previous) === JSON.stringify(next);
}
