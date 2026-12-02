import * as vscode from 'vscode';
import fs from "fs";
import path from 'path';
import { ZephyrApplication } from "./ZephyrApplication";
import { prependRustBinPath } from "./ToolchainInstallations";
import type { WestWorkspace } from "./WestWorkspace";
import { getBuildEnv, loadConfigEnv, resolveStoredEnvValue } from "../utils/env/zephyrEnvUtils";
import {
  buildTerminalEnvCommands,
  concatCommands,
  createSetupTerminal,
  getConfiguredWorkbenchPath,
  getShellCdCommand,
  getShellClearCommand,
  getResolvedShell,
  getShellSourceCommand,
  classifyShell,
  makeConfiguredVariableResolver,
  normalizeEnvRecordForShell,
  normalizePathForShell,
  TerminalEnvGroup,
} from '../utils/execUtils';
import { getBoardFromIdentifier } from '../utils/zephyr/boardDiscovery';
import {
  fileExists,
  getConfigValue,
  getWestWorkspace,
  tryGetZephyrSdkInstallation,
} from '../utils/utils';
import {
  ZEPHYR_BUILD_CONFIG_WEST_FLAGS_D_SETTING_KEY,
  ZEPHYR_WORKBENCH_DEBUG_DIRNAME,
  ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY,
} from '../constants';
import { composeWestBuildArgs, expandAndNormalizeWestArgs, normalizeWestFlagDValue } from '../utils/zephyr/westArgUtils';
import { CMAKE_SETTING_KEYS, withoutCmakeSettings } from '../utils/zephyr/cmakeSettingsFile';
import { prepareWestBuildExecution } from '../utils/zephyr/westBuildExecution';
import { getPyOcdTargetFromRunnersYaml, readRunnersYamlFile, readRunnersYamlForProject } from '../utils/zephyr/runnersYamlUtils';

export class ZephyrBuildConfig {
  name: string;
  active: boolean = true;
  boardIdentifier!: string;
  envVars: { [key: string]: any } = {
    EXTRA_CONF_FILE: [],
    EXTRA_DTC_OVERLAY_FILE: [],
    EXTRA_ZEPHYR_MODULES: [],
    SHIELD: [],
    SNIPPETS: [],
  };
  westArgs: string = '';
  westFlagsD: string[] = [];
  defaultRunner?: string;
  customArgs?: string;

  sysbuild: string = "false";

  constructor(
    name?: string,
  ) {
    this.name = name ?? '';
  }

  get boardId(): string {
    return this.boardIdentifier;
  }

  set boardId(value: string) {
    this.boardIdentifier = value;
  }

  parseSettings(buildConfig: any, workspaceFolder: vscode.WorkspaceFolder) {
    this.active = buildConfig['active'] === "true" ? true : false;
    this.boardIdentifier = buildConfig['board'];
    if (typeof buildConfig['default-runner'] === 'string' && buildConfig['default-runner'].length > 0) {
      this.defaultRunner = buildConfig['default-runner'];
    } else {
      this.defaultRunner = undefined;
    }
    if (typeof buildConfig['custom-args'] === 'string' && buildConfig['custom-args'].length > 0) {
      this.customArgs = buildConfig['custom-args'];
    } else {
      this.customArgs = undefined;
    }
    this.westArgs = buildConfig['west-args'] ?? '';
    this.westFlagsD = Array.isArray(buildConfig[ZEPHYR_BUILD_CONFIG_WEST_FLAGS_D_SETTING_KEY])
      ? buildConfig[ZEPHYR_BUILD_CONFIG_WEST_FLAGS_D_SETTING_KEY]
        .map((value: unknown) => typeof value === 'string' ? normalizeWestFlagDValue(value) : '')
        .filter((value: string) => value.length > 0)
      : [];
    for (const key in this.envVars) {
      // Freestanding applications load config env from their resource settings.
      // Workspace applications store the same `env.*` keys directly inside the
      // application entry, so prefer the raw build-config object when present.
      const directValue = buildConfig[`env.${key}`] as string | string[] | undefined;
      const values = typeof directValue !== 'undefined'
        ? resolveStoredEnvValue(key, directValue, workspaceFolder)
        : loadConfigEnv(workspaceFolder, this.name, key);
      if (values) {
        this.envVars[key] = values;
      }
    }
    if (typeof buildConfig["sysbuild"] !== "undefined") {
      this.sysbuild = buildConfig["sysbuild"];
    } else {
      this.sysbuild = "false";
    }
  }

