// The "Automatic" toolchain of the Add Application wizard. The application is
// set to the global Zephyr SDK, and the SDK its Zephyr tree and board need is
// made available: the compatible global SDK is used as is or completed with
// the board's toolchain, otherwise the minimal SDK of the recommended version
// is installed globally with that toolchain only. When a build set to the global
// SDK could take another one, the application gets the path of this SDK instead.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { GlobalZephyrSdkInstallation, ZephyrSdkInstallation } from '../../models/ToolchainInstallations';
import type { WestWorkspace } from '../../models/WestWorkspace';
import type { ZephyrBoard } from '../../models/ZephyrBoard';
import { applyIntelliSenseCompilerPathToFolder } from '../intellisense/intellisenseSync';
import type { IntelliSenseProviderId } from '../intellisense/providerAvailability';
import { compareVersions } from '../versionUtils';
import { isCertainGlobalPick, refreshGlobalSdkDetection, resolveGlobalSdkForZephyr } from './globalSdkService';
import { checkSdkCompatibility, listMatrixSdkVersions, readRecommendedSdkVersion, SdkCompatVerdict } from './sdkCompatUtils';
import { GlobalSdkInstallPlan, planGlobalSdkInstall, runGlobalSdkInstall } from './toolchainInstall';
import { canRunWestSdk, WestSdkInstallError } from './westSdkRunner';

/** The wizard's value for the Automatic entry. Never stored in settings. */
export const AUTOMATIC_TOOLCHAIN_VALUE = 'automatic';

export function isAutomaticToolchainValue(value: unknown): boolean {
  return value === AUTOMATIC_TOOLCHAIN_VALUE;
}

// Planning (pure)

/**
 * The SDK GNU toolchains (package names) a board needs: none for posix, which
 * builds with the host compiler, and undefined when it cannot be told (no
 * arch, or an Xtensa SoC whose toolchain name is unknown).
 */
export function automaticGnuToolchains(arch: string | undefined, socToolchainName?: string): string[] | undefined {
  if (!arch) {
    return undefined;
  }
  if (arch === 'posix') {
    return [];
  }
  if (arch === 'xtensa' && !socToolchainName) {
    return undefined;
  }
  return [ZephyrSdkInstallation.getCompilerPrefix(arch, socToolchainName)];
}

export type AutomaticSdkPlan =
  | { kind: 'ready' }
  | { kind: 'add-toolchains'; toolchains: string[] }
  | { kind: 'install' };

/**
 * What Automatic does, given the GNU toolchains the board needs and the
 * toolchains of the compatible global SDK the build would pick, if any.
 */
export function planAutomaticSdk(neededToolchains: readonly string[], compatibleSdkToolchains?: readonly string[]): AutomaticSdkPlan {
  if (!compatibleSdkToolchains) {
    return { kind: 'install' };
  }
  const missing = neededToolchains.filter(toolchain => !compatibleSdkToolchains.includes(toolchain));
  return missing.length > 0 ? { kind: 'add-toolchains', toolchains: missing } : { kind: 'ready' };
}

/**
 * The SDK version to install: the one the Zephyr tree recommends (its
 * SDK_VERSION file), else the newest compatible one among `candidates` (the
 * compatibility matrix, for Zephyr trees older than 3.6).
 */
export function pickSdkVersionToInstall(
  recommended: string | undefined,
  candidates: readonly string[],
  statusOf: (version: string) => SdkCompatVerdict['status'],
): string | undefined {
  if (recommended) {
    return recommended.replace(/^v/, '');
  }
  return [...candidates]
    .sort((a, b) => compareVersions(b, a))
    .find(version => statusOf(version) === 'compatible');
}

// Xtensa SoC toolchain name

interface KconfigDefault {
  value: string;
  /** The symbols of an `if A || B` condition. */
  conditions: string[];
}

interface SocKconfig {
  /** `default "<value>" if <SYMBOL>` lines, per config name. */
  defaults: Map<string, KconfigDefault[]>;
  /** `select <SYMBOL>` lines, per config name. */
  selects: Map<string, string[]>;
}

const KCONFIG_BLOCK_END = /^\s*(config|menuconfig|choice|endchoice|menu|endmenu|if|endif|source|rsource|osource|orsource|comment)\b/;

