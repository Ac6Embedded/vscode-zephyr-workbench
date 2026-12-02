// Zephyr Workbench task provider and helpers.
// Centralizes task definitions plus tasks.json load/merge/save logic to avoid overwriting user content.
import { AsyncLocalStorage } from 'async_hooks';
import * as fs from 'fs';
import * as fsPromise from 'fs/promises';
import * as path from 'path';
import * as ts from 'typescript';
import * as vscode from 'vscode';
import { WestWorkspace } from '../models/WestWorkspace';
import { ZephyrApplication } from '../models/ZephyrApplication';
import { ZephyrBoard } from '../models/ZephyrBoard';
import type { ZephyrBuildConfig } from '../models/ZephyrBuildConfig';
import { ArmGnuToolchainInstallation, ensureWindowsExecutableExtension, GlobalZephyrSdkInstallation, normalizeZephyrSdkVariant, prependRustBinPath, RustToolchainInstallation, ZephyrSdkInstallation, IarToolchainInstallation } from '../models/ToolchainInstallations';
import {
  ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY,
  ZEPHYR_PROJECT_INTELLISENSE_PROVIDER_SETTING_KEY,
  ZEPHYR_PROJECT_RUST_SETTING_KEY,
  ZEPHYR_PROJECT_SDK_GLOBAL_VALUE,
  ZEPHYR_PROJECT_SDK_SETTING_KEY,
  ZEPHYR_PROJECT_TOOLCHAIN_SETTING_KEY,
  ZEPHYR_PROJECT_IAR_SETTING_KEY,
  ZEPHYR_PROJECT_WEST_WORKSPACE_SETTING_KEY,
  ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY,
  ZEPHYR_WORKBENCH_SETTING_SECTION_KEY,
  ZEPHYR_WORKBENCH_VENV_PATH_SETTING_KEY,
} from '../constants';
import { IntelliSenseProviderId } from '../utils/intellisense/providerAvailability';
import {
  applyCppToolsSuppression,
  ensureManagedClangdArguments,
  getQueryDriverFallbackGlob,
  getQueryDriverGlobForCompiler,
  restartClangdServer,
  updateClangdConfigFile,
} from '../utils/intellisense/clangdConfig';
import { concatCommands, getConfiguredVenvPath, getConfiguredWorkbenchPath, getEnvVarFormat, getShell, getShellArgs, getShellExe, getShellSourceCommand, isCygwin, isOverCommandPromptLimit, makeConfiguredVariableResolver, normalizePathForShell, resolveConfiguredPath, toPortableWorkspaceFolderPath } from '../utils/execUtils';
import { expandAndNormalizeWestArgs, ExpandWestArgsOptions } from '../utils/zephyr/westArgUtils';
import { findArmGnuToolchainInstallation, getWestWorkspace, msleep, tryGetZephyrSdkInstallation } from '../utils/utils';
import { getStaticFlashRunnerNames } from '../utils/debugTools/debugUtils';
import { normalizeStoredToolchainVariant } from '../utils/toolchainSelection';
import { prepareWestBuildExecution, writeCmakeSettingsFile } from '../utils/zephyr/westBuildExecution';
import { readRunnersYamlForProject } from '../utils/zephyr/runnersYamlUtils';
import { cleanupEmptyWorkspaceSettings } from '../utils/vscodeWorkspaceCleanup';
import {
  findContainingWorkspaceApplicationEntry,
  getEffectiveWorkspaceApplicationEntry,
  readWorkspaceApplicationEntries,
  resolveWorkspaceApplicationPath,
  setSelectedWorkspaceApplicationPath,
  updateWorkspaceApplicationEntry,
} from '../utils/zephyr/workspaceApplications';

export interface TaskConfig {
  version: string;
  tasks: ZephyrTaskDefinition[];
  [key: string]: any;
}
export interface ZephyrTaskDefinition extends vscode.TaskDefinition {
  label: string;
  type: string;
  command: string;
  [key: string]: any;
  args: string[];
  config?: string;
}

const ZEPHYR_TASK_TYPE = 'zephyr-workbench';

/**
 * The application a task runs for: the internal `__appRootPath` of a task the
 * workbench built, else the declared `appRoot` that VS Code keeps when a task
 * is saved to tasks.json. A relative `appRoot` is relative to the folder.
 */
export function taskAppRootPath(definition: vscode.TaskDefinition, folder?: vscode.WorkspaceFolder): string | undefined {
  if (typeof definition.__appRootPath === 'string') {
    return definition.__appRootPath;
  }
  const declared = typeof definition.appRoot === 'string' ? definition.appRoot.trim() : '';
  if (!declared) {
    return undefined;
  }
  return path.isAbsolute(declared) || !folder ? declared : path.join(folder.uri.fsPath, declared);
}