  setBoard(boardIdentifier: string) {
    this.boardIdentifier = boardIdentifier;
  }

  get relativeRootBuildDir(): string {
    return path.join('build', this.name);
  }

  get relativeBuildDir(): string {
    return path.join(this.relativeRootBuildDir);
  }

  get relativeInternalDebugDir(): string {
    return path.join(this.relativeRootBuildDir, ZEPHYR_WORKBENCH_DEBUG_DIRNAME);
  }

  /**
   * Build directory for this configuration under the application root.
   */
  getBuildDir(application: ZephyrApplication): string {
    return path.join(application.appRootPath, this.relativeBuildDir);
  }

  // Some generated layouts place artifacts under an extra directory: the app
  // folder for a single-image build, or a domain name for a sysbuild build. Probe
  // the nested shape (nested dir name = domain when given, else the app folder)
  // before the flat shape, so an artifact is only reported missing when neither exists.
  private getBuildArtifactCandidatesFor(application: ZephyrApplication, nestedDirName: string | undefined, ...segments: string[]): string[] {
    const buildDir = this.getBuildDir(application);
    const candidates: string[] = [];

    if (nestedDirName && nestedDirName.length > 0) {
      candidates.push(path.join(buildDir, nestedDirName, ...segments));
    }
    candidates.push(path.join(buildDir, ...segments));

    return candidates;
  }

  private getBuildArtifactCandidates(application: ZephyrApplication, ...segments: string[]): string[] {
    return this.getBuildArtifactCandidatesFor(application, path.basename(application.appRootPath), ...segments);
  }

  getBuildArtifactPath(application: ZephyrApplication, ...segments: string[]): string | undefined {
    return this.getBuildArtifactCandidates(application, ...segments).find(candidate => fileExists(candidate));
  }

  // Resolve an artifact for a specific sysbuild domain (falls back to the app
  // folder / flat shapes when `domain` is undefined, i.e. non-sysbuild builds).
  getDomainBuildArtifactPath(application: ZephyrApplication, domain: string | undefined, ...segments: string[]): string | undefined {
    const nestedDirName = domain ?? path.basename(application.appRootPath);
    return this.getBuildArtifactCandidatesFor(application, nestedDirName, ...segments).find(candidate => fileExists(candidate));
  }

  getInternalDebugDir(application: ZephyrApplication): string {
    return path.join(application.appRootPath, this.relativeInternalDebugDir);
  }

  // Centralize config-specific env assembly so tasks, terminals and debug
  // helpers all derive the same BOARD/BUILD_DIR view.
  private composeBuildEnv(application: ZephyrApplication): { [key: string]: string; } {
    let baseEnv: { [key: string]: string; } = {
      BOARD: this.boardIdentifier,
      BUILD_DIR: this.getBuildDir(application),
    };

    // The build configuration settings reach CMake through the build's -C file, never the
    // environment, which every image of a sysbuild build reads (see CMAKE_SETTING_KEYS).
    const additionalEnv = getBuildEnv(withoutCmakeSettings(this.envVars));
    baseEnv = { ...baseEnv, ...additionalEnv };
    return baseEnv;
  }

  /** Whether this build configuration uses sysbuild (multi-domain builds). */
  isSysbuild(): boolean {
    return String(this.sysbuild).toLowerCase() === "true";
  }

  getBuildEnv(application: ZephyrApplication): { [key: string]: string; } {
    return this.composeBuildEnv(application);
  }

  getBuildEnvWithVar(application: ZephyrApplication): { [key: string]: string; } {
    return this.composeBuildEnv(application);
  }

  async getCompatibleRunners(application: ZephyrApplication): Promise<string[]> {
    const runnersYaml = readRunnersYamlForProject(application, this);
    let runners = runnersYaml?.runners ?? [];

    // Fall back to board metadata when runners.yaml has not been generated yet.
    if (runners.length === 0) {
      try {
        const westWorkspace = getWestWorkspace(application.westWorkspaceRootPath);
        const board = await getBoardFromIdentifier(this.boardIdentifier, westWorkspace, application, this);
        runners = board.getCompatibleRunners();
      } catch {
        runners = [];
      }
    }

    return runners;
  }

  getPyOCDTarget(application: ZephyrApplication, domain?: string): string | undefined {
    if (domain) {
      const runnersYamlPath = this.getDomainBuildArtifactPath(application, domain, 'zephyr', 'runners.yaml');
      return getPyOcdTargetFromRunnersYaml(runnersYamlPath ? readRunnersYamlFile(runnersYamlPath) : undefined);
    }
    return getPyOcdTargetFromRunnersYaml(readRunnersYamlForProject(application, this));
  }