/** Read the `default ... if` and `select` lines of each config block. */
export function parseSocKconfig(texts: readonly string[]): SocKconfig {
  const defaults = new Map<string, KconfigDefault[]>();
  const selects = new Map<string, string[]>();
  for (const text of texts) {
    let current: string | undefined;
    for (const line of text.split(/\r?\n/)) {
      const config = /^\s*(?:menu)?config\s+(\w+)\s*$/.exec(line);
      if (config) {
        current = config[1];
        continue;
      }
      if (KCONFIG_BLOCK_END.test(line)) {
        current = undefined;
        continue;
      }
      if (!current) {
        continue;
      }
      const conditional = /^\s*default\s+"([^"]+)"\s+if\s+(\w+(?:\s*\|\|\s*\w+)*)\s*$/.exec(line);
      if (conditional) {
        const list = defaults.get(current) ?? [];
        list.push({ value: conditional[1], conditions: conditional[2].split('||').map(symbol => symbol.trim()) });
        defaults.set(current, list);
        continue;
      }
      const select = /^\s*select\s+(\w+)/.exec(line);
      if (select) {
        const list = selects.get(current) ?? [];
        list.push(select[1]);
        selects.set(current, list);
      }
    }
  }
  return { defaults, selects };
}

function toKconfigName(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/**
 * The SOC_TOOLCHAIN_NAME default of a SoC, from the soc Kconfig files. The
 * SoC's own symbols are found by name (SOC_<SOC>, SOC_<SOC>_<CLUSTER>,
 * SOC_SERIES_<SOC>) and through the `config SOC` / `config SOC_SERIES`
 * defaults, then the series they select; the most specific match wins.
 */
export function resolveSocToolchainName(kconfig: SocKconfig, soc: string, cpuCluster?: string): string | undefined {
  if (!soc) {
    return undefined;
  }
  const socName = toKconfigName(soc);
  const symbols: string[] = [];
  const add = (symbol: string) => {
    if (!symbols.includes(symbol)) {
      symbols.push(symbol);
    }
  };
  if (cpuCluster) {
    add(`SOC_${socName}_${toKconfigName(cpuCluster)}`);
  }
  add(`SOC_${socName}`);
  for (const entry of kconfig.defaults.get('SOC') ?? []) {
    if (entry.value === soc) {
      entry.conditions.forEach(add);
    }
  }
  for (const symbol of [...symbols]) {
    for (const selected of kconfig.selects.get(symbol) ?? []) {
      add(selected);
    }
  }
  add(`SOC_SERIES_${socName}`);
  for (const entry of kconfig.defaults.get('SOC_SERIES') ?? []) {
    if (entry.value === soc) {
      entry.conditions.forEach(add);
    }
  }
  const toolchainDefaults = kconfig.defaults.get('SOC_TOOLCHAIN_NAME') ?? [];
  for (const symbol of symbols) {
    const match = toolchainDefaults.find(entry => entry.conditions.includes(symbol));
    if (match) {
      return match.value;
    }
  }
  return undefined;
}

function readSocKconfigTexts(socRoot: string): string[] {
  const texts: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.name.startsWith('Kconfig')) {
        try {
          texts.push(fs.readFileSync(entryPath, 'utf8'));
        } catch {
          // An unreadable file only narrows the search.
        }
      }
    }
  };
  walk(socRoot);
  return texts;
}

/** The SOC_TOOLCHAIN_NAME of the board's SoC in this Zephyr tree, or undefined. */
export function findSocToolchainName(zephyrBase: string, board: ZephyrBoard): string | undefined {
  const soc = board.soc || board.getSocName() || '';
  if (!soc) {
    return undefined;
  }
  const kconfig = parseSocKconfig(readSocKconfigTexts(path.join(zephyrBase, 'soc')));
  return resolveSocToolchainName(kconfig, soc, board.cpuCluster);
}

/** Whether the board has an ARCv3 processor, which the defconfig beside its twister file tells. */
function isArcV3(board: ZephyrBoard): boolean {
  if (board.arch !== 'arc' || !board.yamlFileUri) {
    return false;
  }
  try {
    return /^CONFIG_ISA_ARCV3=y\s*$/m.test(fs.readFileSync(board.yamlFileUri.fsPath.replace(/\.yaml$/i, '_defconfig'), 'utf8'));
  } catch {
    return false;
  }
}