const westBuildTask: ZephyrTaskDefinition = {
  label: "West Build",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: ["$gcc"],
  group: {
    kind: "build",
    isDefault: true
  },
  command: "west",
  config: "primary",
  args: [
    "build",
    "--pristine never",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const rebuildTask: ZephyrTaskDefinition = {
  label: "West Rebuild",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: ["$gcc"],
  group: {
    kind: "build",
    isDefault: false
  },
  command: "west",
  config: "primary",
  args: [
    "build",
    "-p always",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const guiConfigTask: ZephyrTaskDefinition = {
  label: "Gui config",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t guiconfig",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const menuconfigTask: ZephyrTaskDefinition = {
  label: "Menuconfig",
  type: ZEPHYR_TASK_TYPE,
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t menuconfig",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const hardenConfigTask: ZephyrTaskDefinition = {
  label: "Harden Config",
  type: ZEPHYR_TASK_TYPE,
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t hardenconfig",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

// Runs only the CMake configure stage (no compilation), the same first step
// `west build -t menuconfig` performs before launching the TUI. The Kconfig Manager
// uses it to configure a fresh/pristine build so `.config` and edt.pickle exist.
const cmakeOnlyTask: ZephyrTaskDefinition = {
  label: "Configure (CMake only)",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "--cmake-only",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const flashTask: ZephyrTaskDefinition = {
  label: "West Flash",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "flash",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const ramReportTask: ZephyrTaskDefinition = {
  label: "West RAM Report",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t ram_report",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const romReportTask: ZephyrTaskDefinition = {
  label: "West ROM Report",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t rom_report",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const ramPlotTask: ZephyrTaskDefinition = {
  label: "West RAM Plot",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t ram_plot",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const romPlotTask: ZephyrTaskDefinition = {
  label: "West ROM Plot",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t rom_plot",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const puncoverTask: ZephyrTaskDefinition = {
  label: "West Puncover",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t puncover",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const dtDoctorTask: ZephyrTaskDefinition = {
  label: "DT Doctor",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\"",
    "-- -DZEPHYR_SCA_VARIANT=dtdoctor"
  ]
};

const westDashboardTask: ZephyrTaskDefinition = {
  label: "West Dashboard",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "build",
    "-t dashboard",
    "--board ${config:zephyr-workbench.build.configurations.0.board}",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const spdxInitTask: ZephyrTaskDefinition = {
  label: "SPDX init",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "spdx",
    "--init",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const spdxGenerateTask: ZephyrTaskDefinition = {
  label: "SPDX generate",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "spdx",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const spdxGenerate3Task: ZephyrTaskDefinition = {
  label: "SPDX generate 3.0",
  type: ZEPHYR_TASK_TYPE,
  problemMatcher: [],
  command: "west",
  config: "primary",
  args: [
    "spdx",
    "--spdx-version 3.0",
    "--build-dir \"${workspaceFolder}/build/${config:zephyr-workbench.build.configurations.0.name}\""
  ]
};

const tasksMap = new Map<string, ZephyrTaskDefinition>([
  [westBuildTask.label, westBuildTask],
  [rebuildTask.label, rebuildTask],
  [guiConfigTask.label, guiConfigTask],
  [menuconfigTask.label, menuconfigTask],
  [hardenConfigTask.label, hardenConfigTask],
  [cmakeOnlyTask.label, cmakeOnlyTask],
  [flashTask.label, flashTask],
  [ramReportTask.label, ramReportTask],
  [romReportTask.label, romReportTask],
  [ramPlotTask.label, ramPlotTask],
  [romPlotTask.label, romPlotTask],
  [puncoverTask.label, puncoverTask],
  [dtDoctorTask.label, dtDoctorTask],
  [westDashboardTask.label, westDashboardTask],
  [spdxInitTask.label, spdxInitTask],
  [spdxGenerateTask.label, spdxGenerateTask],
  [spdxGenerate3Task.label, spdxGenerate3Task]
]);

// Subcommands of `west` that don't take --board. We skip auto-injection of --board for these
// so commands like `west spdx --build-dir ...` aren't passed a redundant flag. `west flash`
// has no --board either: its parser accepts prefixes, so --board was read as --board-dir,
// and only worked because west takes the board folder from runners.yaml.
const WEST_SUBCOMMANDS_WITHOUT_BOARD = new Set(['spdx', 'flash']);

const BUILTIN_TASK_LABELS = new Set(tasksMap.keys());

function isWorkbenchTask(task: { type?: string } | undefined): boolean {
  return task?.type === ZEPHYR_TASK_TYPE;
}

export function isReservedTaskLabel(label: string): boolean {
  return BUILTIN_TASK_LABELS.has(label.trim());
}

interface ParsedWestBuildTaskOptions {
  pristine: 'never' | 'always';
  target?: string;
  additionalCmakeArgs?: string;
  cmakeOnly?: boolean;
}

function parseWestBuildTaskOptions(args: string[] | undefined): ParsedWestBuildTaskOptions {
  const parsed: ParsedWestBuildTaskOptions = { pristine: 'never' };
  const safeArgs = Array.isArray(args) ? args : [];

  for (let index = 0; index < safeArgs.length; index++) {
    const arg = safeArgs[index]?.trim();
    if (!arg) {
      continue;
    }

    if (arg === '-p always' || arg === '--pristine always' || arg === '-p=always' || arg === '--pristine=always') {
      parsed.pristine = 'always';
      continue;
    }

    if (arg === '--cmake-only') {
      parsed.cmakeOnly = true;
      continue;
    }

    if (arg.startsWith('-t ')) {
      parsed.target = arg.slice(3).trim();
      continue;
    }

    if (arg.startsWith('--target ')) {
      parsed.target = arg.slice('--target '.length).trim();
      continue;
    }

    if (arg === '--' && index + 1 < safeArgs.length) {
      parsed.additionalCmakeArgs = safeArgs.slice(index + 1).join(' ').trim();
      break;
    }

    if (arg.startsWith('-- ')) {
      parsed.additionalCmakeArgs = arg.slice(3).trim();
      break;
    }
  }

  return parsed;
}

type TasksJsonConfig = TaskConfig & { inputs?: any[] };
type SettingsJsonConfig = Record<string, any>;
type CCppPropertiesConfig = Record<string, any> & {
  configurations?: any[];
  version?: number;
};
type CCppPropertiesConfiguration = Record<string, any> & {
  name?: string;
  compileCommands?: string | string[];
  compilerPath?: string;
};
type GeneratedSettingsPathMode = NonNullable<DefaultProjectSettingsOptions['pathMode']>;
type CCppConfigurationUpdate = {
  compilerPath?: string;
  compileCommandsPath?: string;
  pathMode?: GeneratedSettingsPathMode;
};
type CCppPropertiesUpdateOptions = CCppConfigurationUpdate & {
  createConfiguration?: boolean;
};
export type DefaultApplicationSettingsState = {
  values: SettingsJsonConfig;
  deleteKeys: string[];
};

// Quiet mode for the settings writers below. A caller with no one to read a
// notification, such as an AI agent tool, runs them inside
// collectSettingsWarnings and gets the warnings back instead; everyone else
// keeps the notifications.
const settingsWarningSink = new AsyncLocalStorage<string[]>();

/**
 * Run `work` with the warnings of the application settings writers collected
 * into `warnings` rather than shown, for everything `work` awaits.
 */
export function collectSettingsWarnings<T>(warnings: string[], work: () => Promise<T>): Promise<T> {
  return settingsWarningSink.run(warnings, work);
}

/** collectSettingsWarnings for synchronous work, such as building a task with buildDirectTask. */
export function collectSettingsWarningsSync<T>(warnings: string[], work: () => T): T {
  return settingsWarningSink.run(warnings, work);
}

function warnAboutSettings(message: string): void {
  const sink = settingsWarningSink.getStore();
  if (sink) {
    sink.push(message);
    return;
  }
  vscode.window.showWarningMessage(message);
}

const CPP_CONFIGURATION_NAME = 'Zephyr Workbench';
const LEGACY_CPP_COMPILER_PATH_KEY = 'C_Cpp.default.compilerPath';
const LEGACY_CPP_COMPILE_COMMANDS_KEY = 'C_Cpp.default.compileCommands';

export interface CreateTasksJsonOptions {
  zephyrSdkPath?: string;
  westWorkspace?: WestWorkspace;
}

export interface DefaultProjectSettingsOptions {
  toolchainVariant?: string;
  intellisenseProvider?: IntelliSenseProviderId;
  venvPath?: string;
  pathMode?: 'relative' | 'absolute';
  preferConfigurationApi?: boolean;
}

// Load tasks.json (if it exists) into a normalized structure and keep the serialized
// version so we can avoid rewriting the file when nothing changed.
async function ensureTasksFile(workspaceFolder: vscode.WorkspaceFolder): Promise<{ config: TasksJsonConfig, tasksJsonPath: string, serialized?: string }> {
  const vscodeFolderPath = path.join(workspaceFolder.uri.fsPath, '.vscode');
  const tasksJsonPath = path.join(vscodeFolderPath, 'tasks.json');

  await fsPromise.mkdir(vscodeFolderPath, { recursive: true });

  let config: TasksJsonConfig = { version: "2.0.0", tasks: [] };
  let serialized: string | undefined;

  if (fs.existsSync(tasksJsonPath)) {
    try {
      serialized = await fsPromise.readFile(tasksJsonPath, 'utf8');
      const parsed = JSON.parse(serialized);
      config = {
        version: typeof parsed.version === 'string' ? parsed.version : "2.0.0",
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        ...parsed
      };
      if (!Array.isArray(config.tasks)) {
        config.tasks = [];
      }
    } catch {
      // Keep default config on parse errors or unreadable files
    }
  }

  if (!config.inputs || !Array.isArray(config.inputs)) {
    config.inputs = [];
  }

  if (!Array.isArray(config.tasks)) {
    config.tasks = [];
  }

  return { config, tasksJsonPath, serialized };
}

// Persist only when content actually differs to avoid clobbering timestamps/formatting needlessly.
async function writeTasksJson(tasksJsonPath: string, config: TasksJsonConfig, previousSerialized?: string): Promise<boolean> {
  const nextSerialized = JSON.stringify(config, null, 2);
  if (nextSerialized === previousSerialized) {
    return false;
  }

  await fsPromise.writeFile(tasksJsonPath, nextSerialized, 'utf8');
  return true;
}

async function ensureSettingsFile(workspaceFolder: vscode.WorkspaceFolder): Promise<{ config: SettingsJsonConfig, settingsJsonPath: string, serialized?: string, directWriteSupported: boolean }> {
  const vscodeFolderPath = path.join(workspaceFolder.uri.fsPath, '.vscode');
  const settingsJsonPath = path.join(vscodeFolderPath, 'settings.json');

  await fsPromise.mkdir(vscodeFolderPath, { recursive: true });

  if (!fs.existsSync(settingsJsonPath)) {
    return { config: {}, settingsJsonPath, directWriteSupported: true };
  }

  try {
    const serialized = await fsPromise.readFile(settingsJsonPath, 'utf8');
    const parsed = ts.parseConfigFileTextToJson(settingsJsonPath, serialized);
    if (parsed.error || !parsed.config || typeof parsed.config !== 'object' || Array.isArray(parsed.config)) {
      return { config: {}, settingsJsonPath, serialized, directWriteSupported: false };
    }

    return {
      config: parsed.config as SettingsJsonConfig,
      settingsJsonPath,
      serialized,
      directWriteSupported: true
    };
  } catch {
    return { config: {}, settingsJsonPath, directWriteSupported: false };
  }
}

async function writeSettingsJson(settingsJsonPath: string, config: SettingsJsonConfig, previousSerialized?: string): Promise<boolean> {
  const nextSerialized = JSON.stringify(config, null, 2);
  if (nextSerialized === previousSerialized) {
    return false;
  }

  await fsPromise.writeFile(settingsJsonPath, nextSerialized, 'utf8');
  return true;
}

function upsertPrimaryBuildConfig(existingConfigs: unknown, boardIdentifier: string): any[] {
  const configs = Array.isArray(existingConfigs)
    ? existingConfigs.filter(config => config && typeof config === 'object' && (config as { name?: string }).name !== 'primary')
    : [];

  configs.push({
    name: 'primary',
    board: boardIdentifier,
    active: 'true'
  });

  return configs;
}

function resolveStoredToolchainVariant(
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
  requestedVariant?: string,
): string {
  if (toolchainInstallation instanceof ZephyrSdkInstallation) {
    return normalizeZephyrSdkVariant(requestedVariant, toolchainInstallation);
  }
  if (toolchainInstallation instanceof ArmGnuToolchainInstallation) {
    return 'gnuarmemb';
  }
  if (toolchainInstallation instanceof RustToolchainInstallation) {
    // The stored variant always describes the C toolchain: derive it from the
    // Rust entry's link ('rust' is never a variant value).
    if (toolchainInstallation.cToolchainType === 'gnuarmemb') {
      return 'gnuarmemb';
    }
    return normalizeZephyrSdkVariant(
      requestedVariant,
      toolchainInstallation.cToolchainPath
        ? tryGetZephyrSdkInstallation(toolchainInstallation.cToolchainPath)
        : undefined,
    );
  }
  return 'iar';
}

function formatGeneratedSettingsPath(
  targetPath: string,
  workspaceFolder: vscode.WorkspaceFolder,
  options: DefaultProjectSettingsOptions,
): string {
  return options.pathMode === 'absolute'
    ? targetPath
    : toPortableWorkspaceFolderPath(targetPath, workspaceFolder);
}

function hasOwnSetting(config: SettingsJsonConfig, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(config, key);
}

function inferGeneratedPathMode(existingValue: unknown): GeneratedSettingsPathMode | undefined {
  const value = Array.isArray(existingValue) ? existingValue[0] : existingValue;
  return typeof value === 'string' && value.startsWith('${workspaceFolder}')
    ? 'relative'
    : undefined;
}

function formatUpdatedPath(
  targetPath: string,
  workspaceFolder: vscode.WorkspaceFolder,
  pathMode?: GeneratedSettingsPathMode,
  existingValue?: unknown,
): string {
  return formatGeneratedSettingsPath(targetPath, workspaceFolder, {
    pathMode: pathMode ?? inferGeneratedPathMode(existingValue) ?? 'absolute',
  });
}

function getDefaultCompilerPath(
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
  zephyrBoard: ZephyrBoard,
  requestedVariant?: string,
): string {
  // A hand-typed custom board has no known arch, so there is no toolchain-specific
  // compiler path to resolve. IntelliSense recovers it from compile_commands after
  // the first build.
  if (!zephyrBoard.arch) {
    return '';
  }

  if (toolchainInstallation instanceof RustToolchainInstallation) {
    // IntelliSense follows the linked C toolchain of the Rust group.
    if (toolchainInstallation.cToolchainType === 'gnuarmemb' && toolchainInstallation.cToolchainPath) {
      return findArmGnuToolchainInstallation(toolchainInstallation.cToolchainPath)?.compilerPath ?? '';
    }
    if (toolchainInstallation.cToolchainType === 'zephyr-sdk' && toolchainInstallation.cToolchainPath) {
      return tryGetZephyrSdkInstallation(toolchainInstallation.cToolchainPath)
        ?.getCompilerPath(
          zephyrBoard.arch,
          undefined,
          resolveStoredToolchainVariant(toolchainInstallation, requestedVariant),
        ) ?? '';
    }
    return '';
  }

  return toolchainInstallation instanceof ZephyrSdkInstallation
    ? toolchainInstallation.getCompilerPath(
        zephyrBoard.arch,
        undefined,
        resolveStoredToolchainVariant(toolchainInstallation, requestedVariant),
      )
    : toolchainInstallation.compilerPath;
}

/**
 * When an application selects clangd, generate its .clangd file, disable the
 * cpptools engine for the folder so the two providers do not double up, and
 * register the toolchain's query-driver glob. No-op for cpptools apps, so the
 * existing c_cpp_properties.json flow is left byte-for-byte unchanged.
 */
async function applyIntelliSenseProviderExtras(
  workspaceFolder: vscode.WorkspaceFolder,
  compilerPath: string,
  compileCommandsPath: string,
  sdkRootPath: string,
  options: DefaultProjectSettingsOptions,
): Promise<void> {
  if (options.intellisenseProvider !== 'clangd') {
    return;
  }
  await updateClangdConfigFile(workspaceFolder, {
    compileCommandsDir: path.dirname(compileCommandsPath),
    pathMode: options.pathMode,
  });
  await applyCppToolsSuppression(workspaceFolder);
  const glob = getQueryDriverGlobForCompiler(compilerPath) ?? getQueryDriverFallbackGlob(sdkRootPath);
  if (await ensureManagedClangdArguments([glob])) {
    await restartClangdServer();
  }
}

function getToolchainSdkRootPath(
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
): string {
  if (toolchainInstallation instanceof GlobalZephyrSdkInstallation) {
    return '';
  }
  if (toolchainInstallation instanceof ZephyrSdkInstallation) {
    return toolchainInstallation.rootUri.fsPath;
  }
  return '';
}

/** The settings a created or imported application gets, as setDefault*Settings write them. */
export function buildDefaultApplicationSettings(
  workspaceFolder: vscode.WorkspaceFolder,
  westWorkspace: WestWorkspace,
  zephyrBoard: ZephyrBoard,
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
  options: DefaultProjectSettingsOptions,
  includeWestWorkspace: boolean,
): DefaultApplicationSettingsState {
  const boardIdentifier = zephyrBoard.identifier ?? '';
  const toolchainVariant = resolveStoredToolchainVariant(toolchainInstallation, options.toolchainVariant);
  const formatPath = (targetPath: string) => formatGeneratedSettingsPath(targetPath, workspaceFolder, options);
  const values: SettingsJsonConfig = {
    'build.configurations': upsertPrimaryBuildConfig(undefined, boardIdentifier),
  };
  const deleteKeys: string[] = [];

  if (includeWestWorkspace) {
    values[ZEPHYR_PROJECT_WEST_WORKSPACE_SETTING_KEY] = formatPath(westWorkspace.rootUri.fsPath);
  }

  if (toolchainInstallation instanceof ZephyrSdkInstallation) {
    values[ZEPHYR_PROJECT_TOOLCHAIN_SETTING_KEY] = toolchainVariant;
    // A global SDK is stored as the 'global' sentinel: the build then omits
    // ZEPHYR_SDK_INSTALL_DIR and the build system auto-discovers the SDK.
    values[ZEPHYR_PROJECT_SDK_SETTING_KEY] = toolchainInstallation instanceof GlobalZephyrSdkInstallation
      ? ZEPHYR_PROJECT_SDK_GLOBAL_VALUE
      : formatPath(toolchainInstallation.rootUri.fsPath);
    deleteKeys.push(ZEPHYR_PROJECT_IAR_SETTING_KEY, ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY, ZEPHYR_PROJECT_RUST_SETTING_KEY);
  } else if (toolchainInstallation instanceof IarToolchainInstallation) {
    values[ZEPHYR_PROJECT_TOOLCHAIN_SETTING_KEY] = 'iar';
    values[ZEPHYR_PROJECT_IAR_SETTING_KEY] = formatPath(toolchainInstallation.iarPath);
    values[ZEPHYR_PROJECT_SDK_SETTING_KEY] = formatPath(toolchainInstallation.zephyrSdkPath);
    deleteKeys.push(ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY, ZEPHYR_PROJECT_RUST_SETTING_KEY);
  } else if (toolchainInstallation instanceof RustToolchainInstallation) {
    // Rust entry: store the C variant derived from the link plus the rust
    // path; the C toolchain settings mirror the link like a direct pick.
    values[ZEPHYR_PROJECT_TOOLCHAIN_SETTING_KEY] = toolchainVariant;
    values[ZEPHYR_PROJECT_RUST_SETTING_KEY] = formatPath(toolchainInstallation.toolchainPath);
    if (toolchainInstallation.cToolchainType === 'gnuarmemb' && toolchainInstallation.cToolchainPath) {
      values[ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY] = formatPath(toolchainInstallation.cToolchainPath);
      deleteKeys.push(ZEPHYR_PROJECT_SDK_SETTING_KEY, ZEPHYR_PROJECT_IAR_SETTING_KEY);
    } else if (toolchainInstallation.cToolchainType === 'zephyr-sdk' && toolchainInstallation.cToolchainPath) {
      values[ZEPHYR_PROJECT_SDK_SETTING_KEY] = formatPath(toolchainInstallation.cToolchainPath);
      deleteKeys.push(ZEPHYR_PROJECT_IAR_SETTING_KEY, ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY);
    } else {
      deleteKeys.push(ZEPHYR_PROJECT_SDK_SETTING_KEY, ZEPHYR_PROJECT_IAR_SETTING_KEY, ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY);
    }
  } else {
    values[ZEPHYR_PROJECT_TOOLCHAIN_SETTING_KEY] = 'gnuarmemb';
    values[ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY] = formatPath(toolchainInstallation.toolchainPath);
    deleteKeys.push(ZEPHYR_PROJECT_SDK_SETTING_KEY, ZEPHYR_PROJECT_IAR_SETTING_KEY, ZEPHYR_PROJECT_RUST_SETTING_KEY);
  }

  if (options.venvPath) {
    values[ZEPHYR_WORKBENCH_VENV_PATH_SETTING_KEY] = formatPath(options.venvPath);
  }

  if (options.intellisenseProvider) {
    values[ZEPHYR_PROJECT_INTELLISENSE_PROVIDER_SETTING_KEY] = options.intellisenseProvider;
  }

  return { values, deleteKeys };
}

function getCppPropertiesPath(workspaceFolder: vscode.WorkspaceFolder): string {
  return path.join(workspaceFolder.uri.fsPath, '.vscode', 'c_cpp_properties.json');
}

async function readCppPropertiesFile(
  workspaceFolder: vscode.WorkspaceFolder,
  showWarning = true,
): Promise<{ config: CCppPropertiesConfig, cppPropertiesPath: string, serialized: string } | undefined> {
  const cppPropertiesPath = getCppPropertiesPath(workspaceFolder);
  if (!fs.existsSync(cppPropertiesPath)) {
    return undefined;
  }

  try {
    const serialized = await fsPromise.readFile(cppPropertiesPath, 'utf8');
    const parsed = ts.parseConfigFileTextToJson(cppPropertiesPath, serialized);
    if (parsed.error || !parsed.config || typeof parsed.config !== 'object' || Array.isArray(parsed.config)) {
      if (showWarning) {
        warnAboutSettings('Cannot setup C/C++ properties: c_cpp_properties.json format is invalid.');
      }
      return undefined;
    }
    return { config: parsed.config, cppPropertiesPath, serialized };
  } catch {
    if (showWarning) {
      warnAboutSettings('Cannot setup C/C++ properties: c_cpp_properties.json could not be parsed.');
    }
    return undefined;
  }
}

function getZephyrCppConfiguration(config: CCppPropertiesConfig): CCppPropertiesConfiguration | undefined {
  if (!Array.isArray(config.configurations)) {
    return undefined;
  }

  return config.configurations.find(configuration =>
    configuration && typeof configuration === 'object' && configuration.name === CPP_CONFIGURATION_NAME
  ) as CCppPropertiesConfiguration | undefined;
}

function getCompileCommandsValue(configuration: CCppPropertiesConfiguration): string | undefined {
  const value = Array.isArray(configuration.compileCommands)
    ? configuration.compileCommands[0]
    : configuration.compileCommands;
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function getForceRefreshCompileCommandsValue(value: string | string[]): string | string[] {
  const dummyValue = (entry: string) => `${entry}.force-refresh`;
  return Array.isArray(value)
    ? value.map(entry => typeof entry === 'string' ? dummyValue(entry) : entry)
    : dummyValue(value);
}

async function updateCppPropertiesFile(
  workspaceFolder: vscode.WorkspaceFolder,
  update: CCppPropertiesUpdateOptions,
): Promise<boolean> {
  let config: CCppPropertiesConfig = { configurations: [], version: 4 };
  let serialized: string | undefined;
  const cppPropertiesPath = getCppPropertiesPath(workspaceFolder);
  const cppPropertiesExists = fs.existsSync(cppPropertiesPath);
  const parsedFile = await readCppPropertiesFile(workspaceFolder);

  if (parsedFile) {
    config = parsedFile.config;
    serialized = parsedFile.serialized;
  } else if (cppPropertiesExists) {
    return false;
  } else if (update.createConfiguration) {
    await fsPromise.mkdir(path.dirname(cppPropertiesPath), { recursive: true });
  } else {
    return false;
  }

  if (!Array.isArray(config.configurations)) {
    config.configurations = [];
  }
  if (typeof config.version !== 'number') {
    config.version = 4;
  }

  const existingIndex = config.configurations.findIndex(configuration =>
    configuration && typeof configuration === 'object' && configuration.name === CPP_CONFIGURATION_NAME
  );

  if (existingIndex === -1) {
    if (!update.createConfiguration) {
      return false;
    }
    config.configurations.push({ name: CPP_CONFIGURATION_NAME });
  }

  const configuration = config.configurations[existingIndex === -1 ? config.configurations.length - 1 : existingIndex] as CCppPropertiesConfiguration;
  if (update.compileCommandsPath) {
    configuration.compileCommands = [
      formatUpdatedPath(update.compileCommandsPath, workspaceFolder, update.pathMode, configuration.compileCommands),
    ];
  }
  if (update.compilerPath) {
    configuration.compilerPath = formatUpdatedPath(
      ensureWindowsExecutableExtension(update.compilerPath),
      workspaceFolder,
      update.pathMode,
      configuration.compilerPath,
    );
  }

  const nextSerialized = JSON.stringify(config, null, 2);
  if (nextSerialized !== serialized) {
    await fsPromise.writeFile(cppPropertiesPath, nextSerialized, 'utf8');
  }
  return true;
}

export async function createCppPropertiesCompileCommandsRefresh(workspaceFolder: vscode.WorkspaceFolder): Promise<() => Promise<void>> {
  const parsedFile = await readCppPropertiesFile(workspaceFolder, false);
  const zephyrConfiguration = parsedFile ? getZephyrCppConfiguration(parsedFile.config) : undefined;
  const configuredCompileCommandsPath = zephyrConfiguration ? getCompileCommandsValue(zephyrConfiguration) : undefined;
  const compileCommandsPath = resolveConfiguredPath(configuredCompileCommandsPath, workspaceFolder);

  // Missing c_cpp_properties.json or missing Zephyr Workbench config is valid; leave it as a quiet no-op.
  if (!compileCommandsPath || fs.existsSync(compileCommandsPath)) {
    return async () => {};
  }

  return async () => {
    if (!fs.existsSync(compileCommandsPath)) {
      return;
    }

    const latestFile = await readCppPropertiesFile(workspaceFolder, false);
    // The file or Zephyr Workbench config may have been removed while the build was running; that is still fine.
    const latestZephyrConfiguration = latestFile ? getZephyrCppConfiguration(latestFile.config) : undefined;
    const originalCompileCommands = latestZephyrConfiguration?.compileCommands;
    if (!latestFile || !latestZephyrConfiguration || (typeof originalCompileCommands !== 'string' && !Array.isArray(originalCompileCommands))) {
      return;
    }

    try {
      // Workaround for cpptools: when compile_commands.json appears after the path was configured,
      // IntelliSense can miss it. Force a visible setting change, then restore the real value.
      latestZephyrConfiguration.compileCommands = getForceRefreshCompileCommandsValue(originalCompileCommands);
      await fsPromise.writeFile(latestFile.cppPropertiesPath, JSON.stringify(latestFile.config, null, 2), 'utf8');
      await msleep(2000);
      latestZephyrConfiguration.compileCommands = originalCompileCommands;
      await fsPromise.writeFile(latestFile.cppPropertiesPath, JSON.stringify(latestFile.config, null, 2), 'utf8');
    } catch {
      warnAboutSettings('Cannot refresh C/C++ properties for IntelliSense.');
    }
  };
}

async function writeDefaultCppPropertiesFile(
  workspaceFolder: vscode.WorkspaceFolder,
  compilerPath: string,
  compileCommandsPath: string,
  options: DefaultProjectSettingsOptions,
): Promise<void> {
  await updateCppPropertiesFile(workspaceFolder, {
    compilerPath,
    compileCommandsPath,
    pathMode: options.pathMode ?? 'relative',
    createConfiguration: true,
  });
}

export async function updateCppToolsConfiguration(
  workspaceFolder: vscode.WorkspaceFolder,
  update: CCppConfigurationUpdate,
): Promise<boolean> {
  const { config, settingsJsonPath, serialized, directWriteSupported } = await ensureSettingsFile(workspaceFolder);
  let legacyUpdated = false;
  let pendingCompilerPath = update.compilerPath;
  let pendingCompileCommandsPath = update.compileCommandsPath;

  if (directWriteSupported) {
    // Legacy C/C++ settings.json keys are kept for existing projects; consider removing this old method in the future.
    if (pendingCompilerPath && hasOwnSetting(config, LEGACY_CPP_COMPILER_PATH_KEY)) {
      config[LEGACY_CPP_COMPILER_PATH_KEY] = formatUpdatedPath(
        ensureWindowsExecutableExtension(pendingCompilerPath),
        workspaceFolder,
        update.pathMode,
        config[LEGACY_CPP_COMPILER_PATH_KEY],
      );
      pendingCompilerPath = undefined;
      legacyUpdated = true;
    }

    if (pendingCompileCommandsPath && hasOwnSetting(config, LEGACY_CPP_COMPILE_COMMANDS_KEY)) {
      config[LEGACY_CPP_COMPILE_COMMANDS_KEY] = formatUpdatedPath(
        pendingCompileCommandsPath,
        workspaceFolder,
        update.pathMode,
        config[LEGACY_CPP_COMPILE_COMMANDS_KEY],
      );
      pendingCompileCommandsPath = undefined;
      legacyUpdated = true;
    }

    if (legacyUpdated) {
      await writeSettingsJson(settingsJsonPath, config, serialized);
    }
  }

  if (!pendingCompilerPath && !pendingCompileCommandsPath) {
    return legacyUpdated;
  }

  const cppPropertiesUpdated = await updateCppPropertiesFile(workspaceFolder, {
    compilerPath: pendingCompilerPath,
    compileCommandsPath: pendingCompileCommandsPath,
    pathMode: update.pathMode,
  });
  return legacyUpdated || cppPropertiesUpdated;
}

export async function removeCppToolsConfiguration(workspaceFolder: vscode.WorkspaceFolder): Promise<boolean> {
  const parsedFile = await readCppPropertiesFile(workspaceFolder, false);
  if (!parsedFile || !Array.isArray(parsedFile.config.configurations)) {
    return false;
  }

  const nextConfigurations = parsedFile.config.configurations.filter(configuration =>
    !(configuration && typeof configuration === 'object' && configuration.name === CPP_CONFIGURATION_NAME)
  );
  if (nextConfigurations.length === parsedFile.config.configurations.length) {
    return false;
  }

  if (nextConfigurations.length === 0) {
    // The generated C/C++ properties file has no remaining configurations, so
    // remove the file rather than leaving an empty shell behind.
    await fsPromise.unlink(parsedFile.cppPropertiesPath);
    await cleanupEmptyWorkspaceSettings(workspaceFolder);
    return true;
  }

  parsedFile.config.configurations = nextConfigurations;
  await fsPromise.writeFile(parsedFile.cppPropertiesPath, JSON.stringify(parsedFile.config, null, 2), 'utf8');
  await cleanupEmptyWorkspaceSettings(workspaceFolder);
  return true;
}

async function tryWriteDefaultProjectSettingsFile(
  workspaceFolder: vscode.WorkspaceFolder,
  westWorkspace: WestWorkspace,
  zephyrBoard: ZephyrBoard,
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
  options: DefaultProjectSettingsOptions
): Promise<boolean> {
  const { config, settingsJsonPath, serialized, directWriteSupported } = await ensureSettingsFile(workspaceFolder);
  if (!directWriteSupported) {
    return false;
  }

  const { values, deleteKeys } = buildDefaultApplicationSettings(
    workspaceFolder,
    westWorkspace,
    zephyrBoard,
    toolchainInstallation,
    options,
    true,
  );

  for (const [key, value] of Object.entries(values)) {
    const fullKey = `${ZEPHYR_WORKBENCH_SETTING_SECTION_KEY}.${key}`;
    config[fullKey] = key === 'build.configurations'
      ? upsertPrimaryBuildConfig(config[fullKey], zephyrBoard.identifier ?? '')
      : value;
  }

  for (const key of deleteKeys) {
    delete config[`${ZEPHYR_WORKBENCH_SETTING_SECTION_KEY}.${key}`];
  }

  config['cmake.configureOnOpen'] = false;
  config['cmake.enableAutomaticKitScan'] = false;

  await writeSettingsJson(settingsJsonPath, config, serialized);
  return true;
}

async function applyDefaultProjectSettingsViaConfigurationApi(
  workspaceFolder: vscode.WorkspaceFolder,
  westWorkspace: WestWorkspace,
  zephyrBoard: ZephyrBoard,
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
  options: DefaultProjectSettingsOptions
): Promise<void> {
  const config = vscode.workspace.getConfiguration(ZEPHYR_WORKBENCH_SETTING_SECTION_KEY, workspaceFolder);
  const { values, deleteKeys } = buildDefaultApplicationSettings(
    workspaceFolder,
    westWorkspace,
    zephyrBoard,
    toolchainInstallation,
    options,
    true,
  );

  for (const [key, value] of Object.entries(values)) {
    const nextValue = key === 'build.configurations'
      ? upsertPrimaryBuildConfig(config.get<any[]>('build.configurations') ?? [], zephyrBoard.identifier ?? '')
      : value;
    await config.update(key, nextValue, vscode.ConfigurationTarget.WorkspaceFolder);
  }

  for (const key of deleteKeys) {
    await config.update(key, undefined, vscode.ConfigurationTarget.WorkspaceFolder);
  }

  try {
    await vscode.workspace.getConfiguration('cmake', workspaceFolder).update('configureOnOpen', false, vscode.ConfigurationTarget.WorkspaceFolder);
    await vscode.workspace.getConfiguration('cmake', workspaceFolder).update('enableAutomaticKitScan', false, vscode.ConfigurationTarget.WorkspaceFolder);
  } catch (e) {
    warnAboutSettings('Cannot setup cmake setting on project');
  }

}

export class ZephyrTaskProvider implements vscode.TaskProvider {
  static ZephyrType: string = ZEPHYR_TASK_TYPE;

  public async provideTasks(_token: vscode.CancellationToken): Promise<vscode.Task[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const applications = await ZephyrApplication.getApplications(folders);

    const tasks: vscode.Task[] = [];
    for (const application of applications) {
      const task = buildDirectTask(application.appWorkspaceFolder, 'West Build', undefined, {}, application);
      if (task) {
        tasks.push(task);
      }
    }
    return tasks;
  }

  public resolveTask(_task: vscode.Task, _token: vscode.CancellationToken): vscode.Task | undefined {
    return ZephyrTaskProvider.resolve(_task);
  }

  static resolve(_task: vscode.Task): vscode.Task {
    const folder = _task.scope as vscode.WorkspaceFolder;
    const appRootPath = taskAppRootPath(_task.definition, folder);
    let project: ZephyrApplication;
    if (appRootPath) {
      const entry = findContainingWorkspaceApplicationEntry(folder, appRootPath);
      const resolvedPath = entry ? resolveWorkspaceApplicationPath(entry, folder) : undefined;
      if (entry && resolvedPath) {
        project = new ZephyrApplication(folder, resolvedPath, { workspaceApplicationSettings: entry });
      } else if (WestWorkspace.isWestWorkspaceFolder(folder)) {
        throw new Error('The selected West workspace application is not linked in this workspace.');
      } else {
        project = new ZephyrApplication(folder, appRootPath);
      }
    } else {
      const entry = getEffectiveWorkspaceApplicationEntry(folder);
      const resolvedPath = entry ? resolveWorkspaceApplicationPath(entry, folder) : undefined;
      if (entry && resolvedPath) {
        project = new ZephyrApplication(folder, resolvedPath, { workspaceApplicationSettings: entry });
      } else if (WestWorkspace.isWestWorkspaceFolder(folder)) {
        throw new Error('Select a West workspace application before running this task.');
      } else {
        project = new ZephyrApplication(folder, folder.uri.fsPath);
      }
    }
    const activeZephyrSdkInstallation = tryGetZephyrSdkInstallation(project.zephyrSdkPath);
    const westWorkspace = getWestWorkspace(project.westWorkspaceRootPath);
    const shellExe = getShellExe();
    const shellKind = getShell();
    // Cygwin's bash needs --login -i to source the user profile and CHERE_INVOKING=1 to honor cwd;
    // MSYS2 / Git Bash classify as 'bash' but don't have these quirks.
    const cygwin = isCygwin(shellExe);
    const shellArgs: string[] = cygwin
      ? ['--login', '-i', ...getShellArgs(shellKind)]
      : getShellArgs(shellKind);

    let config = undefined;

    if (_task.definition.config) {
      config = project.getBuildConfiguration(_task.definition.config);
    }

    let cmd = _task.definition.command;
    // FIXME: Changes on multibuild build process
    // let args = _task.definition.args.map((arg: string) => {
    //   if (arg.startsWith('--build-dir')) {
    //     // Do not add user any --build-dir option, use value from BUILD_DIR variable
    //     return '';
    //   } else if (arg.startsWith('--board ')) {
    //     // To avoid error with legacy tasks, if --board argument is set, remove it, west will
    //     // use BOARD environment variable instead
    //     return '';
    //   }
    //   return arg;
    // }).join(' ');
    // args = `${args} --build-dir ${buildDirVar}`;
    let args = _task.definition.args.join(' ');

    // If a default runner is set on the build configuration, inject it to avoid prompting
    // We look for the input token rather than the task label to support temporary tasks like "West Flash [cfg]".
    if (config && config.defaultRunner && config.defaultRunner.length > 0 && args.includes("${input:west.runner}")) {
      args = args.replace("${input:west.runner}", `--runner ${config.defaultRunner}`);
      // Append optional runner arguments, expanding ${workspaceFolder}-style
      // variables and normalizing Windows paths for the target shell.
      if (config.customArgs && config.customArgs.length > 0) {
        args = `${args} ${expandAndNormalizeWestArgs(config.customArgs, {
          shellKind,
          resolveVariable: makeConfiguredVariableResolver(folder ?? project.appWorkspaceFolder),
        })}`;
      }
    }

    const isWestBuildTask = cmd === 'west' && Array.isArray(_task.definition.args) && _task.definition.args[0] === 'build';
    // Direct tasks such as `west flash` run this command shape as-is. `west build`
    // tasks are expanded below so configure state, source dir, and CMake args stay in sync.
    let fullCommand = `${cmd} ${args}`;

    const envScript = getConfiguredWorkbenchPath(
      ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY,
      folder ?? project.appWorkspaceFolder,
    );
    const venvPath = project.venvPath ?? getConfiguredVenvPath(folder ?? project.appWorkspaceFolder);

    if (!envScript) {
      throw new Error('Missing Zephyr environment script.\nGo to File > Preferences > Settings > Extensions > Zephyr Workbench > Path To Env Script',
        { cause: `${ZEPHYR_WORKBENCH_SETTING_SECTION_KEY}.${ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY}` });
    }
    if (!cmd || cmd.length === 0) {
      throw new Error('Missing command to execute');
    }

    const envScriptForShell = normalizePathForShell(shellKind, envScript);
    const envSourceCmd = getShellSourceCommand(shellKind, envScriptForShell);

    let options: vscode.ShellExecutionOptions = {
      executable: shellExe,
      shellArgs: shellArgs,
      env: {
        ...(cygwin ? { CHERE_INVOKING: '1' } : {}),
        // Use resolved paths here. Workspace applications store their settings
        // under westWorkspace.applications, so `${config:zephyr-workbench.westWorkspace}`
        // is not always a string VS Code can substitute.
        ...(activeZephyrSdkInstallation?.buildEnv ?? {}),
        ...westWorkspace.buildEnv
      },
    };

    const cfg = vscode.workspace.getConfiguration(
      ZEPHYR_WORKBENCH_SETTING_SECTION_KEY, folder);
    const toolchainVariant = project.toolchainVariant
      ?? normalizeStoredToolchainVariant(cfg, cfg.get<string>("toolchain") ?? "zephyr");
    const toolchainEnv = project.getToolchainEnv();

    if (
      (toolchainVariant === 'iar' || toolchainVariant === 'gnuarmemb')
      && Object.keys(toolchainEnv).length === 0
    ) {
      const missingPathKey = toolchainVariant === 'iar'
        ? ZEPHYR_PROJECT_IAR_SETTING_KEY
        : ZEPHYR_PROJECT_ARM_GNU_TOOLCHAIN_SETTING_KEY;
      const missingPath = getConfiguredWorkbenchPath(missingPathKey, folder ?? project.appWorkspaceFolder) ?? '';
      const label = toolchainVariant === 'iar' ? 'IAR' : 'Arm GNU';
      // Collected rather than shown for a caller with nobody to read it, such as an agent tool.
      warnAboutSettings(
        `${label} toolchain "${missingPath}" not found; tasks will run with the default Zephyr SDK.`,
      );
    }

    options.env = prependRustBinPath(
      { ...options.env, ...toolchainEnv },
      project.selectedRustToolchainInstallation?.binPath,
    );

    if (isWestBuildTask && config && westWorkspace) {
      // Build targets such as menuconfig use the west build planner, which expands
      // the terminal command and may replace the base task environment.
      const parsedTaskOptions = parseWestBuildTaskOptions(_task.definition.args);
      const rawWestArgsOverride = typeof _task.definition.__rawWestArgs === 'string'
        ? _task.definition.__rawWestArgs
        : undefined;
      const execution = prepareWestBuildExecution(
        project,
        westWorkspace,
        config,
        {
          pristine: parsedTaskOptions.pristine,
          target: parsedTaskOptions.target,
          additionalCmakeArgs: parsedTaskOptions.additionalCmakeArgs,
          cmakeOnly: parsedTaskOptions.cmakeOnly,
          rawWestArgsOverride,
        },
      );

      fullCommand = execution.command;
      options.env = execution.env;
      if (execution.cmakeSettingsFile) {
        writeCmakeSettingsFile(execution.cmakeSettingsFile);
      }
      if (execution.needsConfigure) {
        (_task.definition as Record<string, unknown>).__westBuildStatePath = execution.buildDirPath;
        (_task.definition as Record<string, unknown>).__westBuildState = JSON.stringify(execution.buildState);
      }
    } else if (config) {
      options.env = { ...options.env, ...config.getBuildEnvWithVar(project) };
    }

    if (venvPath) {
      options.env = {
        PYTHON_VENV_PATH: venvPath,
        ...options.env
      };
    }

    if (_task.definition.options) {
      if (_task.definition.options.cwd) {
        options.cwd = _task.definition.options.cwd;
      }

      if (_task.definition.options.env) {
        options.env = { ...options.env, ..._task.definition.options.env };
      }
    }

    const commandLine = concatCommands(shellKind, envSourceCmd, fullCommand);
    // Command Prompt refuses a line over its limit before anything runs, so this
    // configure never happens: leave its state unsaved, or the next build (from
    // PowerShell, say, as the warning advises) would skip reconfiguring.
    if (isOverCommandPromptLimit(shellKind, commandLine)) {
      delete (_task.definition as Record<string, unknown>).__westBuildStatePath;
      delete (_task.definition as Record<string, unknown>).__westBuildState;
    }
    const shellExecution = new vscode.ShellExecution(commandLine, options);
    const resolvedTask = new vscode.Task(
      _task.definition,
      _task.scope as vscode.WorkspaceFolder,
      _task.name,
      'Zephyr Workbench',
      shellExecution,
      _task.problemMatchers
    );

    if (_task.group) {
      resolvedTask.group = _task.group;
    }
    if (_task.detail) {
      resolvedTask.detail = _task.detail;
    }

    return resolvedTask;
  }
}

export async function checkAndCreateTasksJson(workspaceFolder: vscode.WorkspaceFolder): Promise<void> {
  const prjConfPath = path.join(workspaceFolder.uri.fsPath, 'prj.conf');
  if (fs.existsSync(prjConfPath)) {
    await createTasksJson(workspaceFolder);
  }
}

export async function createTasksJson(workspaceFolder: vscode.WorkspaceFolder, options?: CreateTasksJsonOptions): Promise<void> {
  const project = new ZephyrApplication(workspaceFolder, workspaceFolder.uri.fsPath);
  const westWorkspace = options?.westWorkspace ?? getWestWorkspace(project.westWorkspaceRootPath);

  if (!westWorkspace) {
    return;
  }

  const { config, tasksJsonPath, serialized } = await ensureTasksFile(workspaceFolder);

  let changed = false;

  if (!config.version) {
    config.version = "2.0.0";
    changed = true;
  }

  if (changed) {
    await writeTasksJson(tasksJsonPath, config, serialized);
  }
}

// Tasks that run directly without being persisted to tasks.json.
const DIRECT_TASKS = new Set<string>([
  'West Build',
  'West Rebuild',
  'West Flash',
  'DT Doctor',
  'West ROM Report',
  'West RAM Report',
  'West RAM Plot',
  'West ROM Plot',
  'Menuconfig',
  'Gui config',
  'Harden Config',
]);

const SYSBUILD_UNSUPPORTED_TASKS = new Set<string>([
  'West ROM Report',
  'West RAM Report',
  'West RAM Plot',
  'West ROM Plot',
]);

export function isDirectTask(taskName: string): boolean {
  return DIRECT_TASKS.has(taskName);
}

export interface FlashRunnerSelection {
  runner: string;
  customArgs?: string;
}

export interface BuildDirectTaskOptions {
  flashRunner?: string;
  flashRunnerArgs?: string;
  rawWestArgsOverride?: string;
  /** Extra command-line arguments appended verbatim (e.g. `--include-sdk` for `west spdx`). */
  extraArgs?: string[];
}

function getFlashRunnerPickItems(
  project: ZephyrApplication,
  config: ZephyrBuildConfig,
): vscode.QuickPickItem[] {
  const runnersYaml = readRunnersYamlForProject(project, config);
  const compatibleRunners = runnersYaml?.runners ?? [];
  const names = compatibleRunners.length > 0
    ? compatibleRunners
    : getStaticFlashRunnerNames();
  const defaultRunner = runnersYaml?.defaultFlashRunner;
  const ordered = defaultRunner && names.includes(defaultRunner)
    ? [defaultRunner, ...names.filter(name => name !== defaultRunner)]
    : names;

  return ordered.map(name => ({
    label: name,
    description: compatibleRunners.length > 0 ? 'compatible' : undefined,
    picked: name === defaultRunner,
  }));
}

export async function resolveFlashRunnerSelection(
  project: ZephyrApplication,
  config: ZephyrBuildConfig,
): Promise<FlashRunnerSelection | undefined> {
  if (config.defaultRunner && config.defaultRunner.length > 0) {
    return {
      runner: config.defaultRunner,
      customArgs: config.customArgs,
    };
  }

  const items = getFlashRunnerPickItems(project, config);
  if (items.length === 0) {
    vscode.window.showErrorMessage('No flash runners are available.');
    return undefined;
  }

  const selection = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select flash runner',
  });
  if (!selection) {
    return undefined;
  }

  return { runner: selection.label };
}

/**
 * The arguments of a direct task after its command, for a build configuration
 * of `boardIdentifier`: the template's own, then --runner, `extraArgs`,
 * --board unless the subcommand has none, --build-dir and the flash runner
 * arguments. Exported for tests.
 */
export function directTaskArgs(
  taskDef: ZephyrTaskDefinition,
  taskName: string,
  boardIdentifier: string | undefined,
  options: BuildDirectTaskOptions,
  shell: { buildDirVar: string; expand: ExpandWestArgsOptions },
): string[] {
  const args: string[] = [];
  for (const arg of taskDef.args) {
    if (!arg.startsWith('--build-dir') && !arg.startsWith('--board')) {
      args.push(arg);
    }
  }
  if (taskName === 'West Flash' && options.flashRunner) {
    args.push(`--runner ${options.flashRunner}`);
  }
  if (options.extraArgs?.length) {
    args.push(...options.extraArgs.map(arg => expandAndNormalizeWestArgs(arg, shell.expand)));
  }
  const subcommand = taskDef.command === 'west' ? taskDef.args[0]?.split(' ')[0] : undefined;
  const skipBoard = subcommand !== undefined && WEST_SUBCOMMANDS_WITHOUT_BOARD.has(subcommand);
  if (!skipBoard && boardIdentifier && boardIdentifier.length > 0) {
    args.push(`--board ${boardIdentifier}`);
  }
  // Keep the build directory as a shell env var for direct tasks like flash;
  // resolve() injects BUILD_DIR from the selected build configuration.
  // Quoted: the shell-time value may contain spaces, and an unquoted
  // expansion would word-split (bash ${BUILD_DIR}, cmd %BUILD_DIR%).
  args.push(`--build-dir "${shell.buildDirVar}"`);
  if (taskName === 'West Flash' && options.flashRunnerArgs?.trim()) {
    // Runner args may carry ${workspaceFolder} or Windows paths; expand and
    // normalize them for the target shell instead of appending verbatim.
    args.push(expandAndNormalizeWestArgs(options.flashRunnerArgs, shell.expand));
  }
  return args;
}

/** The task template of a direct or workbench task, by its label. Exported for tests. */
export function taskTemplate(taskName: string): ZephyrTaskDefinition | undefined {
  return tasksMap.get(taskName);
}

/**
 * Default entry point for invoking a Zephyr-Workbench operation programmatically
 * (toolbar buttons, context menus, command palette handlers, etc).
 *
 * Picks the named template from `tasksMap` (e.g. `'West Build'`, `'West Flash'`,
 * `'Menuconfig'`, `'SPDX init'`), splices in the active/given build config's board
 * and build dir, and runs it through `ZephyrTaskProvider.resolve` — so env sourcing,
 * shell selection (zsh/bash/PowerShell/Cygwin/...), toolchain env, and west-build-state
 * tracking happen in exactly one place.
 *
 * Pair the returned task with `executeTask(...)` to run it and await completion.
 * Returns `undefined` if `taskName` is not in `tasksMap`, or if the task is incompatible
 * with the given config (e.g. RAM/ROM Report when sysbuild is enabled).
 *
 * Use this for anything that operates on a project + build config. For workspace-level
 * commands (`west init/update/boards/packages`) or pre-project setup (installs, SDK
 * setup), use the helpers in `execUtils.ts` instead.
 */
export function buildDirectTask(
  workspaceFolder: vscode.WorkspaceFolder,
  taskName: string,
  configName?: string,
  options: BuildDirectTaskOptions = {},
  projectOverride?: ZephyrApplication,
): vscode.Task | undefined {
  const taskDef = tasksMap.get(taskName);
  if (!taskDef) {
    return undefined;
  }

  const project = projectOverride
    ?? (WestWorkspace.isWestWorkspaceFolder(workspaceFolder)
      ? ZephyrApplication.getEffectiveWorkspaceApplication(workspaceFolder)
      : new ZephyrApplication(workspaceFolder, workspaceFolder.uri.fsPath));
  if (!project) {
    vscode.window.showInformationMessage('Select a West workspace application before running this task.');
    return undefined;
  }
  const targetConfig = configName
    ? project.buildConfigs.find(cfg => cfg.name === configName)
    : (project.buildConfigs.find(cfg => cfg.active) ?? project.buildConfigs[0]);

  if (SYSBUILD_UNSUPPORTED_TASKS.has(taskName)) {
    const sysbuildEnabled = targetConfig && String(targetConfig.sysbuild).toLowerCase() === 'true';
    if (sysbuildEnabled) {
      vscode.window.showWarningMessage(`Task "${taskName}" is not supported with sysbuild enabled.`);
      return undefined;
    }
  }

  let taskLabel = taskName;
  let definition: ZephyrTaskDefinition = { ...taskDef, args: [...taskDef.args] };

  if (targetConfig) {
    const shellKind = getShell();
    const buildDirVar = getEnvVarFormat(shellKind, 'BUILD_DIR');
    const expandOptions = {
      shellKind,
      resolveVariable: makeConfiguredVariableResolver(workspaceFolder),
    };
    const args = directTaskArgs(taskDef, taskName, targetConfig.boardIdentifier, options, { buildDirVar, expand: expandOptions });

    definition = { ...taskDef, config: targetConfig.name, args };
    if (typeof options.rawWestArgsOverride === 'string') {
      (definition as Record<string, unknown>).__rawWestArgs = options.rawWestArgsOverride;
    }
    (definition as Record<string, unknown>).__appRootPath = project.appRootPath;
    // Declared in the task schema, so VS Code includes it in the task's
    // identity: without it, two applications of one west workspace built with
    // the same board and configuration name look like the same task, and the
    // second never starts.
    (definition as Record<string, unknown>).appRoot = project.appRootPath;
    taskLabel = `${taskName} [${targetConfig.name}]`;
  }

  // The problem matchers of the definition ($gcc for builds) put the compiler errors in the Problems view.
  const task = new vscode.Task(
    definition,
    workspaceFolder,
    taskLabel,
    ZephyrTaskProvider.ZephyrType,
    undefined,
    definition.problemMatcher,
  );

  const groupKind = typeof definition.group === 'object' ? definition.group?.kind : definition.group;
  if (groupKind === 'build') {
    task.group = vscode.TaskGroup.Build;
  }
  if (targetConfig) {
    task.detail = `Build config: ${targetConfig.name}`;
  }

  return ZephyrTaskProvider.resolve(task);
}

export async function checkOrCreateTask(workspaceFolder: vscode.WorkspaceFolder, taskName: string): Promise<boolean> {
  if (isDirectTask(taskName)) {
    return false;
  }

  const { config, tasksJsonPath, serialized } = await ensureTasksFile(workspaceFolder);
  const taskExists = config.tasks.some(task => task.label === taskName && task.type === ZephyrTaskProvider.ZephyrType);

  if (taskExists) {
    return true;
  }

  const task = tasksMap.get(taskName);
  if (!task) {
    return false;
  }

  if (!config.version) {
    config.version = "2.0.0";
  }

  config.tasks.push({ ...task, args: [...task.args] });
  const wrote = await writeTasksJson(tasksJsonPath, config, serialized);
  if (wrote) {
    // Sleep to let VS Code time to reload the tasks.json
    await msleep(500);
  }
  return true;
}

export interface SaveCustomTaskOptions {
  overwrite?: boolean;
}

export interface SaveCustomTaskResult {
  status: 'added' | 'updated' | 'conflict';
  tasksJsonPath: string;
}

export async function saveCustomTaskDefinition(
  workspaceFolder: vscode.WorkspaceFolder,
  taskDefinition: ZephyrTaskDefinition,
  options: SaveCustomTaskOptions = {},
): Promise<SaveCustomTaskResult> {
  const { config, tasksJsonPath, serialized } = await ensureTasksFile(workspaceFolder);
  const normalizedLabel = taskDefinition.label.trim();

  const nextTask: ZephyrTaskDefinition = {
    ...taskDefinition,
    label: normalizedLabel,
    type: ZEPHYR_TASK_TYPE,
    command: taskDefinition.command.trim(),
    args: Array.isArray(taskDefinition.args)
      ? taskDefinition.args.map(arg => typeof arg === 'string' ? arg : String(arg))
      : [],
  };

  if (!config.version) {
    config.version = "2.0.0";
  }

  const existingIndex = config.tasks.findIndex(task => task && task.label === normalizedLabel);
  if (existingIndex !== -1 && !options.overwrite) {
    return { status: 'conflict', tasksJsonPath };
  }

  if (existingIndex !== -1) {
    config.tasks[existingIndex] = nextTask;
  } else {
    config.tasks.push(nextTask);
  }

  await writeTasksJson(tasksJsonPath, config, serialized);

  return {
    status: existingIndex !== -1 ? 'updated' : 'added',
    tasksJsonPath,
  };
}

/**
 * Update task to adapt to the new active configuration
 * @param workspaceFolder 
 * @param activeConfigName 
 * @param activeIndex 
 * @param appliesTo Limits the change to the workbench tasks it accepts; every
 *   workbench task of the folder changes without it.
 * @returns 
 */
export async function updateTasks(
  workspaceFolder: vscode.WorkspaceFolder,
  activeConfigName: string,
  activeIndex: number,
  appliesTo?: (task: ZephyrTaskDefinition) => boolean,
) {
  const { config, tasksJsonPath, serialized } = await ensureTasksFile(workspaceFolder);
  const regex = /\${config:zephyr-workbench\.build\.configurations\.(\d+)\./;

  let changed = false;
  const updatedTasks = config.tasks.map(task => {
    if (!isWorkbenchTask(task) || (appliesTo && !appliesTo(task))) {
      return task;
    }

    const updatedTask: any = { ...task };

    if (updatedTask.config !== activeConfigName) {
      updatedTask.config = activeConfigName;
      changed = true;
    }

    if (Array.isArray(updatedTask.args)) {
      updatedTask.args = updatedTask.args.map((arg: string) => {
        const newArg = typeof arg === 'string'
          ? arg.replace(regex, (match, p1) => match.replace(p1, activeIndex.toString()))
          : arg;
        if (newArg !== arg) {
          changed = true;
        }
        return newArg;
      });
    }

    return updatedTask;
  });

  if (changed) {
    config.tasks = updatedTasks;
    const wrote = await writeTasksJson(tasksJsonPath, config, serialized);
    if (wrote) {
      // Sleep to let VS Code time to reload the tasks.json
      await msleep(500);
    }
  }

  return changed;
}

export async function setDefaultWorkspaceApplicationSettings(
  workspaceFolder: vscode.WorkspaceFolder,
  applicationRootPath: string,
  westWorkspace: WestWorkspace,
  zephyrBoard: ZephyrBoard,
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
  options: DefaultProjectSettingsOptions = {},
): Promise<void> {
  const { values, deleteKeys } = buildDefaultApplicationSettings(
    workspaceFolder,
    westWorkspace,
    zephyrBoard,
    toolchainInstallation,
    options,
    false,
  );

  // Workspace applications are declared in the west workspace settings instead
  // of a per-app `.vscode` folder. Keeping the value shape aligned with
  // freestanding settings lets the runtime model parse both modes through the
  // same ZephyrApplication/ZephyrBuildConfig code path.
  await updateWorkspaceApplicationEntry(workspaceFolder, applicationRootPath, previousEntry => {
    const nextEntry = { ...(previousEntry ?? {}) };
    for (const [key, value] of Object.entries(values)) {
      nextEntry[key] = value;
    }
    for (const key of deleteKeys) {
      delete nextEntry[key];
    }
    return nextEntry;
  });

  const entries = readWorkspaceApplicationEntries(workspaceFolder);
  await setSelectedWorkspaceApplicationPath(
    workspaceFolder,
    entries.length > 1 ? applicationRootPath : undefined,
  );

  const workspaceAppCompilerPath = getDefaultCompilerPath(toolchainInstallation, zephyrBoard, options.toolchainVariant);
  const workspaceAppCompileCommandsPath = path.join(applicationRootPath, 'build', 'primary', 'compile_commands.json');
  await writeDefaultCppPropertiesFile(
    workspaceFolder,
    workspaceAppCompilerPath,
    workspaceAppCompileCommandsPath,
    options,
  );
  await applyIntelliSenseProviderExtras(
    workspaceFolder,
    workspaceAppCompilerPath,
    workspaceAppCompileCommandsPath,
    getToolchainSdkRootPath(toolchainInstallation),
    options,
  );
}

/**
 * Set default workspace files for newly created or imported project
 * @param workspaceFolder 
 * @param westWorkspace 
 * @param zephyrBoard 
 * @param toolchainInstallation 
 */
export async function setDefaultProjectSettings(
  workspaceFolder: vscode.WorkspaceFolder,
  westWorkspace: WestWorkspace,
  zephyrBoard: ZephyrBoard,
  toolchainInstallation: ZephyrSdkInstallation | IarToolchainInstallation | ArmGnuToolchainInstallation | RustToolchainInstallation,
  options: DefaultProjectSettingsOptions = {}
): Promise<void> {
  const directWriteApplied = options.preferConfigurationApi
    ? false
    : await tryWriteDefaultProjectSettingsFile(workspaceFolder, westWorkspace, zephyrBoard, toolchainInstallation, options);
  if (!directWriteApplied) {
    await applyDefaultProjectSettingsViaConfigurationApi(workspaceFolder, westWorkspace, zephyrBoard, toolchainInstallation, options);
  }

  const freestandingCompilerPath = getDefaultCompilerPath(toolchainInstallation, zephyrBoard, options.toolchainVariant);
  const freestandingCompileCommandsPath = path.join(workspaceFolder.uri.fsPath, 'build', 'primary', 'compile_commands.json');
  await writeDefaultCppPropertiesFile(
    workspaceFolder,
    freestandingCompilerPath,
    freestandingCompileCommandsPath,
    options,
  );
  await applyIntelliSenseProviderExtras(
    workspaceFolder,
    freestandingCompilerPath,
    freestandingCompileCommandsPath,
    getToolchainSdkRootPath(toolchainInstallation),
    options,
  );
}