  getKConfigValue(application: ZephyrApplication, configKey: string, domain?: string): string | undefined {
    const dotConfig = this.getDomainBuildArtifactPath(application, domain, 'zephyr', '.config');
    if (dotConfig && fileExists(dotConfig)) {
      return getConfigValue(dotConfig, configKey);
    }
    return undefined;
  }

  // Exported for the MCP run_command tool, which runs a command in this same
  // environment, possibly for another shell than the terminal's (`shell`).
  static buildTerminalContext(
    application: ZephyrApplication,
    buildConfig: ZephyrBuildConfig,
    shell: { path: string; args?: string[] } = getResolvedShell(),
  ) {
    const { path: shellPath, args: shellArgs } = shell;
    const shellType = classifyShell(shellPath);
    const zephyrSdk = tryGetZephyrSdkInstallation(application.zephyrSdkPath);
    const westWorkspace = getWestWorkspace(application.westWorkspaceRootPath);
    const isWinPosix = process.platform === 'win32' &&
      (shellType === 'bash' || shellType === 'zsh' ||
        shellType === 'dash' || shellType === 'fish');

    const venvPath = application.venvPath;
    const toolchainEnv = application.getToolchainEnv();

    // "Zephyr build system" holds anything Zephyr / west / CMake actually consume:
    // ZEPHYR_BASE, BOARD, plus user-configured Zephyr env vars from west.yml or the
    // build-config UI (BOARD_ROOT, DTS_ROOT, SNIPPETS, ...). The settings the build
    // passes to CMake (EXTRA_CONF_FILE, SHIELD, ...) are only shown, in "Build settings".
    // "Other env variables" holds names we synthesize ourselves for the user's
    // convenience — nothing outside this extension reads them: BUILD_DIR is our
    // internal convention for the per-config build dir, WEST_ARGS / WEST_FLAGS_D
    // mirror buildConfig fields so the user can see what extra args / -D flags
    // their build config will pass.
    const SYNTHETIC_VAR_KEYS = new Set(['BUILD_DIR']);
    const wsEnv = westWorkspace.buildEnv;
    const cfgEnv = buildConfig.getBuildEnv(application);

    const buildSystemEnv: { [k: string]: string } = {};
    const otherEnv: { [k: string]: string } = {};
    for (const [k, v] of Object.entries({ ...wsEnv, ...cfgEnv })) {
      if (SYNTHETIC_VAR_KEYS.has(k)) {
        otherEnv[k] = v;
      } else {
        buildSystemEnv[k] = v;
      }
    }
    // Show the full west args line the user's build config will produce (e.g.
    // `--cmake-only -- -DCONF_FILE=foo`), composed exactly the way the build flow
    // composes it (variables expanded, paths normalized for the shell). One line
    // is easier to read than two synthetic vars.
    const composedWestArgs = composeWestBuildArgs(
      expandAndNormalizeWestArgs(buildConfig.westArgs, {
        shellKind: shellType,
        resolveVariable: makeConfiguredVariableResolver(application.appWorkspaceFolder),
      }),
      buildConfig.westFlagsD,
    );
    if (composedWestArgs) {
      otherEnv.WEST_ARGS = composedWestArgs;
    }

    const rustBinPath = application.selectedRustToolchainInstallation?.binPath;

    const groups: TerminalEnvGroup[] = [
      { label: 'Zephyr build system', env: buildSystemEnv },
      { label: 'Other env variables', env: otherEnv },
      {
        label: 'Toolchain',
        // Make cargo/rustc usable in the terminal; prependRustBinPath keeps
        // the inherited PATH since TerminalOptions.env overrides per key.
        env: prependRustBinPath(
          { ...(zephyrSdk?.buildEnv ?? {}), ...toolchainEnv },
          rustBinPath,
        ),
      },
      {
        label: 'Helpers',
        env: {
          ...(isWinPosix ? { CHERE_INVOKING: '1' } : {}),
          ...(venvPath ? { PYTHON_VENV_PATH: venvPath } : {}),
        },
      },
    ];

    // POSIX shells on Windows get C:/-form env values (native west/cmake accept
    // them, and they survive any shell round-trip); PATH keeps its native
    // ';'-joined entries. cmd/PowerShell values pass through unchanged.
    const normalizedGroups = groups.map(g => ({
      label: g.label,
      env: normalizeEnvRecordForShell(shellType, g.env),
    }));

    // Flatten for VS Code's createTerminal({ env }) — that API only accepts a flat record.
    const env = normalizedGroups.reduce<{ [key: string]: string }>((acc, g) => ({ ...acc, ...g.env }), {});

    return {
      shellPath,
      shellArgs,
      shellType,
      env,
      groups: normalizedGroups,
      infoGroups: ZephyrBuildConfig.buildSettingsInfoGroups(application, westWorkspace, buildConfig, shellType),
      cwd: fs.existsSync(buildConfig.getBuildDir(application)) ? buildConfig.getBuildDir(application) : application.appRootPath,
    };
  }

