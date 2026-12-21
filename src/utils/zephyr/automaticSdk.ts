// The "Automatic" toolchain of the Add Application wizard. The application is
// set to the global Zephyr SDK, and the SDK its Zephyr tree and board need is
// made available: the compatible global SDK is used as is or completed with
// the board's toolchain, otherwise the minimal SDK of the recommended version
// is installed globally with that toolchain only.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { GlobalZephyrSdkInstallation, PendingGlobalZephyrSdkInstallation, ZephyrSdkInstallation } from '../../models/ToolchainInstallations';
import type { WestWorkspace } from '../../models/WestWorkspace';
import type { ZephyrBoard } from '../../models/ZephyrBoard';
import { applyIntelliSenseCompilerPathToFolder } from '../intellisense/intellisenseSync';
import type { IntelliSenseProviderId } from '../intellisense/providerAvailability';
import { compareVersions } from '../versionUtils';
import { refreshGlobalSdkDetection, resolveGlobalSdkForZephyr } from './globalSdkService';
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

// Choosing and installing (VS Code)

/** The download left once the application exists. */
export interface AutomaticSdkInstall {
  plan: GlobalSdkInstallPlan;
  /** GNU toolchains (package names) the board needs; empty for posix. */
  toolchains: string[];
  arch: string;
  socToolchainName?: string;
}

export interface AutomaticSdkChoice {
  /** The toolchain the application is created with: always a global SDK. */
  toolchain: GlobalZephyrSdkInstallation;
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
 * Decide what the Automatic toolchain uses for this west workspace and board.
 * Returns undefined, after telling the user why, when it cannot decide: the
 * wizard stays open so another toolchain can be picked.
 */
export async function chooseAutomaticSdk(westWorkspace: WestWorkspace, board: ZephyrBoard): Promise<AutomaticSdkChoice | undefined> {
  const zephyrBase = westWorkspace.kernelUri.fsPath;
  const socToolchainName = board.arch === 'xtensa' ? findSocToolchainName(zephyrBase, board) : undefined;
  const toolchains = automaticGnuToolchains(board.arch, socToolchainName);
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
    return { toolchain: compatibleSdk };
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
    return { toolchain: compatibleSdk, install: { plan: install, toolchains, arch: board.arch, socToolchainName } };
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
    toolchain: new PendingGlobalZephyrSdkInstallation(vscode.Uri.file(install.sdkPath), version, toolchains),
    install: { plan: install, toolchains, arch: board.arch, socToolchainName },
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
    sdk.getCompilerPath(install.arch, install.socToolchainName),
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
        vscode.window.showInformationMessage(`Zephyr SDK install cancelled. '${appName}' was kept: it needs a Zephyr SDK before it builds (Add Toolchain, Destination: Global).`);
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      vscode.window.showErrorMessage(`The Automatic Zephyr SDK install failed: ${message} '${appName}' was kept: it needs a Zephyr SDK before it builds (see the Zephyr Workbench output for details).`);
    }
  });
}
