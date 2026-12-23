import fs from 'fs';
import path from 'path';
import * as vscode from 'vscode';
import yaml from 'yaml';
import { parse as parseJsonc, ParseError } from 'jsonc-parser';
import { ZEPHYR_APP_FILENAME, ZEPHYR_DIRNAME, ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY, ZEPHYR_WORKBENCH_SETTING_SECTION_KEY } from "../../constants";
import { Linkserver } from "../../debug/runners/Linkserver";
import { Openocd } from "../../debug/runners/Openocd";
import { WestRunner } from "../../debug/runners/WestRunner";
import { checkPyOCDTarget, classifyShell, concatCommands, dryRunInstallPyOCDPacks, expandEnvVariables, getConfiguredVenvPath, getConfiguredWorkbenchPath, getMissingPyOCDPacks, getPyOCDOutputChannel, getShell, getShellExe, getShellSetEnvCommand, getShellSourceCommand, installPyOCDTarget, makeConfiguredVariableResolver, normalizePathForShell, updatePyOCDPack } from '../execUtils';
import { describePyOCDDownloadRetry, describePyOCDInstallFailure } from './pyocdTargetSetup';
import { ZephyrApplication } from "../../models/ZephyrApplication";
import { prependRustBinPath } from '../../models/ToolchainInstallations';
import { findBoardByHierarchicalIdentifier, getSupportedBoards } from '../zephyr/boardDiscovery';
import { findArmGnuToolchainInstallation, getWestWorkspace, deleteFolder, fileExists, tryGetZephyrSdkInstallation } from '../utils';
import { resolveGlobalSdkForZephyr } from '../zephyr/globalSdkService';
import { STM32CubeProgrammer } from '../../debug/runners/STM32CubeProgrammer';
import { StlinkGdbserver } from '../../debug/runners/StlinkGdbserver';
import { Nrfutil } from '../../debug/runners/Nrfutil';
import { Nrfjprog } from '../../debug/runners/Nrfjprog';
import { SimplicityCommander } from '../../debug/runners/SimplicityCommander';
import { JLink } from '../../debug/runners/JLink';
import { PyOCD } from '../../debug/runners/PyOCD';
import { Qemu } from '../../debug/runners/Qemu';
import { ZephyrBoard } from '../../models/ZephyrBoard';
import { ZephyrBuildConfig } from '../../models/ZephyrBuildConfig';
import { execWestCommandWithEnv, execWestCommandWithEnvAsync, westTmpBuildCmakeOnlyCommand, type WestRunOptions } from '../../commands/WestCommands';
import { ParsedRunnersYaml, findRunnersYamlForProject, getRunnerPathFromRunnersYaml, readRunnersYamlFile, readRunnersYamlForBuildDir, readRunnersYamlForProject } from '../zephyr/runnersYamlUtils';
import { readDomainsForBuildDir } from '../zephyr/domainsYamlUtils';
import { composeWestBuildArgs, expandAndNormalizeWestArgs, hasWestBuildSourceDirArg } from '../zephyr/westArgUtils';
import { mergeOpenocdBuildFlag } from './debugToolSelectionUtils';
import { cleanupEmptyWorkspaceSettings } from '../vscodeWorkspaceCleanup';
import { ZW_DEBUG_TYPE, getDefaultGdbPort } from '../../debug/backends/types';
import { getDebugServerOutputChannel } from '../../debug/backends/serverProcess';
import { deriveToolchainFromGdbPath } from '../../debug/backends/cortexCommon';
import { isMissingToolPath } from './debugToolPathUtils';

const LEGACY_ZEPHYR_WORKBENCH_DEBUG_APP_ROOT_KEY = 'zephyrWorkbenchAppRoot';
const ZEPHYR_SDK_CONFIG_VARIABLE = '${config:zephyr-workbench.sdk}';

// Debug launch configuration name grammar lives in a dependency-light module so
// it can be unit-tested in isolation. Re-exported here so existing importers of
// these symbols from debugUtils keep working unchanged.
export {
  ZEPHYR_WORKBENCH_DEBUG_CONFIG_NAME,
  WORKSPACE_APPLICATION_DEBUG_CONFIG_SEPARATOR,
  getDebugLaunchConfigurationName,
  extractDebugBuildConfigName,
  extractDebugDomainName,
  extractWorkspaceApplicationPathFromDebugConfigName,
} from './debugConfigNames';
import {
  ZEPHYR_WORKBENCH_DEBUG_CONFIG_NAME,
  WORKSPACE_APPLICATION_DEBUG_CONFIG_SEPARATOR,
  getDebugLaunchConfigurationName,
  getFreestandingDebugLaunchConfigurationName,
  getWorkspaceApplicationDebugName,
  extractDebugDomainName,
} from './debugConfigNames';

export interface LaunchConfigurationArtifacts {
  compatibleRunners: string[];
  defaultDebugRunner?: string;
  generatedGdbPath?: string;
  generatedOpenocdPath?: string;
  targetBoard?: ZephyrBoard;
}

interface LaunchConfigurationPaths {
  cwd: string;
  program: string;
  debugServerPath: string;
  workspaceRelativeBuildDir: string;
}

/**
 * Auto-detect the SVD file path for STM32 boards using STM32CubeCLT.
 * Returns the SVD path if found, empty string otherwise.
 */
export function autoDetectSvdPath(board: ZephyrBoard): string {
  // Only for ST boards
  if (!board.vendor || board.vendor.toLowerCase() !== 'st') {
    return '';
  }

  // Get SoC name from board.yml
  const socName = board.getSocName();
  if (!socName) {
    return '';
  }

  // Process SoC name: remove trailing "xx" and convert to uppercase
  const processed = socName.replace(/xx$/i, '').toUpperCase();

  // Locate STM32CubeCLT installation
  const stlink = new StlinkGdbserver();
  const cubeCLTPath = stlink.getLatestCubeCLTDirectory();
  if (!cubeCLTPath) {
    return '';
  }

  // Construct SVD file path
  const svdFilePath = path.join(cubeCLTPath, 'STMicroelectronics_CMSIS_SVD', `${processed}.svd`);

  // Check if file exists
  if (fs.existsSync(svdFilePath)) {
    return svdFilePath;
  }

  return '';
}

export function getDebugRunners(): WestRunner[] {
  return [
    new Openocd(),
    new Linkserver(),
    new JLink(),
    new PyOCD(),
    new StlinkGdbserver(),
    new Qemu()
  ];
}

// Static list of flash-capable runners to use for task inputs
// and as a fallback when discovery fails. Order matches existing
// tasks.json options for predictability.
export function getStaticFlashRunnerNames(): string[] {
  return [
    'arc-nsim',
    'blackmagicprobe',
    'bossac',
    'canopen_program',
    'dediprog',
    'dfu-util',
    'esp32',
    'ezflashcli',
    'gd32isp',
    'hifive1',
    'intel_adsp',
    'intel_cyclonev',
    'jlink',
    'linkserver',
    'mdb-hw',
    'mdb-nsim',
    'misc-flasher',
    'nios2',
    'nrfjprog',
    'nrfutil',
    'nsim',
    'nxp_s32dbg',
    'openocd',
    'pyocd',
    'qemu',
    'renode-robot',
    'renode',
    'silabs_commander',
    'spi_burn',
    'stm32cubeprogrammer',
    'stm32flash',
    'teensy',
    'trace32',
    'uf2',
    'xtensa',
    'ecpprog',
    'minichlink',
    'probe_rs',
    'native',
    'xsdb'
  ];
}

function getExistingRunnersYamlPath(
  project: ZephyrApplication,
  config: ZephyrBuildConfig
): string | undefined {
  return findRunnersYamlForProject(project, config);
}

function parseFlashRunnersFromYaml(runnersYamlPath: string): { all: string[]; available: string[]; def?: string; output: string } | undefined {
  const runnersYaml = readRunnersYamlFile(runnersYamlPath);
  if (!runnersYaml || runnersYaml.runners.length === 0) {
    return undefined;
  }

  return {
    all: runnersYaml.runners,
    available: runnersYaml.runners,
    def: runnersYaml.defaultFlashRunner,
    output: runnersYaml.raw,
  };
}