  /**
   * The terminal's "Build settings" group: the settings the build passes to CMake instead
   * of the environment, and, once a build has written its -C file, the clean rebuild
   * command, the one the Build button runs, for typing it by hand.
   */
  private static buildSettingsInfoGroups(
    application: ZephyrApplication,
    westWorkspace: WestWorkspace,
    buildConfig: ZephyrBuildConfig,
    shellType: string,
  ): TerminalEnvGroup[] {
    const settings = getBuildEnv(Object.fromEntries(
      CMAKE_SETTING_KEYS.map(key => [key, buildConfig.envVars[key]]),
    ));
    const info: { [key: string]: string } = normalizeEnvRecordForShell(shellType, settings);
    try {
      const pristineBuild = prepareWestBuildExecution(application, westWorkspace, buildConfig, { pristine: 'always', shellKind: shellType });
      if (pristineBuild.cmakeSettingsFile && fileExists(pristineBuild.cmakeSettingsFile.path)) {
        info.PRISTINE_BUILD_COMMAND = pristineBuild.command;
      }
    } catch {
      // Without a command line the group still shows the settings.
    }
    return [{ label: 'Build settings (passed to CMake by the build, not exported)', env: info }];
  }

  // Reuse path only: the shell is already running, so we have no choice but to
  // sendText. The user explicitly re-triggered "open terminal" on an existing one,
  // so a visible chained command is acceptable.
  private static refreshTerminal(
    terminal: vscode.Terminal,
    application: ZephyrApplication,
    buildConfig: ZephyrBuildConfig,
    envScript: string,
  ): void {
    const context = ZephyrBuildConfig.buildTerminalContext(application, buildConfig);
    const envScriptForShell = normalizePathForShell(context.shellType, envScript);
    const { setCommands, echoCommands } = buildTerminalEnvCommands(context.shellType, context.groups, context.infoGroups);

    const setupCommand = concatCommands(
      context.shellType,
      getShellClearCommand(context.shellType),
      getShellCdCommand(context.shellType, context.cwd),
      ...setCommands,
      getShellSourceCommand(context.shellType, envScriptForShell),
      ...echoCommands,
    );
    terminal.sendText(setupCommand);
  }

  // New-terminal path: env vars are already injected via createTerminal({ env }), so
  // the setup only needs to source the env script and print the grouped banner, after
  // the shell's own startup files (see createSetupTerminal).
  private static openTerminal(
    application: ZephyrApplication,
    buildConfig: ZephyrBuildConfig,
    envScript: string,
  ): vscode.Terminal {
    const context = ZephyrBuildConfig.buildTerminalContext(application, buildConfig);

    const opts: vscode.TerminalOptions = {
      name: `${application.appName} (${buildConfig.name}) Terminal`,
      shellPath: `${context.shellPath}`,
      shellArgs: context.shellArgs,
      env: context.env,
      cwd: context.cwd,
    };

    return createSetupTerminal(opts, context.shellType, envScript, context.groups, context.infoGroups);
  }

  static getTerminal(application: ZephyrApplication, buildConfig: ZephyrBuildConfig): vscode.Terminal {
    let envScript: string | undefined = getConfiguredWorkbenchPath(
      ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY,
      application.appWorkspaceFolder,
    );
    if (!envScript) {
      throw new Error('Missing Zephyr environment script.\nGo to File > Preferences > Settings > Extensions > Ac6 Zephyr');
    }

    const terminals = <vscode.Terminal[]>(<any>vscode.window).terminals;
    for (let i = 0; i < terminals.length; i++) {
      const currentTerminal = terminals[i];
      if (currentTerminal.name === `${application.appName} (${buildConfig.name}) Terminal`) {
        ZephyrBuildConfig.refreshTerminal(currentTerminal, application, buildConfig, envScript);
        return currentTerminal;
      }
    }

    return ZephyrBuildConfig.openTerminal(application, buildConfig, envScript);
  }
}