/** The SDK GNU toolchains a board of this Zephyr tree needs. For Xtensa and ARC, the arch alone does not tell. */
export function findBoardGnuToolchains(zephyrBase: string, board: ZephyrBoard): string[] | undefined {
  if (board.arch === 'xtensa') {
    return automaticGnuToolchains(board.arch, findSocToolchainName(zephyrBase, board));
  }
  return automaticGnuToolchains(isArcV3(board) ? 'arc64' : board.arch);
}

// Choosing and installing (VS Code)

/** The download left once the application exists. */
export interface AutomaticSdkInstall {
  plan: GlobalSdkInstallPlan;
  /** GNU toolchains (package names) the board needs; empty for posix. */
  toolchains: string[];
}

export interface AutomaticSdkChoice {
  /** The toolchain the application is created with: the global SDK, or its path (see toApplicationSdk). */
  toolchain: ZephyrSdkInstallation;
  /** Undefined when the SDK is ready. */
  install?: AutomaticSdkInstall;
}

function showAddToolchainFallback(message: string): void {
  const addToolchain = 'Add Toolchain';
  void vscode.window.showWarningMessage(message, addToolchain).then(choice => {
    if (choice === addToolchain) {
      void vscode.commands.executeCommand('zephyr-workbench-sdk-explorer.open-wizard');
    }
  });
}

function showHostToolsFallback(): void {
  const installHostTools = 'Install Host Tools';
  void vscode.window.showErrorMessage(
    'The Automatic toolchain installs the Zephyr SDK with west, which comes with the host tools. Install the host tools, or pick another toolchain.',
    installHostTools,
  ).then(choice => {
    if (choice === installHostTools) {
      void vscode.commands.executeCommand('zephyr-workbench.install-host-tools.open-manager');
    }
  });
}

/**
 * An SDK as the application stores it: 'global', or its path when a build set to
 * 'global' could take another SDK. `pending` describes one still to be installed.
 */
function toApplicationSdk(
  sdkPath: string,
  version: string,
  zephyrBase: string,
  pending?: { version: string; gnuToolchainIds: string[] },
): ZephyrSdkInstallation {
  const uri = vscode.Uri.file(sdkPath);
  return isCertainGlobalPick(sdkPath, version, zephyrBase)
    ? new GlobalZephyrSdkInstallation(uri, pending)
    : new ZephyrSdkInstallation(uri, pending);
}

/**
 * Decide what the Automatic toolchain uses for this west workspace and board.
 * Returns undefined, after telling the user why, when it cannot decide: the
 * wizard stays open so another toolchain can be picked.
 */
export async function chooseAutomaticSdk(westWorkspace: WestWorkspace, board: ZephyrBoard): Promise<AutomaticSdkChoice | undefined> {
  const zephyrBase = westWorkspace.kernelUri.fsPath;
  const toolchains = findBoardGnuToolchains(zephyrBase, board);
  if (!toolchains) {
    showAddToolchainFallback(`The Automatic toolchain cannot tell which GNU toolchain the board ${board.identifier} needs. Pick a toolchain, or add one with Add Toolchain.`);
    return undefined;
  }

  await refreshGlobalSdkDetection();
  const candidate = resolveGlobalSdkForZephyr(zephyrBase);
  const compatibleSdk = candidate && checkSdkCompatibility(candidate.version, zephyrBase).status === 'compatible'
    ? candidate
    : undefined;
  const plan = planAutomaticSdk(toolchains, compatibleSdk?.getInstalledGnuToolchains().map(toolchain => toolchain.name));

  if (compatibleSdk && plan.kind === 'ready') {
    return { toolchain: toApplicationSdk(compatibleSdk.rootUri.fsPath, compatibleSdk.version, zephyrBase) };
  }
  if (compatibleSdk && plan.kind === 'add-toolchains') {
    const install = await planGlobalSdkInstall({
      version: compatibleSdk.version.trim(),
      installBase: path.dirname(compatibleSdk.rootUri.fsPath),
      sdkType: 'minimal',
      toolchains: plan.toolchains,
      llvm: false,
      hostTools: false,
    });
    return {
      toolchain: toApplicationSdk(compatibleSdk.rootUri.fsPath, compatibleSdk.version, zephyrBase),
      install: { plan: install, toolchains },
    };
  }

  const version = pickSdkVersionToInstall(
    readRecommendedSdkVersion(zephyrBase),
    listMatrixSdkVersions(),
    candidateVersion => checkSdkCompatibility(candidateVersion, zephyrBase).status,
  );
  if (!version) {
    showAddToolchainFallback(`The Automatic toolchain found no Zephyr SDK version known to work with the Zephyr of ${westWorkspace.name}. Pick a toolchain, or add one with Add Toolchain.`);
    return undefined;
  }
  if (!canRunWestSdk()) {
    showHostToolsFallback();
    return undefined;
  }
  const install = await planGlobalSdkInstall({
    version,
    installBase: os.homedir(),
    sdkType: 'minimal',
    toolchains,
    llvm: false,
    hostTools: false,
  });
  return {
    toolchain: toApplicationSdk(install.sdkPath, version, zephyrBase, { version, gnuToolchainIds: toolchains }),
    install: { plan: install, toolchains },
  };
}