function findBoardYamlInDir(boardDir: string, boardIdentifier?: string): string | undefined {
  if (!boardDir || !fs.existsSync(boardDir)) {
    return undefined;
  }

  const yamlFiles = fs.readdirSync(boardDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.yaml'))
    .map(entry => path.join(boardDir, entry.name));

  if (yamlFiles.length === 0) {
    return undefined;
  }

  if (boardIdentifier) {
    for (const yamlFile of yamlFiles) {
      try {
        const data = yaml.parse(fs.readFileSync(yamlFile, 'utf8'));
        if (data?.identifier === boardIdentifier) {
          return yamlFile;
        }
      } catch {
        // Ignore malformed board yaml and keep scanning candidates.
      }
    }
  }

  return yamlFiles[0];
}

function getBuildArtifactCandidates(buildDir: string, appFolderName: string | undefined, ...segments: string[]): string[] {
  const candidates: string[] = [];

  if (appFolderName && appFolderName.length > 0) {
    candidates.push(path.join(buildDir, appFolderName, ...segments));
  }
  candidates.push(path.join(buildDir, ...segments));

  return candidates;
}

function getFirstExistingBuildArtifact(buildDir: string, appFolderName: string | undefined, ...segments: string[]): string | undefined {
  return getBuildArtifactCandidates(buildDir, appFolderName, ...segments).find(candidate => fileExists(candidate));
}

function isCMakeNotFoundPath(value: string): boolean {
  return value.trim().replace(/^"(.*)"$/, '$1').endsWith('-NOTFOUND');
}

function normalizeDetectedGdbPath(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  const strippedValue = value.trim().replace(/^"(.*)"$/, '$1');
  return strippedValue.length > 0 && !isCMakeNotFoundPath(strippedValue)
    ? strippedValue
    : undefined;
}

function parseGdbPathFromCMakeCache(cmakeCachePath: string): string | undefined {
  try {
    const cacheText = fs.readFileSync(cmakeCachePath, 'utf8');
    const match = cacheText.match(/^CMAKE_GDB(?::[A-Z]+)?=(.+)$/m);
    return normalizeDetectedGdbPath(match?.[1]);
  } catch {
    return undefined;
  }
}

function normalizeSdkRelativeDetectedPath(detectedPath: string, sdkPath: string): string {
  const strippedDetectedPath = detectedPath.trim().replace(/^"(.*)"$/, '$1');
  const normalizedDetectedPath = path.normalize(strippedDetectedPath);
  const normalizedSdkPath = path.normalize(sdkPath);

  const compareDetectedPath = process.platform === 'win32'
    ? normalizedDetectedPath.toLowerCase()
    : normalizedDetectedPath;
  const compareSdkPath = process.platform === 'win32'
    ? normalizedSdkPath.toLowerCase()
    : normalizedSdkPath;

  const pathIsInsideSdk =
    compareDetectedPath === compareSdkPath ||
    compareDetectedPath.startsWith(`${compareSdkPath}${path.sep}`);

  if (!pathIsInsideSdk) {
    return strippedDetectedPath;
  }

  const relativePath = path.relative(normalizedSdkPath, normalizedDetectedPath);
  if (!relativePath || relativePath === '.') {
    return ZEPHYR_SDK_CONFIG_VARIABLE;
  }

  const separator = process.platform === 'win32' ? '\\' : '/';
  const relativeSegments = relativePath.split(/[\\/]+/).filter(segment => segment.length > 0);
  return [ZEPHYR_SDK_CONFIG_VARIABLE, ...relativeSegments].join(separator);
}

function resolveSdkConfigVariablePath(value: string, sdkPath: string): string {
  return path.normalize(value.replace(ZEPHYR_SDK_CONFIG_VARIABLE, sdkPath));
}

/**
 * The SDK installation the project's 'sdk' setting effectively points at: the
 * 'global' sentinel resolves (advisory) to the detected global SDK the build
 * would pick; a path resolves normally.
 */
function resolveEffectiveSdkInstallation(project: ZephyrApplication): ReturnType<typeof tryGetZephyrSdkInstallation> {
  if (project.isGlobalSdk) {
    let kernelPath: string | undefined;
    try {
      kernelPath = project.westWorkspaceRootPath
        ? getWestWorkspace(project.westWorkspaceRootPath).kernelUri.fsPath
        : undefined;
    } catch {
      kernelPath = undefined;
    }
    return resolveGlobalSdkForZephyr(kernelPath);
  }
  return tryGetZephyrSdkInstallation(project.zephyrSdkPath);
}

function resolveExistingSdkDebuggerPath(
  project: ZephyrApplication,
  zephyrSdkInstallation: ReturnType<typeof tryGetZephyrSdkInstallation>,
  targetArch: string,
  socToolchainName: string | undefined,
): string {
  const sdkDebuggerPath = zephyrSdkInstallation?.getDebuggerPath(targetArch, socToolchainName) ?? '';
  if (!sdkDebuggerPath || !project.zephyrSdkPath) {
    return sdkDebuggerPath;
  }

  // A global app's 'sdk' setting is the literal 'global': substituting it into
  // the ${config:...} token would build a bogus path, so use the resolved
  // installation's real root instead.
  const sdkRootPath = project.isGlobalSdk
    ? (zephyrSdkInstallation?.rootUri.fsPath ?? '')
    : project.zephyrSdkPath;
  if (!sdkRootPath) {
    return '';
  }

  const concreteDebuggerPath = sdkDebuggerPath.includes(ZEPHYR_SDK_CONFIG_VARIABLE)
    ? resolveSdkConfigVariablePath(sdkDebuggerPath, sdkRootPath)
    : sdkDebuggerPath;

  if (!fileExists(concreteDebuggerPath)) {
    return '';
  }

  // VS Code's `${config:...}` token can resolve freestanding app SDK settings,
  // but workspace applications store SDK/toolchain values inside their
  // application entry, and global apps have no path behind the token. Both
  // therefore need the concrete executable path.
  return (project.isWestWorkspaceApplication || project.isGlobalSdk) ? concreteDebuggerPath : sdkDebuggerPath;
}

function getFallbackMiDebuggerPath(
  project: ZephyrApplication,
  zephyrSdkInstallation: ReturnType<typeof tryGetZephyrSdkInstallation>,
  armGnuToolchainInstallation: ReturnType<typeof findArmGnuToolchainInstallation>,
  targetArch: string,
  socToolchainName: string | undefined,
): string {
  if (armGnuToolchainInstallation?.debuggerPath) {
    return armGnuToolchainInstallation.debuggerPath;
  }

  // LLVM SDK builds may report `CMAKE_GDB-NOTFOUND` because there is no clang
  // debugger. Fall back to the GNU GDB that matches the board architecture when
  // the SDK actually ships it; otherwise keep the launch field empty.
  return resolveExistingSdkDebuggerPath(project, zephyrSdkInstallation, targetArch, socToolchainName);
}

function getMiDebuggerPath(
  project: ZephyrApplication,
  generatedGdbPath: string | undefined,
  fallbackPath: string,
): string {
  if (!generatedGdbPath) {
    return fallbackPath;
  }

  const strippedGeneratedPath = normalizeDetectedGdbPath(generatedGdbPath);
  if (!strippedGeneratedPath) {
    return fallbackPath;
  }

  if (project.isWestWorkspaceApplication) {
    // VS Code cannot resolve application-entry settings from launch.json's
    // `${config:...}` syntax. Workspace-app debug configs therefore keep the
    // concrete GDB executable path discovered from the build instead.
    return strippedGeneratedPath;
  }

  // Global apps keep concrete gdb paths: there is no SDK path behind the
  // ${config:...} token to rewrite against.
  return (project.zephyrSdkPath && !project.isGlobalSdk)
    ? normalizeSdkRelativeDetectedPath(strippedGeneratedPath, project.zephyrSdkPath)
    : strippedGeneratedPath;
}

/**
 * The one rule for choosing the debugger of an entry, shared by Apply and the session start:
 * the one the build names, else `fallback` (the toolchain's or the SDK's). With `requireExisting`
 * a candidate that is not on disk is skipped, and `undefined` means there is none; a path that
 * still holds a `${...}` variable is taken as it is, VS Code resolves it later.
 */
function chooseMiDebuggerPath(
  project: ZephyrApplication,
  generatedGdbPath: string | undefined,
  fallback: () => string | undefined,
  requireExisting = false,
): string | undefined {
  if (generatedGdbPath && (!requireExisting || fileExists(generatedGdbPath))) {
    const generated = getMiDebuggerPath(project, generatedGdbPath, '');
    if (generated) {
      return generated;
    }
  }
  const fallbackPath = fallback();
  return !requireExisting || (fallbackPath && (fallbackPath.includes('${') || fileExists(fallbackPath)))
    ? fallbackPath
    : undefined;
}

function resolveBoardFromRunnersYaml(runnersYaml: ParsedRunnersYaml | undefined, boardIdentifier?: string): ZephyrBoard | undefined {
  if (!runnersYaml) {
    return undefined;
  }

  for (const boardDir of runnersYaml.boardDirCandidates) {
    const boardYamlPath = findBoardYamlInDir(boardDir, boardIdentifier);
    if (boardYamlPath) {
      return new ZephyrBoard(vscode.Uri.file(boardYamlPath));
    }
  }

  return undefined;
}

function resolveGeneratedArtifactsFromBuildDir(
  buildDir: string,
  appFolderName: string | undefined,
  boardIdentifier?: string,
): LaunchConfigurationArtifacts {
  const runnersYaml = readRunnersYamlForBuildDir(buildDir, appFolderName);
  let generatedGdbPath = normalizeDetectedGdbPath(runnersYaml?.gdbPath);

  if (!generatedGdbPath) {
    const cmakeCachePath = getFirstExistingBuildArtifact(buildDir, appFolderName, 'CMakeCache.txt');
    if (cmakeCachePath) {
      generatedGdbPath = parseGdbPathFromCMakeCache(cmakeCachePath);
    }
  }

  return {
    compatibleRunners: runnersYaml?.runners ?? [],
    defaultDebugRunner: runnersYaml?.defaultDebugRunner,
    generatedGdbPath,
    generatedOpenocdPath: getRunnerPathFromRunnersYaml(runnersYaml, 'openocd'),
    targetBoard: resolveBoardFromRunnersYaml(runnersYaml, boardIdentifier),
  };
}

export function getDefaultDebugRunner(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig
): string | undefined {
  return readRunnersYamlForProject(project, buildConfig)?.defaultDebugRunner;
}

/**
 * Resolve the GDB port QEMU listens on for this build. QEMU's gdbstub port is
 * set by the Kconfig option CONFIG_QEMU_GDBSERVER_LISTEN_DEV (e.g. "tcp::1234");
 * fall back to the runner default (1234) when the build has no readable
 * configuration yet.
 */
export function getQemuGdbPort(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  domain?: string,
): string {
  const listenDev = buildConfig.getKConfigValue(project, 'QEMU_GDBSERVER_LISTEN_DEV', domain);
  const match = listenDev?.match(/tcp:[^:]*:(\d+)/i);
  return match?.[1] ?? getDefaultGdbPort('qemu');
}

/**
 * What the build tells about debugging it: board, runners, gdb and OpenOCD.
 * A missing build folder is configured in a temporary folder first, through a
 * VS Code task, so a caller that must not start one checks the folder first.
 */
export async function collectLaunchConfigurationArtifacts(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  westWorkspace: ReturnType<typeof getWestWorkspace>,
  domain?: string,
  /** Bounds the `west boards` run when the build does not name its board. */
  westOpts?: WestRunOptions,
): Promise<LaunchConfigurationArtifacts> {
  // For sysbuild builds the artifacts live in the selected domain's build dir;
  // otherwise the folder that nests them is the app folder (today's behavior).
  const nestedDirName = domain ?? path.basename(project.appRootPath);
  const buildDir = buildConfig.getBuildDir(project);
  const boardIdentifier = buildConfig.boardIdentifier;
  let {
    targetBoard,
    generatedGdbPath,
    compatibleRunners,
    defaultDebugRunner,
    generatedOpenocdPath,
  } = resolveGeneratedArtifactsFromBuildDir(buildDir, nestedDirName, boardIdentifier);
  let tmpBuildDir: string | undefined;

  try {
    if ((!targetBoard || !generatedGdbPath || compatibleRunners.length === 0 || !defaultDebugRunner || !generatedOpenocdPath) && !fileExists(buildDir)) {
      tmpBuildDir = await westTmpBuildCmakeOnlyCommand(project, westWorkspace, buildConfig);
      if (tmpBuildDir) {
        const generatedArtifacts = resolveGeneratedArtifactsFromBuildDir(tmpBuildDir, nestedDirName, boardIdentifier);
        targetBoard = targetBoard ?? generatedArtifacts.targetBoard;
        generatedGdbPath = generatedGdbPath ?? generatedArtifacts.generatedGdbPath;
        if (compatibleRunners.length === 0) {
          compatibleRunners = generatedArtifacts.compatibleRunners;
        }
        defaultDebugRunner = defaultDebugRunner ?? generatedArtifacts.defaultDebugRunner;
        generatedOpenocdPath = generatedOpenocdPath ?? generatedArtifacts.generatedOpenocdPath;
      }
    }

    if (!targetBoard) {
      const listBoards = await getSupportedBoards(westWorkspace, project, buildConfig, tmpBuildDir, westOpts);
      if (boardIdentifier) {
        targetBoard = findBoardByHierarchicalIdentifier(boardIdentifier, listBoards);
      }
    }

    if (compatibleRunners.length === 0 && targetBoard) {
      compatibleRunners = targetBoard.getCompatibleRunners();
    }

    // Emulator boards do not always advertise the QEMU runner in runners.yaml
    // (pure-emulator boards generate no runners.yaml at all), so add it from the
    // board's emulator signal when the board can run under QEMU.
    const qemuCapable = targetBoard?.supportsQemu() ?? (boardIdentifier?.startsWith('qemu_') ?? false);
    if (qemuCapable && !compatibleRunners.includes('qemu')) {
      compatibleRunners = [...compatibleRunners, 'qemu'];
    }
    if (!defaultDebugRunner && qemuCapable && compatibleRunners.length === 1) {
      defaultDebugRunner = 'qemu';
    }

    return {
      compatibleRunners,
      defaultDebugRunner,
      generatedGdbPath,
      generatedOpenocdPath,
      targetBoard,
    };
  } finally {
    if (tmpBuildDir) {
      deleteFolder(tmpBuildDir);
    }
  }
}

/**
 * Query west to get flash-capable runners and those available in runners.yaml for a given build config.
 * Runs with --build-dir and --board, using a temporary build dir if the main one doesn't exist.
 */
export async function getFlashRunners(
  project: ZephyrApplication,
  config: ZephyrBuildConfig
): Promise<{ all: string[]; available: string[]; def?: string; output: string }>
{
  const existingRunnersYamlPath = getExistingRunnersYamlPath(project, config);
  if (existingRunnersYamlPath) {
    const parsed = parseFlashRunnersFromYaml(existingRunnersYamlPath);
    if (parsed) {
      return parsed;
    }
  }

  return new Promise((resolve, reject) => {
    // Always use a temporary build directory for help query; avoids touching real build artifacts
    const buildDir = path.join(project.appRootPath, '.tmp', 'flash-runners', config.name);
    try { fs.mkdirSync(buildDir, { recursive: true }); } catch {}

    // 1) Ensure runner properties are generated for this build dir
    //    Use dedicated target runners_yaml_props_target then query help
    // Keep `buildDir` native for the fs.mkdirSync/deleteFolder calls; use
    // shell-normalized copies only inside the command strings.
    const shellKind = classifyShell(getShellExe());
    const composedWestArgs = composeWestBuildArgs(
      expandAndNormalizeWestArgs(config.westArgs, {
        shellKind,
        resolveVariable: makeConfiguredVariableResolver(project.appWorkspaceFolder),
      }),
      mergeOpenocdBuildFlag(project, config.westArgs, config.westFlagsD),
    );
    const westArgs = composedWestArgs.length > 0 ? ` ${composedWestArgs}` : '';
    const buildDirForShell = normalizePathForShell(shellKind, buildDir);
    const appRootForShell = normalizePathForShell(shellKind, project.appRootPath);
    const sourceDirArg = hasWestBuildSourceDirArg(composedWestArgs) ? '' : ` --source-dir "${appRootForShell}"`;
    const buildCmd = `west build -t runners_yaml_props_target --board ${config.boardIdentifier} --build-dir "${buildDirForShell}"${sourceDirArg}${westArgs}`;
    const helpCmd  = `west flash -H --board ${config.boardIdentifier} --build-dir "${buildDirForShell}" "${appRootForShell}"`;

    execWestCommandWithEnvAsync(buildCmd, project)
      .then(() => {
        execWestCommandWithEnv(helpCmd, project, (err, stdout) => {
          if (err) { deleteFolder(buildDir); deleteFolder(path.join(project.appRootPath, '.tmp')); return reject(err); }

      const lines = stdout.split(/\r?\n/).map(l => l.trim());
      const pickList: string[] = [];
      const available: string[] = [];
      let def: string | undefined = undefined;

      // Extract block under: zephyr runners which support "west flash":
      const headerIdx = lines.findIndex(l => l.toLowerCase().startsWith('zephyr runners which support') && l.includes('west flash'));
      if (headerIdx !== -1) {
        for (let i = headerIdx + 1; i < lines.length; i++) {
          const l = lines[i];
          if (l.length === 0 || l.toLowerCase().startsWith('note:') || l.toLowerCase().startsWith('available runners')) {
            break;
          }
          l.split(',').map(s => s.trim()).filter(s => s.length > 0).forEach(s => pickList.push(s));
        }
      }

      // Extract available runners in runners.yaml:
      const availIdx = lines.findIndex(l => l.toLowerCase().startsWith('available runners in runners.yaml'));
      if (availIdx !== -1) {
        for (let i = availIdx + 1; i < lines.length; i++) {
          const l = lines[i];
          if (l.length === 0 || l.endsWith(':')) { break; }
          l.split(',').map(s => s.trim()).filter(s => s.length > 0).forEach(s => available.push(s));
        }
      }

      // Extract default runner in runners.yaml:
      const defIdx = lines.findIndex(l => l.toLowerCase().startsWith('default runner in runners.yaml'));
      if (defIdx !== -1 && defIdx + 1 < lines.length) {
        const v = lines[defIdx + 1].trim();
        def = v.split(',')[0].trim();
      }

          // De-duplicate and basic validation
          const all = Array.from(new Set(pickList));
          if (all.length === 0 && available.length === 0) {
            deleteFolder(buildDir);
            deleteFolder(path.join(project.appRootPath, '.tmp'));
            return reject(new Error('No flash runners were found for this configuration.'));
          }
          deleteFolder(buildDir);
          deleteFolder(path.join(project.appRootPath, '.tmp'));
          resolve({ all, available, def, output: stdout });
        });
      })
      .catch((e) => { deleteFolder(buildDir); deleteFolder(path.join(project.appRootPath, '.tmp')); reject(e); });
  });
}

export function getRunner(runnerName: string): WestRunner | undefined {
  switch(runnerName) {
    case 'openocd':
      return new Openocd();
    case 'linkserver':
      return new Linkserver();
    case 'jlink':
      return new JLink();
    case 'pyocd':
      return new PyOCD();
    case 'stm32cubeprogrammer':
      return new STM32CubeProgrammer();
    case 'stlink_gdbserver':
      return new StlinkGdbserver();
    case 'nrfutil':
      return new Nrfutil();
    case 'nrfjprog':
      return new Nrfjprog();
    case 'simplicity_commander':
      return new SimplicityCommander();
    case 'qemu':
      return new Qemu();
    default:
      return undefined;
  }
}

/** The shell the west wrapper is written for: cmd.exe on Windows, else the user's. */
function getWestWrapperShell(): string {
  return process.platform === 'win32' ? 'cmd.exe' : getShell();
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * One environment assignment of a generated wrapper, quoted so the value is
 * taken literally. The POSIX wrappers are bash scripts whatever the user's
 * shell, and a batch file expands % even inside quotes, so %% keeps one.
 */
function wrapperSetEnvLine(shell: string, key: string, value: string): string {
  switch (shell) {
    case 'cmd.exe':
      return `set "${key}=${value.replace(/%/g, '%%')}"`;
    case 'powershell.exe':
    case 'pwsh.exe':
      return getShellSetEnvCommand(shell, key, value);
    default:
      return `export ${key}='${value.replace(/'/g, `'\\''`)}'`;
  }
}

/**
 * The west wrapper for `shell`: its file name and its content, which sets
 * `envVars`, sources the environment script and runs west with the
 * wrapper's arguments. Undefined for a shell no wrapper is written for.
 */
export function buildWestWrapperScript(
  shell: string,
  envScript: string,
  envVars: Record<string, unknown>,
): { fileName: string; content: string } | undefined {
  let westCmd: string;
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      westCmd = 'west "$@"';
      break;
    case 'cmd.exe':
      westCmd = 'west %*';
      break;
    case 'powershell.exe':
    case 'pwsh.exe':
      westCmd = 'west $args';
      break;
    default:
      return undefined;
  }

  let envVarsCommands = '';
  for (const [key, raw] of Object.entries(envVars)) {
    // List variables such as EXTRA_CONF_FILE are ;-joined, as builds pass them.
    const value = Array.isArray(raw) ? raw.join(';') : raw;
    // A name that is not a plain identifier, or a value on several lines,
    // cannot be written as one literal assignment.
    if (value === null || value === undefined || value === '' || !ENV_NAME_PATTERN.test(key) || /[\r\n]/.test(String(value))) {
      continue;
    }
    envVarsCommands += `${wrapperSetEnvLine(shell, key, String(value))}\n`;
  }

  const debugServerCommand = concatCommands(shell, getShellSourceCommand(shell, envScript), westCmd);
  switch (shell) {
    case 'cmd.exe':
      return {
        fileName: 'west_wrapper.bat',
        content: `@echo off
REM Wrapper script to run west commands out of Zephyr workbench environment
REM This script is auto-generated -- do not edit

REM Set environment variables
${envVarsCommands}

REM Source environment and execute West
${debugServerCommand}
`,
      };
    case 'powershell.exe':
    case 'pwsh.exe':
      return {
        fileName: 'west_wrapper.ps1',
        content: `${envVarsCommands}

# Source environment and execute West
${debugServerCommand}
`,
      };
    default:
      return {
        fileName: 'west_wrapper.sh',
        content: `#!/bin/bash
# Wrapper script to run west commands out of Zephyr workbench environment
# This script is auto-generated -- do not edit

# Set environment variables
${envVarsCommands}

# Source environment and execute West
${debugServerCommand}
`,
      };
  }
}

/**
 * What the west wrapper exports: the Zephyr build system, the toolchain and
 * the build configuration's variables, and PYTHON_VENV_PATH the way a Zephyr
 * terminal and the west debug server set it, so the environment script
 * activates the venv the application uses.
 */
export function getWestWrapperEnv(project: ZephyrApplication, buildConfig: ZephyrBuildConfig): Record<string, unknown> {
  const westWorkspace = getWestWorkspace(project.westWorkspaceRootPath);
  const envVars: Record<string, unknown> = {
    ...prependRustBinPath({
      ...westWorkspace.buildEnv,
      ...project.getToolchainEnv(),
    }, project.selectedRustToolchainInstallation?.binPath),
    ...buildConfig.envVars,
  };
  const venvPath = getDebugSessionVenvPath(project);
  if (venvPath) {
    envVars.PYTHON_VENV_PATH = venvPath;
  }
  return envVars;
}

/** Where createWestWrapper writes the wrapper of a build configuration, or undefined when it writes none. */
export function getWestWrapperPath(project: ZephyrApplication, buildConfig: ZephyrBuildConfig): string | undefined {
  const fileName = getWestWrapperFile(getWestWrapperShell());
  return fileName === 'west' ? undefined : path.join(buildConfig.getInternalDebugDir(project), fileName);
}

/** Write the west wrapper of a build configuration, and return its path. Throws when the environment script is not set. */
export function createWestWrapper(project: ZephyrApplication, buildConfigName?: string): string | undefined {
  const buildConfig = buildConfigName ? project.getBuildConfiguration(buildConfigName) : undefined;
  if (!buildConfig) {
    return undefined;
  }
  const buildDir = buildConfig.getInternalDebugDir(project);

  let envScript: string | undefined = getConfiguredWorkbenchPath(
    ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY,
    project.appWorkspaceFolder,
  );
  if(!envScript) {
    throw new Error('Missing Zephyr environment script.\nGo to File > Preferences > Settings > Extensions > Zephyr Workbench > Path To Env Script',
       { cause: `${ZEPHYR_WORKBENCH_SETTING_SECTION_KEY}.${ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY}` });
  }

  // The wrapper may be executed from a terminal launched outside VS Code, where
  // VSCODE_PORTABLE (and similar shell-native env vars used to store the env-script
  // path in portable mode) are undefined. Bake in the resolved absolute path so the
  // wrapper is self-contained. This also lets the .bat existence check below run
  // against a real path instead of the literal "%VSCODE_PORTABLE%\..." string.
  envScript = expandEnvVariables(envScript);

  const shell = getWestWrapperShell();
  if (process.platform === 'win32') {
    const batchEnvScript = envScript.replace(/\.(ps1|sh)$/i, '.bat');
    if (fs.existsSync(batchEnvScript)) {
      envScript = batchEnvScript;
    }
  }

  const wrapper = buildWestWrapperScript(shell, envScript, getWestWrapperEnv(project, buildConfig));
  if (!wrapper) {
    return undefined;
  }
  if(!fs.existsSync(buildDir)) {
    fs.mkdirSync(buildDir, { recursive: true });
  }
  const wrapperPath = path.join(buildDir, wrapper.fileName);
  fs.writeFileSync(wrapperPath, wrapper.content, wrapper.fileName.endsWith('.sh') ? { mode: 0o755 } : undefined);
  return wrapperPath;
}

function getWestWrapperFile(shell: string = getShell()): string {
  if (process.platform === 'win32') {
    return 'west_wrapper.bat';
  }

  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      return 'west_wrapper.sh';
    case 'cmd.exe':
      return 'west_wrapper.bat';
    case 'powershell.exe':
    case 'pwsh.exe':
      return 'west_wrapper.ps1';
    default:
      return 'west';
  }
}

function getWorkspaceRelativeBuildDir(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
): string {
  const relativeBuildDir = path
    .relative(project.appWorkspaceFolder.uri.fsPath, buildConfig.getBuildDir(project))
    .replace(/\\/g, '/');

  return relativeBuildDir && !relativeBuildDir.startsWith('..') && !path.isAbsolute(relativeBuildDir)
    ? relativeBuildDir
    : buildConfig.relativeBuildDir.replace(/\\/g, '/');
}

export function getWestDebugArgsForProject(
  runner: WestRunner,
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  domain?: string,
): string {
  return runner.getWestDebugArgs(getLaunchConfigurationPaths(project, buildConfig, domain).workspaceRelativeBuildDir, domain);
}

function withDebugServerBuildDir(debugServerArgs: string | undefined, buildDirExpression: string): string | undefined {
  if (!debugServerArgs || debugServerArgs.trim().length === 0) {
    return debugServerArgs;
  }

  const quotedBuildDir = `"${buildDirExpression}"`;
  const buildDirPattern = /--build-dir(?:\s+|=)(?:"[^"]*"|\S+)/;
  if (buildDirPattern.test(debugServerArgs)) {
    return debugServerArgs.replace(buildDirPattern, `--build-dir ${quotedBuildDir}`);
  }

  return debugServerArgs.startsWith('debugserver')
    ? debugServerArgs.replace(/^debugserver\b/, `debugserver --build-dir ${quotedBuildDir}`)
    : `${debugServerArgs} --build-dir ${quotedBuildDir}`;
}

// Bring the args of an entry written by an older version, or for another build
// folder, to the form the runner writes now (see WestRunner.refreshStoredArgs).
function withRefreshedRunnerArgs(debugServerArgs: string | undefined, workspaceRelativeBuildDir: string): string | undefined {
  const runnerName = WestRunner.extractRunner(debugServerArgs);
  const runner = runnerName ? getRunner(runnerName) : undefined;
  return runner && debugServerArgs
    ? runner.refreshStoredArgs(debugServerArgs, workspaceRelativeBuildDir)
    : debugServerArgs;
}

function resolveWorkspaceExpression(value: string | undefined, workspaceFolder: vscode.WorkspaceFolder): string | undefined {
  if (!value || value.trim().length === 0) {
    return undefined;
  }

  const unquotedValue = value.trim().replace(/^"(.*)"$/, '$1');
  const workspaceToken = '${workspaceFolder}';
  if (unquotedValue === workspaceToken) {
    return workspaceFolder.uri.fsPath;
  }

  if (unquotedValue.startsWith(`${workspaceToken}/`) || unquotedValue.startsWith(`${workspaceToken}\\`)) {
    return path.normalize(path.join(workspaceFolder.uri.fsPath, unquotedValue.slice(workspaceToken.length + 1)));
  }

  return path.isAbsolute(unquotedValue) ? path.normalize(unquotedValue) : undefined;
}

function isWithin(parentPath: string, childPath: string): boolean {
  const normalizedParent = path.resolve(parentPath);
  const normalizedChild = path.resolve(childPath);
  const parent = process.platform === 'win32' ? normalizedParent.toLowerCase() : normalizedParent;
  const child = process.platform === 'win32' ? normalizedChild.toLowerCase() : normalizedChild;
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function shouldRefreshWorkspaceApplicationProgram(program: string | undefined, project: ZephyrApplication): boolean {
  const programPath = resolveWorkspaceExpression(program, project.appWorkspaceFolder);
  if (!programPath) {
    return true;
  }

  // Workspace applications share a launch.json at the west root. If the stored
  // program points somewhere else inside that west workspace, it likely belongs
  // to a different selected application and must be re-targeted. Absolute paths
  // outside the workspace are treated as intentional user overrides.
  return isWithin(project.appWorkspaceFolder.uri.fsPath, programPath) && !isWithin(project.appRootPath, programPath);
}

function getGeneratedGdbPath(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
): string | undefined {
  if (artifacts?.generatedGdbPath) {
    return normalizeDetectedGdbPath(artifacts.generatedGdbPath);
  }

  const nestedDirName = domain ?? path.basename(project.appRootPath);
  return resolveGeneratedArtifactsFromBuildDir(
    buildConfig.getBuildDir(project),
    nestedDirName,
    buildConfig.boardIdentifier,
  ).generatedGdbPath;
}

function getWorkspaceApplicationMiDebuggerPath(
  config: any,
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
): string | undefined {
  return chooseMiDebuggerPath(
    project,
    getGeneratedGdbPath(project, buildConfig, artifacts, domain),
    () => {
      // No debugger in the build: resolve the `${config:...}` path the entry holds.
      const currentPath = typeof config.miDebuggerPath === 'string'
        ? config.miDebuggerPath
        : '';
      const sdkRootPath = project.isGlobalSdk
        ? resolveEffectiveSdkInstallation(project)?.rootUri.fsPath
        : project.zephyrSdkPath;
      if (!currentPath.includes(ZEPHYR_SDK_CONFIG_VARIABLE) || !sdkRootPath) {
        return undefined;
      }

      const resolvedPath = resolveSdkConfigVariablePath(currentPath, sdkRootPath);
      return fileExists(resolvedPath) ? resolvedPath : '';
    },
  );
}

function getDebugProgramPath(project: ZephyrApplication, buildConfig: ZephyrBuildConfig, domain?: string): string {
  const buildFolderPath = buildConfig.getBuildDir(project);
  // For sysbuild builds the elf sits in the selected domain's subdirectory;
  // otherwise it is the app folder (today's behavior) or flat at the build root.
  const nestedDir = path.join(buildFolderPath, domain ?? path.basename(project.appRootPath));

  if (fs.existsSync(nestedDir)) {
    return getLaunchWorkspaceRelativePath(project, path.join(nestedDir, ZEPHYR_DIRNAME, ZEPHYR_APP_FILENAME));
  }

  return getLaunchWorkspaceRelativePath(project, path.join(buildFolderPath, ZEPHYR_DIRNAME, ZEPHYR_APP_FILENAME));
}

function getLaunchWorkspaceRelativePath(project: ZephyrApplication, targetPath: string): string {
  const relativePath = path
    .relative(project.appWorkspaceFolder.uri.fsPath, targetPath)
    .replace(/\\/g, '/');

  if (!relativePath || relativePath === '.') {
    return '${workspaceFolder}';
  }

  return !relativePath.startsWith('..') && !path.isAbsolute(relativePath)
    ? path.posix.join('${workspaceFolder}', relativePath)
    : targetPath;
}

function getLaunchConfigurationPaths(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  domain?: string,
): LaunchConfigurationPaths {
  // Keep the original launch.json contract intact:
  // debugger-facing file paths and the west build-dir argument are expressed
  // from the VS Code workspace folder. For freestanding apps `${workspaceFolder}`
  // is the app; for workspace apps it is the west workspace, so the relative
  // segment includes the application directory. Only the program path is
  // domain-specific; cwd, the west wrapper, and the top-level --build-dir stay
  // per-config (west builds and serves all domains from that one build tree).
  const workspaceRelativeBuildDir = getWorkspaceRelativeBuildDir(project, buildConfig);
  return {
    cwd: getLaunchWorkspaceRelativePath(project, project.appRootPath),
    program: getDebugProgramPath(project, buildConfig, domain),
    debugServerPath: getLaunchWorkspaceRelativePath(
      project,
      path.join(buildConfig.getInternalDebugDir(project), getWestWrapperFile()),
    ),
    workspaceRelativeBuildDir,
  };
}

// A freestanding launch entry written while the app used a path SDK stores the
// gdb path in ${config:zephyr-workbench.sdk} token form. Once the app's sdk
// setting is the 'global' sentinel that token would resolve to the literal
// 'global', so repair such entries to a concrete gdb path.
function repairGlobalSdkMiDebuggerPath(
  config: any,
  project: ZephyrApplication,
  buildConfigName?: string,
  artifacts?: LaunchConfigurationArtifacts,
): void {
  if (!config || config.type && config.type !== 'cppdbg') {
    return;
  }
  const currentPath = typeof config.miDebuggerPath === 'string' ? config.miDebuggerPath : '';
  if (!currentPath.includes(ZEPHYR_SDK_CONFIG_VARIABLE) || !buildConfigName) {
    return;
  }
  const buildConfig = project.getBuildConfiguration(buildConfigName);
  if (!buildConfig) {
    return;
  }
  const domain = typeof config.name === 'string' ? extractDebugDomainName(config.name) : undefined;
  const miDebuggerPath = getWorkspaceApplicationMiDebuggerPath(config, project, buildConfig, artifacts, domain);
  if (typeof miDebuggerPath === 'string') {
    config.miDebuggerPath = miDebuggerPath;
  }
}

export function syncLaunchConfigurationProjectPaths(
  config: any,
  project: ZephyrApplication,
  buildConfigName?: string,
  artifacts?: LaunchConfigurationArtifacts,
): void {
  if (!config || !buildConfigName) {
    return;
  }

  const buildConfig = project.getBuildConfiguration(buildConfigName);
  if (!buildConfig) {
    return;
  }

  // The domain is encoded in the entry name; the --build-dir stays the top-level
  // config dir (withDebugServerBuildDir only rewrites --build-dir, leaving any
  // --domain flag untouched), while the program path follows the domain.
  const domain = typeof config.name === 'string' ? extractDebugDomainName(config.name) : undefined;
  const paths = getLaunchConfigurationPaths(project, buildConfig, domain);

  if (config.type && config.type !== 'cppdbg') {
    // Non-cppdbg entries (zephyr-workbench / native cortex-debug) own a
    // different key set — they must never receive cppdbg-only keys such as
    // debugServerPath (the west wrapper) or miDebuggerPath. Refresh only the
    // generated paths they actually use.
    config.cwd = paths.cwd;
    const programKey = config.type === 'cortex-debug' ? 'executable' : 'program';
    if (!config[programKey]
      || (project.isWestWorkspaceApplication && shouldRefreshWorkspaceApplicationProgram(config[programKey], project))) {
      config[programKey] = paths.program;
    }
    if (config.type === ZW_DEBUG_TYPE && typeof config.debugServerArgs === 'string') {
      config.debugServerArgs = withRefreshedRunnerArgs(withDebugServerBuildDir(
        config.debugServerArgs,
        '${workspaceFolder}/' + paths.workspaceRelativeBuildDir,
      ), paths.workspaceRelativeBuildDir);
    }
    refreshMissingToolPaths(config);
    refreshStaleDebuggerPath(config, project, buildConfig, artifacts, domain);
    return;
  }

  // These fields are generated paths, not user-owned debugger options. Refresh
  // them from one path model so workspace-app launch entries stay aligned with
  // the selected app without storing extension-private keys inside cppdbg.
  config.cwd = paths.cwd;
  config.debugServerPath = paths.debugServerPath;
  config.debugServerArgs = withRefreshedRunnerArgs(withDebugServerBuildDir(
    config.debugServerArgs,
    '${workspaceFolder}/' + paths.workspaceRelativeBuildDir,
  ), paths.workspaceRelativeBuildDir);
  refreshMissingToolPaths(config);

  if (project.isWestWorkspaceApplication && shouldRefreshWorkspaceApplicationProgram(config.program, project)) {
    config.program = paths.program;
  }
  const currentMiDebuggerPath = typeof config.miDebuggerPath === 'string'
    ? config.miDebuggerPath
    : '';
  if (project.isWestWorkspaceApplication
    && (!currentMiDebuggerPath || currentMiDebuggerPath.includes(ZEPHYR_SDK_CONFIG_VARIABLE))) {
    const miDebuggerPath = getWorkspaceApplicationMiDebuggerPath(config, project, buildConfig, artifacts, domain);
    if (typeof miDebuggerPath === 'string') {
      config.miDebuggerPath = miDebuggerPath;
    }
  } else {
    refreshStaleDebuggerPath(config, project, buildConfig, artifacts, domain);
  }
}

/** A path to a file, with no `${...}` variable left in it, that does not exist. */
function isStaleDebuggerPath(debuggerPath: string): boolean {
  const unquoted = debuggerPath.trim().replace(/^"(.*)"$/, '$1');
  return unquoted.length > 0 && !unquoted.includes('${') && !fileExists(unquoted);
}

/** The key that holds the debugger in an entry: native Cortex-Debug names it `gdbPath`, the others `miDebuggerPath`. */
function getDebuggerPathKey(config: any): 'gdbPath' | 'miDebuggerPath' {
  return config.type === 'cortex-debug' ? 'gdbPath' : 'miDebuggerPath';
}

/**
 * The debugger of this build that exists: the one the build names (runners.yaml, else
 * CMakeCache.txt), then the one of the application's SDK. The build files are only as
 * recent as the last build, so after an SDK move they can still name the old debugger.
 */
function findExistingDebuggerPath(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
): string | undefined {
  return chooseMiDebuggerPath(
    project,
    getGeneratedGdbPath(project, buildConfig, artifacts, domain),
    () => {
      const targetBoard = artifacts?.targetBoard ?? resolveGeneratedArtifactsFromBuildDir(
        buildConfig.getBuildDir(project),
        domain ?? path.basename(project.appRootPath),
        buildConfig.boardIdentifier,
      ).targetBoard;
      const armGnuToolchainInstallation = project.toolchainVariant === 'gnuarmemb'
        ? findArmGnuToolchainInstallation(project.selectedArmGnuToolchainInstallation?.toolchainPath ?? '')
        : undefined;
      return getFallbackMiDebuggerPath(
        project,
        resolveEffectiveSdkInstallation(project),
        armGnuToolchainInstallation,
        targetBoard?.arch || buildConfig.getKConfigValue(project, 'ARCH', domain) || '',
        buildConfig.getKConfigValue(project, 'SOC_TOOLCHAIN_NAME', domain),
      );
    },
    true,
  );
}

/**
 * Replace the debugger of a launch entry whose debugger is gone (the SDK moved, or the entry
 * came from another machine) by one that exists. A native Cortex-Debug entry also stores
 * `armToolchainPath` and `toolchainPrefix`, derived from the GDB path when it is applied, so
 * they follow the new path. When there is no debugger left, the entry is left as it is, and
 * the Debug Server output says what to do. launch.json is not rewritten: like the other
 * generated paths, the new one only applies to the session that starts.
 */
function refreshStaleDebuggerPath(
  config: any,
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
): void {
  const key = getDebuggerPathKey(config);
  const staleDebuggerPath = typeof config[key] === 'string' ? config[key] : '';
  if (!isStaleDebuggerPath(staleDebuggerPath)) {
    return;
  }

  const debuggerPath = findExistingDebuggerPath(project, buildConfig, artifacts, domain);
  if (debuggerPath) {
    config[key] = debuggerPath;
    if (key === 'gdbPath') {
      Object.assign(config, deriveToolchainFromGdbPath(debuggerPath));
    }
    getDebugServerOutputChannel().appendLine(`[session] the debugger '${staleDebuggerPath}' does not exist: using '${debuggerPath}'`);
  } else {
    getDebugServerOutputChannel().appendLine(
      `[session] the debugger '${staleDebuggerPath}' does not exist, and neither the build nor the SDK names one that does. `
      + 'Build the application again, or apply the configuration again in the Debug Manager.');
  }
}

/**
 * Refresh the tool paths of a launch entry that no longer exist, as after an STM32CubeCLT or
 * J-Link update that installed the tool into another folder, or in an entry written on another
 * computer. Each one becomes the path of the same tool installed now:
 *   - the GDB server and STM32CubeProgrammer folder of a native entry: the ones of the newest
 *     STM32CubeCLT or J-Link, else none, and Cortex-Debug uses its own settings;
 *   - an SVD file inside an STM32CubeCLT folder: the same file in the one installed now, else none;
 *   - a runner path in `debugServerArgs`: none, so west finds the tool as when the Runner Path
 *     field is empty.
 * A path that exists, a bare name and a `${...}` variable are left alone. Like the debugger
 * (refreshStaleDebuggerPath), the change only applies to the session that starts: launch.json is
 * not rewritten.
 */
function refreshMissingToolPaths(config: any): void {
  if (typeof config.debugServerArgs === 'string') {
    const runnerName = WestRunner.extractRunner(config.debugServerArgs);
    const refreshed = runnerName ? getRunner(runnerName)?.withoutMissingServerPath(config.debugServerArgs) : undefined;
    if (refreshed) {
      config.debugServerArgs = refreshed.args;
      refreshed.missingPaths.forEach(missingPath => reportMissingToolPath('runner', missingPath, undefined, 'west uses the one on the PATH'));
    }
  }

  const cortexDebugDefault = 'Cortex-Debug uses the one of its settings or on the PATH';
  if (config.type === 'cortex-debug') {
    refreshMissingToolPath(config, 'serverpath', 'GDB server', () => findNativeServerPath(config.servertype), cortexDebugDefault);
    refreshMissingToolPath(config, 'stm32cubeprogrammer', 'STM32CubeProgrammer folder',
      () => StlinkGdbserver.findNativeServerPaths().stm32CubeProgrammerDir, cortexDebugDefault);
  }
  refreshMissingToolPath(config, config.type === 'cortex-debug' ? 'svdFile' : 'svdPath', 'SVD file',
    missingPath => new StlinkGdbserver().findInInstalledCubeClt(missingPath),
    'the peripherals are not shown until an SVD file is chosen in the Debug Manager');
}

/** The GDB server installed now that Cortex-Debug can start for a native entry of `servertype`. */
function findNativeServerPath(servertype: unknown): string | undefined {
  switch (servertype) {
    case 'stlink':
      return StlinkGdbserver.findNativeServerPaths().serverPath;
    case 'jlink':
      return JLink.findInstalledServerPath();
    default:
      return undefined;
  }
}

/** Replace `config[key]` when it names a tool path that no longer exists, else leave it out. */
function refreshMissingToolPath(
  config: any,
  key: string,
  what: string,
  findReplacement: (missingPath: string) => string | undefined,
  withoutIt: string,
): void {
  const missingPath = config[key];
  if (!isMissingToolPath(missingPath)) {
    return;
  }
  const replacement = findReplacement(missingPath);
  if (replacement) {
    config[key] = replacement;
  } else {
    delete config[key];
  }
  reportMissingToolPath(what, missingPath, replacement, withoutIt);
}

function reportMissingToolPath(what: string, missingPath: string, replacement: string | undefined, withoutIt: string): void {
  getDebugServerOutputChannel().appendLine(replacement
    ? `[session] the ${what} '${missingPath}' does not exist: using '${replacement}'`
    : `[session] the ${what} '${missingPath}' does not exist: left out, so ${withoutIt}`);
}

// Written next to the west wrapper, in the build configuration's debug folder.
export function createOpenocdCfg(project: ZephyrApplication, buildConfigName?: string) {
  const buildConfig = buildConfigName ? project.getBuildConfiguration(buildConfigName) : undefined;
  if (buildConfig) {
    Openocd.createWorkaroundCfg(buildConfig.getInternalDebugDir(project));
  }
}

// Converts cmsis-pack-manager's (current/total) download ticks into cumulative
// withProgress increments. The bar may saturate when several phases run in one
// notification; the (NNN/MMM) message stays accurate throughout.
function makePyOCDTickReporter(
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  label: string,
) {
  let lastPercent = 0;
  return (current: number, total: number | undefined) => {
    if (total && total > 0) {
      const percent = Math.min(100, (current / total) * 100);
      progress.report({ increment: percent - lastPercent, message: `${label} (${current}/${total})` });
      lastPercent = percent;
    } else {
      progress.report({ message: `${label} (${current}/?)` });
    }
  };
}

/**
 * The venv the debug session will run west/pyocd in: per-app venv, else the
 * west workspace venv, else the globally configured one. Must match the
 * resolution in serverProcess.ts so target verification inspects the same
 * pyocd installation the session will use.
 */
export function getDebugSessionVenvPath(project: ZephyrApplication): string | undefined {
  return project.venvPath ?? getConfiguredVenvPath(project.appWorkspaceFolder);
}

/**
 * Make sure pyOCD has target support for the build's `--target=`. Cheap when
 * support is already installed (cached catalog lookup); otherwise resolves the
 * CMSIS-Pack via a dry run first — `pyocd pack install` exits 0 even when the
 * pattern matches nothing — downloads with cancellable progress, and verifies
 * the target actually appeared afterwards. Runs pyocd inside the venv the
 * debug session will use.
 */
export async function setupPyOCDTarget(project: ZephyrApplication, buildConfigName?: string, domain?: string): Promise<boolean> {
  let target: string | undefined;
  if(buildConfigName) {
    let buildConfig = project.getBuildConfiguration(buildConfigName);
    if(buildConfig) {
      target = buildConfig.getPyOCDTarget(project, domain);
    }
  }

  if(!target) {
    vscode.window.showErrorMessage('Target not compatible with PyOCD. Please select a valid target in the build configuration.');
    return false;
  }

  const showSetupError = (message: string) => {
    const openManager = 'Open pyOCD Manager';
    const showLog = 'Show Log';
    vscode.window.showErrorMessage(message, openManager, showLog).then(choice => {
      if (choice === openManager) {
        vscode.commands.executeCommand('zephyr-workbench.pyocd-manager', {
          project,
          buildConfig: buildConfigName ? project.getBuildConfiguration(buildConfigName) : undefined,
        });
      } else if (choice === showLog) {
        getPyOCDOutputChannel().show();
      }
    });
  };

  const venvPath = getDebugSessionVenvPath(project);

  try {
    if (await checkPyOCDTarget(target, venvPath)) {
      return true;
    }

    // undefined when pyOCD knows the target afterwards, else why it does not.
    const failure = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `pyOCD: installing target support for '${target}'`,
      cancellable: true,
    }, async (progress, token): Promise<string | undefined> => {
      progress.report({ message: 'resolving CMSIS-Pack...' });
      // The dry run downloads the pack index when it is missing; give it the
      // tick reporter so that download is visible too.
      let packs = await dryRunInstallPyOCDPacks(target!, { token, venvPath, onProgress: makePyOCDTickReporter(progress, 'downloading pack index') });
      if (packs.length === 0) {
        // The local pack index may be stale — refresh once and retry.
        await updatePyOCDPack({ token, venvPath, onProgress: makePyOCDTickReporter(progress, 'updating pack index') });
        packs = await dryRunInstallPyOCDPacks(target!, { token, venvPath });
      }
      if (packs.length === 0) {
        return 'No CMSIS-Pack provides this target. Check the target name or install a pack manually.';
      }
      const packLabel = packs.length > 1 ? `${packs.length} packs` : packs[0];
      progress.report({ message: `downloading ${packLabel}...` });
      await installPyOCDTarget(target!, { token, venvPath, onProgress: makePyOCDTickReporter(progress, `downloading ${packLabel}`) });
      if (await checkPyOCDTarget(target!, venvPath)) {
        return undefined;
      }
      // pyocd exits 0 when the download fails: the installed packs tell that
      // from a pack that does not give pyOCD the target. A failed download is
      // tried once more.
      let missing = await getMissingPyOCDPacks(packs, venvPath);
      if (missing.length > 0) {
        getPyOCDOutputChannel().appendLine(describePyOCDDownloadRetry(missing));
        progress.report({ message: `downloading ${packLabel} again...` });
        await installPyOCDTarget(target!, { token, venvPath, onProgress: makePyOCDTickReporter(progress, `downloading ${packLabel} again`) });
        if (await checkPyOCDTarget(target!, venvPath)) {
          return undefined;
        }
        missing = await getMissingPyOCDPacks(packs, venvPath);
      }
      return describePyOCDInstallFailure(target!, packs, missing);
    });

    if (failure) {
      showSetupError(`pyOCD could not install target support for '${target}'. ${failure}`);
    }
    return !failure;
  } catch (e) {
    if (e instanceof vscode.CancellationError) {
      return false;
    }
    showSetupError(`pyOCD target setup for '${target}' failed: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

/** Options of the launch configuration readers and writers. */
export interface LaunchConfigurationOptions {
  /** Show no notification: the caller reports the error itself, such as an MCP tool. */
  silent?: boolean;
}

export async function createLaunchConfiguration(
  project: ZephyrApplication,
  buildConfigName?: string,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
  options: LaunchConfigurationOptions = {},
): Promise<any> {
  const westWorkspace = getWestWorkspace(project.westWorkspaceRootPath);
  const toolchainVariant = project.toolchainVariant;
  const zephyrSdkInstallation = resolveEffectiveSdkInstallation(project);
  const armGnuToolchainInstallation = toolchainVariant === 'gnuarmemb'
    ? findArmGnuToolchainInstallation(project.selectedArmGnuToolchainInstallation?.toolchainPath ?? '')
    : undefined;
  let buildConfig: ZephyrBuildConfig | undefined = undefined;
  let targetBoard: ZephyrBoard | undefined;
  let generatedGdbPath: string | undefined;

  if(buildConfigName) {
    buildConfig = project.getBuildConfiguration(buildConfigName);
    if(!buildConfig) {
      throw new Error(`Cannot find build configuration: ${buildConfigName}`);
    }
  }

  if (buildConfig) {
    const resolvedArtifacts = artifacts ?? await collectLaunchConfigurationArtifacts(project, buildConfig, westWorkspace, domain);
    targetBoard = resolvedArtifacts.targetBoard;
    generatedGdbPath = resolvedArtifacts.generatedGdbPath;
  }
  if(!targetBoard) {
    // Warn the user and throw to prevent pushing an invalid configuration
    if (!options.silent) {
      try {
        vscode.window.showWarningMessage('Zephyr Workbench: Board was not automatically detected.');
      } catch {}
    }
    throw new Error('createLaunchConfiguration: target board not found');
  }

  // Boards described only by board.yml (no twister <board>.yaml) carry no arch,
  // so fall back to the build's Kconfig to still locate the SDK gdb.
  const targetArch = targetBoard.arch || buildConfig?.getKConfigValue(project, 'ARCH', domain) || '';
  let configName;
  let socToolchainName;
  let paths: LaunchConfigurationPaths | undefined;

  if (buildConfig) {
    configName = getDebugLaunchConfigurationName(project, buildConfig.name, domain);
    socToolchainName = buildConfig.getKConfigValue(project, 'SOC_TOOLCHAIN_NAME', domain);
    paths = getLaunchConfigurationPaths(project, buildConfig, domain);
  }
  const fallbackMiDebuggerPath = targetBoard
    ? getFallbackMiDebuggerPath(
        project,
        zephyrSdkInstallation,
        armGnuToolchainInstallation,
        targetArch,
        socToolchainName,
      )
    : '';

  // Auto-detect SVD for STM32 boards (best effort)
  let svdPath = '';
  if (targetBoard) {
    svdPath = autoDetectSvdPath(targetBoard);
  }
  
  const launchJson = {
    name: `${configName}`,
    type: "cppdbg",
    request: "launch",
    cwd: paths?.cwd ?? getLaunchWorkspaceRelativePath(project, project.appRootPath),
    program: paths?.program ?? '',
    args: [],
    stopAtEntry: true,
    svdPath: svdPath,
    environment: [],
    externalConsole: false,
    serverLaunchTimeout: 30000,
    filterStderr: true,
    filterStdout: true,
    serverStarted: "",
    MIMode: "gdb",
    miDebuggerPath: fallbackMiDebuggerPath,
    debugServerPath: paths?.debugServerPath ?? '',
    debugServerArgs: "",
    setupCommands: [
      { 
        text: "-target-select remote localhost:3333", 
        description: "connect to target",
        ignoreFailures: false 
      },
      { 
        text: "-interpreter-exec console \"monitor reset\"", 
        ignoreFailures: false 
      },
      { 
        text: "-target-download", "description": "flash target", 
        ignoreFailures: false 
      },
      { 
        text: "set breakpoint pending on", 
        description: "Set pending", 
        ignoreFailures: false 
      },
      { 
        text: "tbreak main", 
        description: "Set a breakpoint at main", 
        ignoreFailures: true 
      }
    ],
    logging: {
      moduleLoad: true,
      trace: true,
      engineLogging: true,
      programOutput: true,
      exceptions: true
    }
  };

  launchJson.miDebuggerPath = chooseMiDebuggerPath(project, generatedGdbPath, () => fallbackMiDebuggerPath) ?? '';

  return launchJson;
}

export async function createLaunchJson(
  project: ZephyrApplication,
  buildConfigName?: string,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
  options: LaunchConfigurationOptions = {},
): Promise<any> {

  const launchJson : any = {
    version: "0.2.0",
    configurations: []
  };

  let config = await createLaunchConfiguration(project, buildConfigName, artifacts, domain, options);
  launchJson.configurations.push(config);

  return launchJson;
}

/** The launch.json the Debug Manager reads and writes for an application: its workspace folder's. */
export function getLaunchJsonPath(project: ZephyrApplication): string {
  return path.join(project.appWorkspaceFolder.uri.fsPath, '.vscode', 'launch.json');
}

/**
 * launch.json text as VS Code reads it, comments, trailing commas and a
 * UTF-8 BOM included. undefined when it is empty or not a JSON object;
 * `strict` is false when only the tolerant parser could read it, so writing it
 * back as JSON drops its comments.
 */
export function parseLaunchJsonText(text: string): { launchJson: any; strict: boolean } | undefined {
  // Both parsers refuse the BOM PowerShell 5.1 writes, which VS Code skips.
  const raw = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  if (raw.trim().length === 0) {
    return undefined;
  }
  let parsed: unknown;
  let strict = true;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const errors: ParseError[] = [];
    parsed = parseJsonc(raw, errors, { allowTrailingComma: true });
    if (errors.length > 0) {
      return undefined;
    }
    strict = false;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { launchJson: parsed, strict } : undefined;
}

export async function readLaunchJson(project: ZephyrApplication): Promise<any | undefined> {
  // launch.json may exist as an empty placeholder (created by VS Code when the
  // user opens the Run/Debug view) or contain malformed JSON. Treat both as
  // "no usable config" so callers can fall back to creating a fresh one,
  // instead of crashing with "Unexpected end of JSON input". Comments,
  // trailing commas and a BOM are read as VS Code reads them, so a file
  // holding them does not count as missing; a caller that writes must still
  // refuse a file that exists but cannot be read (readLaunchJsonFile tells).
  const raw = await fs.promises.readFile(path.join(project.appWorkspaceFolder.uri.fsPath, '.vscode', 'launch.json'), 'utf8');
  const launchJson = parseLaunchJsonText(raw)?.launchJson;
  if (!launchJson) {
    return undefined;
  }
  if (!Array.isArray(launchJson.configurations)) {
    launchJson.configurations = [];
  }
  stripUnsupportedLaunchConfigurationProperties(launchJson);
  return launchJson;
}

function stripUnsupportedLaunchConfigurationProperties(launchJson: any): void {
  if (!Array.isArray(launchJson?.configurations)) {
    return;
  }

  for (const config of launchJson.configurations) {
    if (config && typeof config === 'object') {
      // This was briefly used as internal routing metadata for workspace
      // applications. cppdbg launch entries should contain only debugger
      // configuration, so scrub it whenever we touch launch.json.
      delete config[LEGACY_ZEPHYR_WORKBENCH_DEBUG_APP_ROOT_KEY];
    }
  }
}

export function writeLaunchJson(launchJson: any, project: ZephyrApplication) {
  stripUnsupportedLaunchConfigurationProperties(launchJson);
  const launchDir = path.join(project.appWorkspaceFolder.uri.fsPath, '.vscode');
  fs.mkdirSync(launchDir, { recursive: true });
  fs.writeFileSync(path.join(launchDir, 'launch.json'), JSON.stringify(launchJson, null, 2));
}

export function isLaunchConfigurationForApplication(project: ZephyrApplication, configuration: any): boolean {
  if (!configuration || typeof configuration !== 'object' || typeof configuration.name !== 'string') {
    return false;
  }

  if (!project.isWestWorkspaceApplication) {
    // Freestanding applications own their launch.json, so every Zephyr
    // Workbench debug entry in that file belongs to this application,
    // including stale multibuild entries no longer present in settings.
    return configuration.name === ZEPHYR_WORKBENCH_DEBUG_CONFIG_NAME
      || configuration.name.startsWith(`${ZEPHYR_WORKBENCH_DEBUG_CONFIG_NAME} [`);
  }

  // West workspace applications share the west root launch.json. Only remove
  // names scoped with this app path, otherwise changing one app's toolchain
  // could delete another app's debug configuration.
  const appConfigPrefix = `${ZEPHYR_WORKBENCH_DEBUG_CONFIG_NAME}${WORKSPACE_APPLICATION_DEBUG_CONFIG_SEPARATOR}${getWorkspaceApplicationDebugName(project)}`;
  return configuration.name === appConfigPrefix
    || configuration.name.startsWith(`${appConfigPrefix} [`);
}

function hasOnlyLaunchConfigurationKeys(launchJson: any): boolean {
  return Object.keys(launchJson).every(key => key === 'version' || key === 'configurations');
}

export async function removeApplicationLaunchConfigurations(project: ZephyrApplication): Promise<number> {
  const launchPath = path.join(project.appWorkspaceFolder.uri.fsPath, '.vscode', 'launch.json');
  if (!fs.existsSync(launchPath)) {
    return 0;
  }

  // This runs as a side effect of a toolchain change, so a file with comments
  // is left as it is rather than rewritten without them.
  const parsed = parseLaunchJsonText(await fs.promises.readFile(launchPath, 'utf8'));
  const launchJson = parsed?.strict ? parsed.launchJson : undefined;
  if (!launchJson || !Array.isArray(launchJson.configurations)) {
    return 0;
  }

  const nextConfigurations = launchJson.configurations.filter((configuration: any) =>
    !isLaunchConfigurationForApplication(project, configuration)
  );
  const removedCount = launchJson.configurations.length - nextConfigurations.length;
  if (removedCount === 0) {
    return 0;
  }

  if (nextConfigurations.length === 0 && hasOnlyLaunchConfigurationKeys(launchJson)) {
    await fs.promises.unlink(launchPath);
    await cleanupEmptyWorkspaceSettings(project.appWorkspaceFolder);
    return removedCount;
  }

  launchJson.configurations = nextConfigurations;
  writeLaunchJson(launchJson, project);
  return removedCount;
}

export function pyocdLaunchJson(
  config: any,
  gdbAddress?: string,
  gdbPort?: string
): any {
  const serverAddress = (gdbAddress && gdbAddress.length > 0) ? gdbAddress : 'localhost';
  const serverPort = (gdbPort && gdbPort.length > 0) ? gdbPort : '3333';
  const {
    miDebuggerServerAddress: _ignored,
    serverStarted,
    miDebuggerPath,
    debugServerPath,
    debugServerArgs,
    logging,
    ...beforeServerAddress
  } = config;

  return {
    ...beforeServerAddress,
    serverStarted: serverStarted,
    miDebuggerServerAddress: `${serverAddress}:${serverPort}`,
    miDebuggerPath,
    debugServerPath,
    debugServerArgs,
    setupCommands: [
      {
        text: '-enable-pretty-printing',
        description: 'Enable pretty printing',
        ignoreFailures: true,
      },
      {
        text: 'monitor reset halt',
        description: 'Reset and halt',
        ignoreFailures: true,
      },
      {
        text: 'set breakpoint pending on',
        description: 'Set pending',
        ignoreFailures: false,
      },
      {
        text: 'tbreak main',
        description: 'Set a breakpoint at main',
        ignoreFailures: true,
      },
    ],
    logging,
  };
}

export async function findLaunchConfiguration(
  launchJson: any,
  project: ZephyrApplication,
  buildConfigName?: string,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
  options: LaunchConfigurationOptions = {},
): Promise<any> {
  const debugConfigName = getDebugLaunchConfigurationName(project, buildConfigName, domain);

  const adopt = (configuration: any): any => {
    if (project.isWestWorkspaceApplication) {
      syncLaunchConfigurationProjectPaths(configuration, project, buildConfigName, artifacts);
    } else if (project.isGlobalSdk) {
      repairGlobalSdkMiDebuggerPath(configuration, project, buildConfigName, artifacts);
    }
    return configuration;
  };

  const matchingConfigurations = launchJson.configurations.filter((configuration: any) =>
    configuration && typeof configuration === 'object' && configuration.name === debugConfigName
  );

  if (matchingConfigurations.length > 0) {
    return adopt(matchingConfigurations[0]);
  }

  // Default-domain adoption: a sysbuild entry saved before domain suffixes
  // existed carries the unsuffixed name. When the requested domain is the
  // sysbuild default, rename that entry in place instead of leaving a stale
  // near-duplicate beside the new per-domain entry.
  if (domain && buildConfigName) {
    const buildConfig = project.getBuildConfiguration(buildConfigName);
    const parsedDomains = buildConfig ? readDomainsForBuildDir(buildConfig.getBuildDir(project)) : undefined;
    if (parsedDomains?.defaultDomain === domain) {
      const unsuffixedName = getDebugLaunchConfigurationName(project, buildConfigName);
      const existing = launchJson.configurations.find((configuration: any) =>
        configuration && typeof configuration === 'object' && configuration.name === unsuffixedName
      );
      if (existing) {
        existing.name = debugConfigName;
        return adopt(existing);
      }
    }
  }

  if (project.isWestWorkspaceApplication) {
    const legacyConfigName = getFreestandingDebugLaunchConfigurationName(buildConfigName);
    const legacyConfiguration = launchJson.configurations.find((configuration: any) =>
      configuration && typeof configuration === 'object' && configuration.name === legacyConfigName
    );
    if (legacyConfiguration) {
      // Workspace applications used to create freestanding-style names in the
      // shared west workspace launch.json. Rename that one legacy entry to the
      // app-specific name so existing launch.json files stop presenting an
      // ambiguous "primary" config beside the new per-app entries.
      legacyConfiguration.name = debugConfigName;
      syncLaunchConfigurationProjectPaths(legacyConfiguration, project, buildConfigName, artifacts);
      return legacyConfiguration;
    }
  }

  // Create and push a new configuration only if valid
  let newCfg: any;
  try {
    newCfg = await createLaunchConfiguration(project, buildConfigName, artifacts, domain, options);
  } catch (err) {
    console.error('[DebugManager] findLaunchConfiguration: failed to create configuration', err);
    // Propagate error; do not push invalid entry
    throw err;
  }
  if (!newCfg || typeof newCfg !== 'object' || typeof newCfg.name !== 'string') {
    console.error('[DebugManager] findLaunchConfiguration: createLaunchConfiguration returned invalid config', newCfg);
    throw new Error('createLaunchConfiguration returned invalid configuration');
  }
  launchJson.configurations.push(newCfg);
  return newCfg;
}

export async function getLaunchConfiguration(
  project: ZephyrApplication,
  buildConfigName?: string,
  createIfMissing: boolean = false,
  artifacts?: LaunchConfigurationArtifacts,
  domain?: string,
  options: LaunchConfigurationOptions = {},
): Promise<[any, any]> {
  let launchJson: any;
  const launchPath = path.join(project.appWorkspaceFolder.uri.fsPath, '.vscode', 'launch.json');

  if (fs.existsSync(launchPath)) {
    launchJson = await readLaunchJson(project);
  }
  // Fall back to a fresh in-memory launch.json when the file is missing,
  // empty, or unparseable — `readLaunchJson` returns undefined in those cases.
  if (!launchJson) {
    launchJson = await createLaunchJson(project, buildConfigName, artifacts, domain, options);
    // skip writing to avoid creating launch.json on selection too debug
  }

  if (launchJson) {
    let configurationJson;
    if (buildConfigName) {
      configurationJson = await findLaunchConfiguration(launchJson, project, buildConfigName, artifacts, domain, options);
    } else {
      configurationJson = await findLaunchConfiguration(launchJson, project, undefined, artifacts, domain, options);
    }
    return [launchJson, configurationJson];
  }
  return [undefined, undefined];
}

export async function getDebugManagerLaunchConfiguration(
  project: ZephyrApplication,
  buildConfig: ZephyrBuildConfig,
  domain?: string,
): Promise<[any, any, string[], string | undefined, string | undefined, LaunchConfigurationArtifacts]> {
  const westWorkspace = getWestWorkspace(project.westWorkspaceRootPath);
  const artifacts = await collectLaunchConfigurationArtifacts(project, buildConfig, westWorkspace, domain);
  const [launchJson, config] = await getLaunchConfiguration(project, buildConfig.name, false, artifacts, domain);
  return [launchJson, config, artifacts.compatibleRunners, artifacts.defaultDebugRunner, artifacts.generatedOpenocdPath, artifacts];
}

export function getServerAddressFromConfig(config: any) : any | undefined {
  // Non-cppdbg launch entries (cortex-debug / zephyr-workbench) have no
  // setupCommands — never throw on them.
  if (!Array.isArray(config?.setupCommands)) {
    return undefined;
  }
  for(const setupCmd of config.setupCommands) {
    if(setupCmd.description === 'connect to target') {
      const regex = /\S*:\S*/g;
      const matches = setupCmd.text.match(regex);
      if(matches) {
        return matches[0];
      }
    }
  }
  return undefined;
}