function describeAutomaticInstall(install: AutomaticSdkInstall): string {
  const { plan } = install;
  const toolchains = plan.components.gnuToolchains ?? [];
  if (plan.existingPath) {
    return `Adding ${toolchains.join(', ')} to the Zephyr SDK ${plan.version}`;
  }
  return toolchains.length > 0
    ? `Installing the Zephyr SDK ${plan.version} (minimal, ${toolchains.join(', ')}) globally`
    : `Installing the Zephyr SDK ${plan.version} (minimal) globally`;
}

/** What an application kept after a cancelled or failed install still needs. */
function describeKeptApplication(appName: string, install: AutomaticSdkInstall): string {
  const toolchains = install.toolchains.length > 0 ? ` with ${install.toolchains.join(', ')}` : '';
  return `'${appName}' was kept: before it builds, it needs the Zephyr SDK ${install.plan.version}${toolchains} (Add Toolchain, Destination: Global).`;
}

/** The application an Automatic install completes. */
export interface AutomaticSdkApplication {
  appRoot: string;
  /** The folder whose .vscode holds its settings, open in VS Code or not. */
  settingsFolder: vscode.WorkspaceFolder;
  intellisenseProvider: IntelliSenseProviderId;
}

/** Point the application's IntelliSense at the compiler of the SDK that just landed. */
async function syncIntelliSenseWithSdk(app: AutomaticSdkApplication, sdkPath: string, install: AutomaticSdkInstall): Promise<void> {
  if (install.toolchains.length === 0) {
    return;
  }
  const sdk = new ZephyrSdkInstallation(vscode.Uri.file(sdkPath));
  await applyIntelliSenseCompilerPathToFolder(
    app.settingsFolder,
    app.intellisenseProvider,
    sdk.getCompilerPath(install.toolchains[0]),
  );
}

/**
 * Download what the application created with the Automatic toolchain still
 * needs, in a cancellable notification. The application is kept whatever
 * happens; `onSdkChanged` redraws the views that list SDKs. Run it before the
 * application's folder is added to VS Code: adding a folder to a single-folder
 * window restarts the extension host, which would stop the download.
 */
export async function installAutomaticSdk(
  context: vscode.ExtensionContext,
  install: AutomaticSdkInstall,
  app: AutomaticSdkApplication,
  onSdkChanged: () => void,
): Promise<void> {
  const appName = path.basename(app.appRoot);
  await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: describeAutomaticInstall(install),
    cancellable: true,
  }, async (progress, token) => {
    try {
      const sdkPath = await runGlobalSdkInstall(context, install.plan, progress, token);
      await refreshGlobalSdkDetection();
      onSdkChanged();
      try {
        await syncIntelliSenseWithSdk(app, sdkPath, install);
      } catch {
        // IntelliSense picks the compiler up at the first build anyway.
      }
      vscode.window.showInformationMessage(`The Zephyr SDK ${install.plan.version} at ${sdkPath} is ready for '${appName}'.`);
    } catch (e: unknown) {
      await refreshGlobalSdkDetection();
      onSdkChanged();
      if (e instanceof WestSdkInstallError && e.kind === 'cancelled') {
        vscode.window.showInformationMessage(`Zephyr SDK install cancelled. ${describeKeptApplication(appName, install)}`);
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      vscode.window.showErrorMessage(`The Automatic Zephyr SDK install failed: ${message} ${describeKeptApplication(appName, install)}`);
    }
  });
}
