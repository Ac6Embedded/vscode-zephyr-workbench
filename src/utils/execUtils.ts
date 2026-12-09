import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { compareVersions, fileExists, resolveEnvScriptForShell } from './utils';
import { isPosixShellKind, quoteIfNeeded, quoteLiteralForShell } from './shellQuoting';
import {
  ZEPHYR_DOCS_BASE_URL,
  ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY,
  ZEPHYR_WORKBENCH_SETTING_SECTION_KEY,
  ZEPHYR_WORKBENCH_VENV_PATH_SETTING_KEY
} from '../constants';
import {
  ChildProcess, ExecException, ExecOptions, ExecOptionsWithStringEncoding, SpawnOptions,
  exec, execFile, spawn
} from 'child_process';
import { writeWestBuildState, WestBuildState } from './zephyr/westBuildState';
import { windowsPowerShellEnv, windowsPowerShellModulePath } from './powershellUtils';

let _channel: vscode.OutputChannel;
const pyOCDOutput = vscode.window.createOutputChannel('pyOCD');

/* helpers */

export function concatCommands(shell: string, ...cmds: string[]): string {
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      return cmds.join(' && ');
    case 'cmd.exe': {
      const line = cmds.join(' && ');
      checkCommandPromptLimits(line);
      return line;
    }
    case 'powershell.exe':
    case 'pwsh.exe':
      return cmds.join(' ; ');
    default:
      return cmds.join(' ; ');
  }
}

/* Command Prompt line limit */

// cmd.exe refuses a line longer than this, counted after %NAME% expansion, so
// also every `set "PATH=<dir>;%PATH%"` line the env script runs. The figure
// CMake uses on Windows (cmSystemTools::CalculateCommandLineLengthLimit).
export const CMD_LINE_LIMIT = 8191;

// Roughly what the generated env.bat prepends to PATH on a full Host Tools
// install (about 20 tool folders). A fixed estimate, like CMake's fixed
// reserve for the environment block.
export const ENV_SCRIPT_PATH_RESERVE = 1200;

const COMMAND_PROMPT_LIMIT_DOCS_URL = `${ZEPHYR_DOCS_BASE_URL}/known-issues#command-too-long-in-command-prompt`;
// One key for both warnings: the advice is the same.
const COMMAND_PROMPT_LIMIT_DISMISSED_KEY = 'zephyr-workbench.commandPromptLimitWarningDismissed';

type CommandPromptLimitKind = 'line' | 'path';

let commandPromptLimitState: vscode.Memento | undefined;
const commandPromptLimitLogged = new Set<CommandPromptLimitKind>();
const commandPromptLimitShown = new Set<CommandPromptLimitKind>();

/**
 * The length of `line` as cmd.exe measures it: %NAME% references expanded
 * from this process's environment, unknown ones kept as written.
 */
export function commandPromptLineLength(line: string, env: NodeJS.ProcessEnv = process.env): number {
  return line.replace(/%([^%\s]+)%/g, (ref, name: string) => env[name] ?? ref).length;
}

/** True when `line` runs in cmd.exe and is longer than cmd.exe accepts. */
export function isOverCommandPromptLimit(shell: string, line: string): boolean {
  return shell === 'cmd.exe' && commandPromptLineLength(line) > CMD_LINE_LIMIT;
}

/**
 * Lets the Command Prompt limit warning remember "Don't show again", and starts
 * a new session of it: each warning pops up at most once per session. Until
 * this is called, the warnings are only logged.
 */
export function setCommandPromptLimitState(state: vscode.Memento | undefined): void {
  commandPromptLimitState = state;
  commandPromptLimitLogged.clear();
  commandPromptLimitShown.clear();
}

/**
 * Warn, never block, when cmd.exe is likely to refuse what we run: the line is
 * over its limit, or PATH is so long that the env script's PATH lines will be.
 * Plain length comparisons, so they hold whatever language cmd speaks.
 */
function checkCommandPromptLimits(line: string): void {
  const lineLength = commandPromptLineLength(line);
  if (lineLength > CMD_LINE_LIMIT) {
    warnCommandPromptLimit('line', lineLength, line);
  }
  const pathLength = (process.env.PATH ?? '').length;
  if (pathLength + ENV_SCRIPT_PATH_RESERVE > CMD_LINE_LIMIT) {
    warnCommandPromptLimit('path', pathLength);
  }
}

function warnCommandPromptLimit(kind: CommandPromptLimitKind, length: number, line = ''): void {
  try {
    // Every long line is logged, as its start names the command; PATH is the
    // same every time, so it is logged once.
    if (kind === 'line' || !commandPromptLimitLogged.has(kind)) {
      commandPromptLimitLogged.add(kind);
      getOutputChannel().appendLine(kind === 'line'
        ? `[warning] A command is ${length} characters long, over the ${CMD_LINE_LIMIT} characters Command Prompt accepts: ${line.slice(0, 120)}...`
        : `[warning] PATH is ${length} characters long: Command Prompt cannot add the Zephyr tools to it within its ${CMD_LINE_LIMIT}-character limit.`);
    }

    if (!commandPromptLimitState || commandPromptLimitShown.has(kind)
      || commandPromptLimitState.get<boolean>(COMMAND_PROMPT_LIMIT_DISMISSED_KEY)) {
      return;
    }
    commandPromptLimitShown.add(kind);

    const message = kind === 'line'
      ? `Workbench for Zephyr: a command is ${length} characters long, more than the ${CMD_LINE_LIMIT} characters `
      + 'Command Prompt (cmd.exe) accepts, so it may fail. Set your VS Code default terminal profile to '
      + 'PowerShell or Git Bash to avoid this.'
      : `Workbench for Zephyr: your PATH is ${length} characters long. Command Prompt (cmd.exe) cannot add the `
      + `Zephyr tools to it without going past its ${CMD_LINE_LIMIT}-character limit, so some tools may not be `
      + 'found. Set your VS Code default terminal profile to PowerShell or Git Bash to avoid this.';
    const learnMore = 'Learn More';
    const openSettings = 'Open Settings';
    const dontShowAgain = "Don't show again";
    void Promise.resolve(vscode.window.showWarningMessage(message, learnMore, openSettings, dontShowAgain))
      .then(async choice => {
        if (choice === learnMore) {
          await vscode.env.openExternal(vscode.Uri.parse(COMMAND_PROMPT_LIMIT_DOCS_URL));
        } else if (choice === openSettings) {
          await vscode.commands.executeCommand('workbench.action.openSettings', 'terminal.integrated.defaultProfile');
        } else if (choice === dontShowAgain) {
          await commandPromptLimitState?.update(COMMAND_PROMPT_LIMIT_DISMISSED_KEY, true);
        }
      })
      .catch(() => undefined);
  } catch {
    // A warning must never break the command it is about.
  }
}

export function getEnvVarFormat(shell: string, env: string): string {
  switch (shell) {
    // POSIX-like shells
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      return `$\{${env}\}`;
    case 'cmd.exe':
      return `%${env}%`;
    case 'powershell.exe':
    case 'pwsh.exe':
      return `$env:${env}`;
    default:
      return `$${env}`;
  }
}

// Returns the kind of shell the user has configured (e.g. 'zsh', 'pwsh.exe').
// Used for shell-specific syntax branching; pair with getShellExe() when you need the actual path.
export function getShell(): string {
  return classifyShell(getShellExe());
}

function resolveRawShell(): { path: string; args?: string[] } {

  const prof = detectTerminalProfile();
  if (prof?.exe) {
    return { path: prof.exe, args: prof.args };
  }

  // `vscode.env.shell` reports the user's configured login shell — on modern macOS
  // that's /bin/zsh, on Linux whatever the user picked. Trust it before falling back.
  if (vscode.env.shell) {
    return { path: vscode.env.shell };
  }

  return {
    path: process.platform === 'win32'
      ? 'C:\\Windows\\System32\\cmd.exe'
      : process.platform === 'darwin'
        ? '/bin/zsh'
        : '/bin/bash'
  };
}

// The bash-flavored commands this extension generates (export, `.` sourcing, `2>&1`,
// `west "$@"`) and the generated env script (bash/zsh-only: BASH_SOURCE, [[ ]], venv
// activate) only run under bash or zsh. When the resolved POSIX shell is anything else
// (csh/tcsh, fish, dash, plain sh, ksh, ...) we substitute a Bourne shell so builds and
// terminals still work; warnUnsupportedShellOnce() (extension.ts) tells the user once.
// getSubstitutedShellName() exposes the pre-substitution check the UI uses.
export function getResolvedShell(): { path: string; args?: string[] } {
  const raw = resolveRawShell();
  if (isCshFamily(raw.path) || isUnsupportedPosixShell(raw.path)) {
    // Drop the original args: they were meant for the user's shell, not the fallback.
    return { path: getBourneFallbackShellPath() };
  }
  return raw;
}

// Substitution target: /bin/zsh on macOS (always present), /bin/bash elsewhere.
// Non-FHS Linux (NixOS, Guix, musl containers) has no /bin/bash — fall back to a
// PATH lookup there (spawn/exec/terminals all resolve bare names via PATH). win32
// keeps the historical literal so the csh-profile case stays byte-identical.
function getBourneFallbackShellPath(): string {
  if (process.platform === 'darwin') { return '/bin/zsh'; }
  if (process.platform === 'win32' || fileExists('/bin/bash')) { return '/bin/bash'; }
  return 'bash';
}

// True when the user's actual (pre-substitution) shell is csh/tcsh — i.e. getResolvedShell()
// is silently substituting a Bourne shell. The UI layer uses this to warn the user once.
export function isUnsupportedCshShell(): boolean {
  return isCshFamily(resolveRawShell().path);
}

// Basename of the user's actual shell when getResolvedShell() is silently substituting
// a Bourne shell for it, undefined otherwise. The UI layer uses this to warn once.
export function getSubstitutedShellName(): string | undefined {
  const raw = resolveRawShell().path;
  return (isCshFamily(raw) || isUnsupportedPosixShell(raw)) ? path.basename(raw) : undefined;
}

export function classifyShell(shellPath: string):
  'bash' | 'zsh' | 'fish' | 'dash' | 'cmd.exe' | 'powershell.exe' | 'pwsh.exe' {

  const exe = path.basename(shellPath).toLowerCase();

  if (exe.includes('pwsh')) { return 'pwsh.exe'; }
  if (exe.includes('zsh')) { return 'zsh'; }
  if (exe.includes('fish')) { return 'fish'; }
  if (exe.includes('dash')) { return 'dash'; }
  if (exe.includes('bash')) { return 'bash'; }
  if (exe.includes('powershell')) { return 'powershell.exe'; }
  if (exe.includes('cmd')) { return 'cmd.exe'; }
  /* default for unknown POSIX shells */
  return 'bash';
}

// Returns an UNQUOTED string: callers interpolating the result into a shell
// command line must wrap it with quoteIfNeeded() themselves. (The old
// quote-if-space behavior embedded literal quotes into process-env values and
// double-quoted call sites that added their own quotes.)
export function normalizePathForShell(shellType: string, p: string): string {
  let out = p;

  if (isPosixShellKind(shellType)) {

    out = out.replace(/\.(bat|ps1)$/i, '.sh')
      .replace(/%(\w+)%/g, '${$1}');

  } else if (shellType === 'powershell.exe' || shellType === 'pwsh.exe') {

    out = out.replace(/\.(bat|sh)$/i, '.ps1')
      .replace(/%(\w+)%/g, '$env:$1')
      .replace(/\$\{(\w+)\}/g, '$env:$1');
  }

  if (isPosixShellKind(shellType)) {
    out = out.replace(/\\/g, '/');
  }
  return out;
}

export type ConfigurationScope = vscode.WorkspaceFolder | vscode.Uri | URL | string;

const WORKSPACE_FOLDER_VARIABLE = '${workspaceFolder}';
const USER_HOME_VARIABLE = '${userHome}';
const PORTABLE_MODE_VARIABLE = '${env:VSCODE_PORTABLE}';
const MAX_CONFIG_VARIABLE_DEPTH = 10;

interface VariableResolutionState {
  depth: number;
  seenConfigKeys: Set<string>;
}

export function buildWorkbenchSettingKey(settingKey: string): string {
  return `${ZEPHYR_WORKBENCH_SETTING_SECTION_KEY}.${settingKey}`;
}

export function getConfigurationResource(
  scope?: ConfigurationScope,
): vscode.Uri | undefined {
  if (typeof scope === 'string') {
    return vscode.Uri.file(scope);
  }
  if (scope instanceof URL) {
    return vscode.Uri.parse(scope.toString());
  }
  if (scope instanceof vscode.Uri) {
    return scope;
  }
  return scope?.uri;
}

export function getWorkspaceFolderForScope(
  scope?: ConfigurationScope,
): vscode.WorkspaceFolder | undefined {
  if (typeof scope === 'string') {
    const resource = vscode.Uri.file(scope);
    return vscode.workspace.getWorkspaceFolder(resource)
      ?? vscode.workspace.workspaceFolders?.find(folder => path.normalize(folder.uri.fsPath) === path.normalize(scope));
  }

  if (scope instanceof URL) {
    const resource = vscode.Uri.parse(scope.toString());
    return vscode.workspace.getWorkspaceFolder(resource)
      ?? vscode.workspace.workspaceFolders?.find(folder => path.normalize(folder.uri.fsPath) === path.normalize(resource.fsPath));
  }

  if (scope instanceof vscode.Uri) {
    return vscode.workspace.getWorkspaceFolder(scope)
      ?? vscode.workspace.workspaceFolders?.find(folder => path.normalize(folder.uri.fsPath) === path.normalize(scope.fsPath));
  }

  if (scope) {
    return scope;
  }

  return vscode.workspace.workspaceFolders?.length === 1
    ? vscode.workspace.workspaceFolders[0]
    : undefined;
}

function getNamedWorkspaceFolder(name: string): vscode.WorkspaceFolder | undefined {
  return vscode.workspace.workspaceFolders?.find(folder => folder.name === name);
}

function toPortableBasePath(
  targetPath: string,
  variable: string,
  basePath: string,
  allowParentRelative = false,
): string | undefined {
  const normalizedTargetPath = path.resolve(targetPath);
  const normalizedBasePath = path.resolve(basePath);
  const relativePath = path.relative(normalizedBasePath, normalizedTargetPath);

  if (relativePath === '') {
    return variable;
  }

  if (!path.isAbsolute(relativePath) && (allowParentRelative || !relativePath.startsWith('..'))) {
    return `${variable}/${relativePath.replace(/\\/g, '/')}`;
  }

  return undefined;
}

export function toPortableWorkspaceFolderPath(
  targetPath: string,
  workspaceFolder: vscode.WorkspaceFolder,
): string {
  return toPortableBasePath(targetPath, WORKSPACE_FOLDER_VARIABLE, workspaceFolder.uri.fsPath, true)
    ?? path.resolve(targetPath);
}

export function toPortableConfiguredPath(
  targetPath: string,
  scope?: ConfigurationScope,
): string {
  if (!targetPath || targetPath.includes('${')) {
    return targetPath;
  }

  const workspaceFolder = getWorkspaceFolderForScope(scope);
  if (workspaceFolder) {
    const portableWorkspacePath = toPortableBasePath(targetPath, WORKSPACE_FOLDER_VARIABLE, workspaceFolder.uri.fsPath, true);
    if (portableWorkspacePath) {
      return portableWorkspacePath;
    }
  }

  const portableModePath = process.env.VSCODE_PORTABLE;
  if (portableModePath) {
    const portablePath = toPortableBasePath(targetPath, PORTABLE_MODE_VARIABLE, portableModePath);
    if (portablePath) {
      return portablePath;
    }
  }

  const userHomePath = toPortableBasePath(targetPath, USER_HOME_VARIABLE, os.homedir());
  if (userHomePath) {
    return userHomePath;
  }

  return path.resolve(targetPath);
}

export function toPortableConfiguredPathValue(
  value: string | string[] | undefined,
  scope?: ConfigurationScope,
): string | string[] | undefined {
  if (typeof value === 'string') {
    return toPortableConfiguredPath(value, scope);
  }
  if (Array.isArray(value)) {
    return value.map(entry => toPortableConfiguredPath(entry, scope));
  }
  return value;
}

function resolveConfigVariable(
  settingName: string,
  scope: ConfigurationScope | undefined,
  state: VariableResolutionState,
): string | undefined {
  if (state.depth >= MAX_CONFIG_VARIABLE_DEPTH) {
    return undefined;
  }

  const resource = getConfigurationResource(scope);
  const configKey = `${resource?.toString() ?? '<global>'}:${settingName}`;
  if (state.seenConfigKeys.has(configKey)) {
    return undefined;
  }

  const rawValue = vscode.workspace.getConfiguration(undefined, resource).get<unknown>(settingName);
  if (typeof rawValue !== 'string') {
    return undefined;
  }

  state.seenConfigKeys.add(configKey);
  try {
    return resolveConfiguredPath(rawValue, scope, {
      depth: state.depth + 1,
      seenConfigKeys: state.seenConfigKeys,
    });
  } finally {
    state.seenConfigKeys.delete(configKey);
  }
}

function resolveSupportedVariable(
  variableName: string,
  scope: ConfigurationScope | undefined,
  state: VariableResolutionState,
): string | undefined {
  if (variableName === 'workspaceFolder') {
    return getWorkspaceFolderForScope(scope)?.uri.fsPath;
  }
  if (variableName.startsWith('workspaceFolder:')) {
    const workspaceName = variableName.slice('workspaceFolder:'.length);
    return workspaceName.length > 0
      ? getNamedWorkspaceFolder(workspaceName)?.uri.fsPath
      : undefined;
  }
  if (variableName === 'workspaceFolderBasename') {
    const workspaceFolder = getWorkspaceFolderForScope(scope);
    return workspaceFolder
      ? path.basename(workspaceFolder.uri.fsPath)
      : undefined;
  }
  if (variableName === 'userHome') {
    return os.homedir();
  }
  if (variableName === 'pathSeparator' || variableName === '/') {
    return path.sep;
  }
  if (variableName.startsWith('env:')) {
    return process.env[variableName.slice('env:'.length)] ?? '';
  }
  if (variableName.startsWith('config:')) {
    return resolveConfigVariable(variableName.slice('config:'.length), scope, state);
  }
  return undefined;
}

export function resolveConfiguredPath(
  targetPath: string | undefined,
  scope?: ConfigurationScope,
  state?: VariableResolutionState,
): string | undefined {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    return undefined;
  }

  const resolutionState = state ?? { depth: 0, seenConfigKeys: new Set<string>() };
  let replaced = false;
  const resolved = targetPath.replace(/\$\{([^}]+)\}/g, (match, variableName: string) => {
    const replacement = resolveSupportedVariable(variableName, scope, resolutionState);
    if (typeof replacement === 'undefined') {
      return match;
    }
    replaced = true;
    return replacement;
  });

  if (!replaced) {
    return targetPath;
  }

  return resolved.includes('${') ? resolved : path.normalize(resolved);
}

export function resolveConfiguredPathValue(
  value: string | string[] | undefined,
  scope?: ConfigurationScope,
): string | string[] | undefined {
  if (typeof value === 'string') {
    return resolveConfiguredPath(value, scope);
  }
  if (Array.isArray(value)) {
    return value.map(entry => resolveConfiguredPath(entry, scope) ?? entry);
  }
  return value;
}

/**
 * Bound single-variable resolver for expandAndNormalizeWestArgs (which must
 * stay vscode-free). Resolves the VS Code-style variable names
 * resolveConfiguredPath supports (workspaceFolder, userHome, env:X, config:X,
 * ...) to their raw values — deliberately WITHOUT path.normalize, which would
 * corrupt non-path values (URLs, flag fragments) when applied to whole
 * west-arg tokens. Unknown names return undefined so the caller leaves the
 * ${...} literal for VS Code or the shell to substitute later.
 */
export function makeConfiguredVariableResolver(scope?: ConfigurationScope): (name: string) => string | undefined {
  return name => resolveSupportedVariable(name, scope, { depth: 0, seenConfigKeys: new Set<string>() });
}

export function getConfiguredPathBySettingName(
  settingName: string,
  scope?: ConfigurationScope,
): string | undefined {
  const resource = getConfigurationResource(scope);
  const rawValue = vscode.workspace
    .getConfiguration(undefined, resource)
    .get<unknown>(settingName);

  return typeof rawValue === 'string'
    ? resolveConfiguredPath(rawValue, scope)
    : undefined;
}

export function getConfiguredWorkbenchPath(
  settingKey: string,
  scope?: ConfigurationScope,
): string | undefined {
  const raw = getConfiguredPathBySettingName(buildWorkbenchSettingKey(settingKey), scope);
  // Centralized workaround: when the user's `pathToEnvScript` was set on a different
  // shell than the one currently active (e.g. saved as env.bat but the integrated
  // terminal is now PowerShell), rewrite the basename's extension to match the active
  // shell so the source command actually loads the env vars into the parent process.
  // Only Windows has multiple env-script flavors (.ps1/.bat) — POSIX is always env.sh.
  // TODO: drop this workaround once the env-script setting moves to a per-application
  // setting that can also be skipped, so the right script is chosen explicitly per
  // project (or omitted entirely) instead of inferred from the active terminal type.
  if (settingKey === ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY) {
    return resolveEnvScriptForShell(raw);
  }
  return raw;
}

export function isSpdxOnlyVenvPath(venvPath: string | undefined): boolean {
  if (!venvPath) {
    return false;
  }

  return venvPath
    .split(/[\\/]+/)
    .some(segment => segment.toLowerCase() === '.venv-spdx');
}

export function sanitizeConfiguredVenvPath(venvPath: string | undefined): string | undefined {
  if (!venvPath || venvPath.trim().length === 0) {
    return undefined;
  }

  return isSpdxOnlyVenvPath(venvPath) ? undefined : venvPath;
}

export function getConfiguredVenvPath(
  scope?: ConfigurationScope,
): string | undefined {
  return sanitizeConfiguredVenvPath(
    getConfiguredWorkbenchPath(ZEPHYR_WORKBENCH_VENV_PATH_SETTING_KEY, scope),
  );
}

export function normalizeSlashesIfPath(p: string): string {
  const looksLikePath = /[\\/]/.test(p) || /\.\w+$/.test(p);

  if (looksLikePath) {
    return p.replace(/\\/g, '/').replace(/\/+/g, '/');
  }

  return p;
}

export function normalisePathsInString(kind: string, text: string): string {
  if (!text) { return text; }
  if (kind === 'cmd.exe' || kind === 'powershell.exe' || kind === 'pwsh.exe') { return text; }

  return text.replace(/\\/g, '/');
}

export type RawEnvVars = { [key: string]: string | string[] };

/**
 * Normalize ONE env-var VALUE destined for the process environment of a
 * task/terminal running under `shellKind`. Process env is never re-parsed by
 * the shell, so this must NEVER quote. POSIX kinds get backslash→'/' only
 * (C:/ form; the native Windows west/cmake accept it and it survives any
 * shell round-trip). cmd/powershell kinds are returned unchanged. No
 * %VAR%→${VAR} or .bat→.sh rewriting either: those make sense for command
 * text, but in an env value they just produce unexpandable literals.
 */
export function normalizeEnvValueForShell(shellKind: string, value: string): string {
  return isPosixShellKind(shellKind) ? value.replace(/\\/g, '/') : value;
}

/**
 * Map a whole env record through normalizeEnvValueForShell. PATH-like keys
 * are skipped by default: PATH is ';'-joined native entries whose Windows
 * loader semantics should not be touched.
 */
export function normalizeEnvRecordForShell(
  shellKind: string,
  env: Record<string, string>,
  skipKeys: readonly string[] = ['PATH'],
): Record<string, string> {
  const skip = new Set(skipKeys.map(k => k.toUpperCase()));
  return Object.fromEntries(Object.entries(env).map(([k, v]) =>
    [k, skip.has(k.toUpperCase()) ? v : normalizeEnvValueForShell(shellKind, v)]));
}

export function normalizeEnvVarsForShell(
  rawEnv: RawEnvVars,
  shellKind: string
): { [key: string]: string } {
  const out: { [key: string]: string } = {};
  for (const [key, val] of Object.entries(rawEnv)) {
    if (typeof val === 'string') {
      const normalized = normalizeEnvValueForShell(shellKind, val);
      if (normalized) {
        out[key] = normalized;
      }
    } else if (Array.isArray(val)) {
      const normalized = val
        .map(entry => normalizeEnvValueForShell(shellKind, entry))
        .filter(entry => entry); // Remove empty strings
      if (normalized.length > 0) {
        // Zephyr/CMake list variables (EXTRA_CONF_FILE, EXTRA_DTC_OVERLAY_FILE,
        // EXTRA_ZEPHYR_MODULES, SHIELD, ...) are always ';'-separated on every
        // platform, unlike OS PATH vars. path.delimiter would use ':' on macOS/Linux
        // and break multi-file values (e.g. "a.conf:b.conf" -> File not found).
        out[key] = normalized.join(';');
      }
    }
  }
  return out;
}

function detectTerminalProfile():
  | {
    kind: 'bash' | 'cmd.exe' | 'powershell.exe' | 'pwsh.exe';
    exe: string;
    args?: string[];
    env?: Record<string, string>;
  }
  | undefined {
  if (process.platform !== 'win32') {
    return undefined;
  }

  const termCfg = vscode.workspace.getConfiguration('terminal.integrated');
  const profName = termCfg.get<string>('defaultProfile.windows');
  const profiles = termCfg.get<any>('profiles.windows');

  if (!profName || !profiles?.[profName]) {
    return undefined;
  }

  const entry = profiles[profName];
  // `path` may be a string OR an array of fallbacks (e.g. the built-in "Command Prompt"
  // profile lists Sysnative + System32). Pick the first entry that exists on disk;
  // otherwise fall back to the first declared candidate so we still return something.
  const rawPath = entry.path;
  const candidates: string[] = (Array.isArray(rawPath) ? rawPath : [rawPath])
    .filter((p: unknown): p is string => typeof p === 'string' && p.length > 0);
  const exe = candidates.find(p => fileExists(p)) ?? candidates[0] ?? '';
  const low = exe.toLowerCase();

  const kind =
    low.includes('bash') ? 'bash' :
      low.includes('powershell') ? 'powershell.exe' :
        low.includes('pwsh') ? 'pwsh.exe' :
          'cmd.exe';

  return {
    kind,
    exe,
    args: entry.args as string[] | undefined,
    env: entry.env as Record<string, string> | undefined
  };
}

export function getShellExe(): string {
  return getResolvedShell().path;
}

export function getShellProfileArgs(): string[] | undefined {
  return getResolvedShell().args;
}

/**
 * Environment contributed by the user's terminal profile. Exported so the MCP
 * captured-task path can reproduce the same environment a task terminal gets.
 */
export function getProfileEnv(): Record<string, string> | undefined {
  return detectTerminalProfile()?.env;
}

export function getShellArgs(shell: string): string[] {
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      return ['-c'];
    case 'cmd.exe':
      return ['/d', '/c'];
    case 'powershell.exe':
    case 'pwsh.exe':
      return ['-Command'];
    default:
      return [];
  }
}

export function getShellNullRedirect(shell: string): string {
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      return '> /dev/null 2>&1';
    case 'cmd.exe':
      return '> NUL 2>&1';
    case 'powershell.exe':
    case 'pwsh.exe':
      return '> $null 2>&1';
    default:
      return '';
  }
}

// Quotes the script path itself (idempotently), so callers can pass the
// unquoted output of normalizePathForShell directly.
export function getShellSourceCommand(shell: string, script: string): string {
  const quoted = quoteIfNeeded(script);
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      return `. ${quoted}`;
    case 'cmd.exe':
      return `call ${quoted}`;
    case 'powershell.exe':
    case 'pwsh.exe':
      return `. ${quoted}`;
    default:
      return '';
  }
}

export function getShellSetEnvCommand(shell: string, env: string, value: string): string {
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
      return `export ${env}="${value.replace(/(["\\$`])/g, '\\$1')}"`;
    case 'fish':
      return `set -gx ${env} "${value.replace(/(["\\$`])/g, '\\$1')}"`;
    case 'cmd.exe':
      return `set "${env}=${value.replace(/"/g, '""')}"`;
    case 'powershell.exe':
    case 'pwsh.exe':
      return `$env:${env} = '${value.replace(/'/g, "''")}'`;
    default:
      return `${env}=${value}`;
  }
}

export function getShellCdCommand(shell: string, cwd: string): string {
  const normalized = normalizePathForShell(shell, cwd);
  const quoted = /^".*"$/.test(normalized) || !/\s/.test(normalized)
    ? normalized
    : `"${normalized}"`;

  switch (shell) {
    case 'cmd.exe':
      return `cd /d ${quoted}`;
    case 'powershell.exe':
    case 'pwsh.exe':
      return `Set-Location ${quoted}`;
    default:
      return `cd ${quoted}`;
  }
}

export function getShellEchoCommand(shell: string): string {
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
    case 'cmd.exe':
      return 'echo';
    case 'powershell.exe':
    case 'pwsh.exe':
      return 'Write-Output';
    default:
      return 'echo';
  }
}

export function getShellClearCommand(shell: string): string {
  switch (shell) {
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'fish':
      return 'clear';
    case 'cmd.exe':
    case 'powershell.exe':
    case 'pwsh.exe':
      return 'cls';
    default:
      return '';
  }
}

/**
 * Ensure the workspace has terminal sticky scroll disabled.
 *
 * Why: VS Code's terminal sticky-scroll feature pins the most recent command at the
 * top of the viewport, which obscures Zephyr's grouped env banner on terminal open
 * and overlays full-screen TUIs like menuconfig / guiconfig during the alt-screen
 * transition. There's no per-terminal API to disable it (sticky scroll is a global
 * `terminal.integrated.stickyScroll.enabled` setting), so the next-best fix is to
 * disable it at the workspace level — narrow enough to leave other workspaces alone.
 *
 * Only writes the setting when the user has NOT explicitly set a workspace value
 * themselves (`inspect()` reveals a workspaceValue of `undefined`). If the user later
 * re-enables it in their workspace settings, this function leaves it alone.
 *
 * Safe to call multiple times — returns early on subsequent calls and on no-op cases.
 */
let _stickyScrollChecked = false;
export async function ensureTerminalStickyScrollDisabled(): Promise<void> {
  if (_stickyScrollChecked) {
    return;
  }
  _stickyScrollChecked = true;

  if (!vscode.workspace.workspaceFolders?.length) {
    // No workspace open — falling back to Global would affect every other VS Code
    // window, which is too intrusive. Skip.
    return;
  }

  const cfg = vscode.workspace.getConfiguration('terminal.integrated.stickyScroll');
  const inspect = cfg.inspect<boolean>('enabled');
  // Respect any explicit workspace / workspace-folder value the user has chosen.
  if (inspect?.workspaceValue !== undefined || inspect?.workspaceFolderValue !== undefined) {
    return;
  }

  try {
    await cfg.update('enabled', false, vscode.ConfigurationTarget.Workspace);
  } catch {
    // Settings update can fail in untrusted workspaces or when the workspace file
    // isn't writable. Nothing actionable — sticky scroll just stays at its prior value.
  }
}

/**
 * Build `shellArgs` that run `setupCommands` silently at startup for cmd and
 * PowerShell, then leave the shell interactive (`/k`, `-NoExit -Command`). Both
 * shells load their own startup (AutoRun, $PROFILE) before running the command,
 * so the setup still runs last and nothing is typed at the prompt.
 *
 * Returns undefined for POSIX shells, which have no such launch option (see
 * createSetupTerminal).
 */
export function buildStartupSetupShellArgs(
  shellKind: string,
  setupCommands: string[],
): string[] | undefined {
  if (shellKind === 'cmd.exe') {
    // /k = run command then stay open in interactive mode. @echo off suppresses cmd's
    // default per-line echoing of the setup commands. Joined by concatCommands, so
    // the Command Prompt line limit check covers terminals too.
    return ['/k', concatCommands(shellKind, '@echo off', ...setupCommands)];
  }

  if (shellKind === 'powershell.exe' || shellKind === 'pwsh.exe') {
    // -NoExit keeps the shell open after running the -Command argument.
    return ['-NoExit', '-Command', setupCommands.join('; ')];
  }

  return undefined;
}

// Carries the env banner text into new POSIX terminals (see createSetupTerminal).
const TERMINAL_BANNER_ENV_VAR = 'ZEPHYR_WORKBENCH_BANNER';

/**
 * Create a Zephyr terminal that sources `envScript` and prints the grouped env
 * banner once the shell has started.
 *
 * The setup has to run after the shell's own startup files, or they undo it:
 * conda or pyenv in ~/.bashrc put their python back ahead of the venv, Ubuntu's
 * ~/.bashrc resets the (.venv) prompt, and a Git Bash/MSYS2 login shell rebuilds
 * PATH in /etc/profile. cmd and PowerShell get the setup in their launch args
 * (buildStartupSetupShellArgs). POSIX shells cannot run a command after their rc
 * files and stay interactive, so, like the Python and ESP-IDF extensions, we
 * start the user's shell as-is and type the setup into it. The leading `clear`
 * wipes the echoed command, and the leading space keeps it out of the history
 * when HISTCONTROL=ignorespace (bash) or HIST_IGNORE_SPACE (zsh) is set.
 *
 * The typed command must stay short: until the shell's line editor starts, the
 * tty holds at most one line of typed input (4095 bytes on Linux, 1024 on
 * macOS) and drops the rest. The banner can be long (it may echo PATH), so it
 * travels in the terminal env and the typed command just prints it.
 */
export function createSetupTerminal(
  options: vscode.TerminalOptions,
  shellKind: string,
  envScript: string,
  groups: TerminalEnvGroup[],
): vscode.Terminal {
  const sourceCommand = getShellSourceCommand(shellKind, normalizePathForShell(shellKind, envScript));
  const { echoCommands, bannerLines } = buildTerminalEnvCommands(shellKind, groups);

  const startupArgs = buildStartupSetupShellArgs(shellKind, [sourceCommand, ...echoCommands]);
  if (startupArgs) {
    return vscode.window.createTerminal({ ...options, shellArgs: startupArgs });
  }

  const terminal = vscode.window.createTerminal({
    ...options,
    env: { ...options.env, [TERMINAL_BANNER_ENV_VAR]: bannerLines.join('\n') },
  });
  terminal.sendText(
    ` ${getShellClearCommand(shellKind)} && ${sourceCommand} && `
    + `printf '%s\\n' "$${TERMINAL_BANNER_ENV_VAR}"; unset ${TERMINAL_BANNER_ENV_VAR}`,
  );
  return terminal;
}

/**
 * A labelled bucket of env vars to inject into a Zephyr terminal.
 * Used to print the env in categorized sections (e.g. "Zephyr build system",
 * "Toolchain", "Helpers") instead of one undifferentiated dump.
 */
export interface TerminalEnvGroup {
  label: string;
  env: Record<string, string>;
}

/**
 * Build the shell commands a Zephyr terminal needs at startup to inject and
 * display its env vars, grouped by category.
 *
 * Returned commands split into two phases so the caller can interleave them
 * with cd/source-env-script:
 *   - `setCommands`  — `export FOO=bar` (or shell equivalent), one per var. Run
 *                      these BEFORE sourcing the env script so the script can
 *                      observe and possibly augment them.
 *   - `echoCommands` — header + per-group label + `echo KEY="value"` lines.
 *                      Run these AFTER sourcing the env script so the user sees
 *                      the final, post-source values.
 *
 * `bannerLines` is the same banner as plain text, one line per echo command.
 *
 * Empty groups are skipped.
 */
export function buildTerminalEnvCommands(
  shellType: string,
  groups: TerminalEnvGroup[],
): { setCommands: string[]; echoCommands: string[]; bannerLines: string[] } {
  const echoCommand = getShellEchoCommand(shellType);

  const setCommands: string[] = [];
  const bannerLines: string[] = ['======= Zephyr Workbench Environment ======='];
  const echoCommands: string[] = [`${echoCommand} "${bannerLines[0]}"`];

  for (const group of groups) {
    const entries = Object.entries(group.env);
    if (entries.length === 0) {
      continue;
    }

    for (const [key, value] of entries) {
      setCommands.push(getShellSetEnvCommand(shellType, key, String(value)));
    }

    const label = `----- ${group.label} -----`;
    bannerLines.push(label);
    echoCommands.push(`${echoCommand} "${label}"`);
    for (const [key, value] of entries) {
      // Echo the value exactly as injected — a transformed display value
      // would not match what `echo $KEY` shows in the terminal.
      bannerLines.push(`${key}=${String(value)}`);
      echoCommands.push(`${echoCommand} ${key}="${String(value)}"`);
    }
  }

  const footer = '============================================';
  bannerLines.push(footer);
  echoCommands.push(`${echoCommand} "${footer}"`);
  return { setCommands, echoCommands, bannerLines };
}

export function getOutputChannel(): vscode.OutputChannel {
  if (!_channel) {
    _channel = vscode.window.createOutputChannel('Ac6 Zephyr Workbench');
  }
  return _channel;
}

export function logShellCommand(cmdName: string, cmd: string, cwd?: string): void {
  const output = getOutputChannel();
  output.appendLine(`[command] ${cmdName}`);
  if (cwd) {
    output.appendLine(`[cwd] ${cwd}`);
  }
  output.appendLine(cmd);
  output.appendLine('');
}

export function expandEnvVariables(input: string): string {
  // Order matters: match $env:VAR (PowerShell) before the bare $VAR alternative,
  // otherwise "$env:VSCODE_PORTABLE" would match "$env" and leave ":VSCODE_PORTABLE".
  const envVariableRegex = /%(\w+)%|\$\{(\w+)\}|\$env:(\w+)|\$(\w+)|@(\w+)@/g;
  return input.replace(envVariableRegex, (_match, v1, v2, v3, v4, v5) => {
    const name = v1 || v2 || v3 || v4 || v5;
    return process.env[name] || '';
  });
}

/**
 * A check a task must pass before it starts, such as "no AI agent is building
 * this configuration right now". Resolves false to hold the task back. Set by
 * the MCP integration; with none set, every task starts as before.
 */
export type TaskLaunchGuard = (task: vscode.Task) => Promise<boolean>;

let taskLaunchGuard: TaskLaunchGuard | undefined;

export function setTaskLaunchGuard(guard: TaskLaunchGuard | undefined): void {
  taskLaunchGuard = guard;
}

/** Thrown by `executeTask` when the launch guard held the task back. */
export class TaskLaunchDeclined extends Error {
  constructor(taskName: string) {
    super(`"${taskName}" was not started.`);
    this.name = 'TaskLaunchDeclined';
  }
}

async function passesLaunchGuard(task: vscode.Task): Promise<boolean> {
  try {
    return taskLaunchGuard ? await taskLaunchGuard(task) : true;
  } catch {
    // A failing check must never stop the user's own work.
    return true;
  }
}

/**
 * Runs a `vscode.Task` and resolves when it ends. The companion of `buildDirectTask`:
 * the typical project-scoped flow is `executeTask(buildDirectTask(folder, name, cfg))`.
 *
 * Persists west-build-state markers (`__westBuildStatePath` / `__westBuildState`) that
 * `ZephyrTaskProvider.resolve` may stash on the task definition, so callers don't need
 * to call `writeWestBuildState` themselves.
 */
export async function executeTask(task: vscode.Task): Promise<vscode.TaskExecution> {
  if (!await passesLaunchGuard(task)) {
    throw new TaskLaunchDeclined(task.name);
  }
  await vscode.tasks.executeTask(task);
  return new Promise(resolve => {
    const disp = vscode.tasks.onDidEndTask(e => {
      if (e.execution.task.name === task.name) {
        disp.dispose();
        const buildStatePath = e.execution.task.definition.__westBuildStatePath;
        const buildState = e.execution.task.definition.__westBuildState;
        if (typeof buildStatePath === 'string' && typeof buildState === 'string') {
          try {
            writeWestBuildState(buildStatePath, JSON.parse(buildState) as WestBuildState);
          } catch {
            // Ignore malformed build-state metadata and just return the execution.
          }
        }
        resolve(e.execution);
      }
    });
  });
}

/**
 * Like `executeTask` (including the west-build-state persistence side effect)
 * but resolves with the process exit code so callers can detect failure.
 * Resolves undefined when the platform does not report an exit code.
 */
export async function executeTaskCollectExitCode(task: vscode.Task): Promise<number | undefined> {
  if (!await passesLaunchGuard(task)) {
    return undefined;
  }
  const execution = await vscode.tasks.executeTask(task);
  return new Promise(resolve => {
    const disp = vscode.tasks.onDidEndTaskProcess(e => {
      if (e.execution === execution) {
        disp.dispose();
        const buildStatePath = e.execution.task.definition.__westBuildStatePath;
        const buildState = e.execution.task.definition.__westBuildState;
        if (typeof buildStatePath === 'string' && typeof buildState === 'string') {
          try {
            writeWestBuildState(buildStatePath, JSON.parse(buildState) as WestBuildState);
          } catch {
            // Ignore malformed build-state metadata and just report the exit code.
          }
        }
        resolve(e.exitCode);
      }
    });
  });
}

/**
 * True for a Cygwin shell (any install dir containing "cygwin", either slash
 * direction, any case, optional .exe). Cygwin bash needs `--login -i` to load
 * its profile and CHERE_INVOKING=1 to keep the requested cwd in login mode.
 * MSYS2 and Git Bash are deliberately NOT matched: our task invocations run
 * them non-login (plain `-c`), where cwd is honored without CHERE_INVOKING;
 * VS Code's recommended MSYS2 profile supplies --login + CHERE_INVOKING via
 * profile args/env itself, which we preserve (getResolvedShell/getProfileEnv).
 */
export function isCygwin(shellPath: string): boolean {
  const p = shellPath.replace(/\\/g, '/').toLowerCase();
  return /\/cygwin[^/]*\/bin\/(bash|sh|zsh|dash)(\.exe)?$/.test(p);
}

/**
 * True for a C-shell-family shell (csh or tcsh — note `'tcsh'.includes('csh')`),
 * any directory, any case, optional .exe. These are NOT Bourne/POSIX-compatible,
 * so the bash-flavored commands we generate cannot run under them. No supported
 * shell basename (bash, zsh, dash, fish, sh, pwsh, powershell, cmd) contains "csh".
 * Consumed by getResolvedShell() (substitution) and isUnsupportedCshShell() (warning).
 */
export function isCshFamily(shellPath: string): boolean {
  const exe = path.basename(shellPath).toLowerCase();
  return exe.includes('csh');
}

/**
 * True for any POSIX login shell our generated command lines cannot run under:
 * everything except bash and zsh. The generated env script (~/.zinstaller/env.sh)
 * is bash/zsh-only (BASH_SOURCE, [[ ]], venv activate), fish cannot even parse
 * `. file` sourcing, and dash (Debian's /bin/sh) chokes on [[ ]]. The `includes`
 * heuristic keeps names like `bash-5.2` allowed, matching classifyShell(). Never
 * true on win32, where shells resolve through the terminal profile instead.
 * Consumed by getResolvedShell() (substitution) and getSubstitutedShellName() (warning).
 */
export function isUnsupportedPosixShell(
  shellPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') { return false; }
  const exe = path.basename(shellPath).toLowerCase();
  return !exe.includes('bash') && !exe.includes('zsh');
}

export interface EnvSourcedShellCommand {
  command: string;
  shellKind: ReturnType<typeof classifyShell>;
  executable: string;
  shellArgs: string[];
  needsChere: boolean;
  venvPath?: string;
}

export function buildEnvSourcedShellCommand(
  cmd: string,
  cwd?: ConfigurationScope,
  executable = getShellExe(),
  shellArgs?: string[],
): EnvSourcedShellCommand {
  const shellKind = classifyShell(executable);
  const rawEnvScript = getConfiguredWorkbenchPath(ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY, cwd);
  const rawVenvPath = getConfiguredVenvPath(cwd);

  const envScript = normalizePathForShell(shellKind, rawEnvScript ?? '');
  const venvPath = rawVenvPath ? normalizePathForShell(shellKind, rawVenvPath) : undefined;

  if (!envScript) {
    throw new Error(
      'Missing Zephyr environment script.',
      { cause: `${ZEPHYR_WORKBENCH_SETTING_SECTION_KEY}.${ZEPHYR_WORKBENCH_PATH_TO_ENV_SCRIPT_SETTING_KEY}` }
    );
  }
  if (!cmd) {
    throw new Error('Missing command to execute', { cause: 'missing.command' });
  }
  if (rawVenvPath && !fileExists(rawVenvPath)) {
    throw new Error(
      'Invalid Python virtual environment.',
      { cause: `${ZEPHYR_WORKBENCH_SETTING_SECTION_KEY}.${ZEPHYR_WORKBENCH_VENV_PATH_SETTING_KEY}` }
    );
  }

  const needsChere = isCygwin(executable);
  let resolvedShellArgs = shellArgs ?? getShellArgs(shellKind);

  if (needsChere) {
    resolvedShellArgs = ['--login', '-i', ...resolvedShellArgs];
  }

  const redirect = getShellNullRedirect(shellKind);
  const cmdEnv = `${getShellSourceCommand(shellKind, envScript)} ${redirect}`;

  return {
    command: concatCommands(shellKind, cmdEnv, cmd),
    shellKind,
    executable,
    shellArgs: resolvedShellArgs,
    needsChere,
    venvPath,
  };
}

/**
 * The one-shot shell task `execShellCommand` runs, without running it. Does NOT source
 * the Zephyr env script. Exported so a caller that runs tasks its own way (such as an
 * agent job) starts exactly the task the UI would.
 */
export function buildShellTask(
  cmdName: string,
  cmd: string,
  options: vscode.ShellExecutionOptions
): vscode.Task {
  if (!cmd) {
    throw new Error('Missing command to execute');
  }

  // A Windows PowerShell the task starts must not see PowerShell 7's module
  // folders (see windowsPowerShellModulePath). Unchanged in every other case.
  const psModulePath = windowsPowerShellModulePath(options.env?.PSModulePath ?? process.env.PSModulePath);
  const shExec = new vscode.ShellExecution(cmd, psModulePath === undefined
    ? options
    : { ...options, env: { ...options.env, PSModulePath: psModulePath } });
  const task = new vscode.Task(
    { label: cmdName, type: 'zephyr-workbench-shell' },
    vscode.TaskScope.Workspace,
    cmdName,
    'Zephyr Workbench',
    shExec
  );
  task.presentationOptions.echo = true;
  return task;
}

/**
 * Run a shell command as a one-shot VS Code task and await completion. Does NOT source
 * the Zephyr env script — caller is responsible for any env setup.
 *
 * Use for: install / setup flows that run BEFORE the Zephyr env exists (zinstaller,
 * venv creation, SDK setup, SPDX install). For anything that needs `west`, prefer
 * `execShellCommandWithEnv` (pre-project) or `buildDirectTask` + `executeTask`
 * (project-scoped — preferred).
 */
export async function execShellCommand(
  cmdName: string,
  cmd: string,
  options: vscode.ShellExecutionOptions
) {
  const task = buildShellTask(cmdName, cmd, options);
  logShellCommand(cmdName, cmd, options.cwd);
  await executeTask(task);
}

/**
 * Kill a spawned command together with its descendants. A directly spawned
 * installer/shell forks children (bash -> install.sh -> pip/cmake), so killing
 * only the direct child would orphan the real work. Callers that want this to
 * work on POSIX must spawn the child detached (its own process group) so the
 * whole tree is addressable as `-pid`.
 */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!child.pid) {
    child.kill(signal);
    return;
  }
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      child.kill(signal);
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/**
 * Runs a `vscode.Task` and resolves with the process exit code (undefined if the task's
 * process never started, e.g. shell resolution failure). Unlike `executeTask`, which only
 * waits for the task to end, this listens to `onDidEndTaskProcess` so callers can detect
 * failure by exit code. Mirrors the pattern used for `west update` in WestCommands.ts.
 *
 * When a `token` is supplied, cancelling it terminates the running task via
 * `execution.terminate()`; the task then ends with `exitCode === undefined`,
 * which callers treat as a cancel/failure.
 */
export async function executeTaskWithExitCode(task: vscode.Task, token?: vscode.CancellationToken): Promise<number | undefined> {
  const execution = await vscode.tasks.executeTask(task);
  return new Promise(resolve => {
    const disposables: vscode.Disposable[] = [];
    const dispose = () => disposables.forEach(d => d.dispose());
    disposables.push(vscode.tasks.onDidEndTaskProcess(e => {
      if (e.execution === execution) {
        dispose();
        resolve(e.exitCode);
      }
    }));
    if (token) {
      disposables.push(token.onCancellationRequested(() => execution.terminate()));
      if (token.isCancellationRequested) {
        execution.terminate();
      }
    }
  });
}

/**
 * Like `execShellCommand` but returns the process exit code instead of ignoring it.
 * Does NOT source the Zephyr env script. Use when you need to know whether the command
 * succeeded (e.g. an interactive `sudo` step) rather than just that the task ended.
 */
export async function execShellCommandCapturingExit(
  cmdName: string,
  cmd: string,
  options: vscode.ShellExecutionOptions,
  token?: vscode.CancellationToken
): Promise<number | undefined> {
  const task = buildShellTask(cmdName, cmd, options);
  logShellCommand(cmdName, cmd, options.cwd);
  return executeTaskWithExitCode(task, token);
}

/**
 * Run a shell command in a VS Code task, sourcing the Zephyr env script first so `west`,
 * the toolchain, and the venv are on PATH. Awaits completion.
 *
 * Use for: workspace-level west operations that don't have a project / build config —
 * `west init`, `west update`, `west boards`, `west packages pip --install`, ECLAIR
 * analysis, install-tool checks. For project-scoped operations (build, flash, menuconfig,
 * SPDX init/generate) use `buildDirectTask` + `executeTask` instead — that path adds
 * board, build-dir, and toolchain env automatically.
 */
export async function execShellCommandWithEnv(
  cmdName: string,
  cmd: string,
  options: vscode.ShellExecutionOptions,
  // Force this shell instead of the user's default profile (the env script is
  // auto-swapped to the matching flavor). Used by the win32 .ps1 installer
  // flows, which would otherwise be routed through e.g. Git Bash and have
  // their Windows paths mangled. Note: options.executable is deliberately
  // still ignored — several POSIX call sites set it to 'bash' relying on it
  // being discarded.
  executableOverride?: string,
) {
  const task = buildEnvSourcedShellTask(cmdName, cmd, options, executableOverride);
  logShellCommand(cmdName, (task.execution as vscode.ShellExecution).commandLine ?? '', options.cwd);
  await executeTask(task);
}

/**
 * The task `execShellCommandWithEnv` runs, without running it: `cmd` behind a source
 * of the Zephyr env script, in the shell that script is for, with the Cygwin, terminal
 * profile and venv variables merged into `options.env`. `options` itself is left
 * unchanged. Throws like buildEnvSourcedShellCommand when the env script or the venv
 * setting is missing.
 */
export function buildEnvSourcedShellTask(
  cmdName: string,
  cmd: string,
  options: vscode.ShellExecutionOptions,
  // See execShellCommandWithEnv.
  executableOverride?: string,
): vscode.Task {
  const prepared = buildEnvSourcedShellCommand(cmd, options.cwd, executableOverride ?? getShellExe());
  return buildShellTask(cmdName, prepared.command, {
    ...options,
    executable: prepared.executable,
    shellArgs: prepared.shellArgs,
    env: {
      ...(prepared.needsChere ? { CHERE_INVOKING: '1' } : {}),
      ...getProfileEnv(),
      ...options.env,
      ...(prepared.venvPath ? { PYTHON_VENV_PATH: prepared.venvPath } : {})
    },
  });
}

/**
 * Run a shell command via `child_process.exec`, sourcing the Zephyr env script. Returns
 * a `ChildProcess` and does NOT show a terminal — use this when you need to capture
 * stdout/stderr (e.g. parsing `west boards` output, board-discovery probes).
 *
 * For interactive output the user should see, use `execShellCommandWithEnv` (pre-project)
 * or `buildDirectTask` + `executeTask` (project-scoped). Sibling helpers:
 *   - `execCommandWithEnvCB` — same idea but takes a `ExecOptions` and returns directly.
 *   - `spawnCommandWithEnv` — `child_process.spawn`-based, for streaming output.
 */
export async function execCommandWithEnv(
  cmd: string,
  cwd?: string,
  cb?: (e: ExecException | null, so: string, se: string) => void,
  // See execShellCommandWithEnv: forces a specific shell instead of the
  // user's default profile.
  executableOverride?: string,
): Promise<ChildProcess> {
  const prepared = buildEnvSourcedShellCommand(cmd, cwd, executableOverride ?? getShellExe());

  const options: ExecOptionsWithStringEncoding = {
    encoding: 'utf8',
    cwd,
    env: envSourcedProcessEnv(prepared),
    shell: prepared.executable
  };

  return exec(prepared.command, options, cb);
}

/** The environment an env-sourced command runs with, shared by the exec and capture paths. */
function envSourcedProcessEnv(prepared: EnvSourcedShellCommand): NodeJS.ProcessEnv {
  return {
    ...windowsPowerShellEnv(),
    ...(prepared.needsChere ? { CHERE_INVOKING: '1' } : {}),
    ...getProfileEnv(),
    ...(prepared.venvPath ? { PYTHON_VENV_PATH: prepared.venvPath } : {})
  };
}

export interface CapturedCommandResult {
  /** False when the command never started, such as when the env script setting is empty. */
  ran: boolean;
  exitCode?: number;
  timedOut?: boolean;
  aborted?: boolean;
  /** Everything printed before the command ended, timed out or was stopped. */
  stdout: string;
  stderr: string;
  /** Why the command did not start or did not exit cleanly. */
  error?: string;
}

export interface CaptureCommandOptions {
  timeoutMs: number;
  /** Source the Zephyr env script first, as execCommandWithEnv does. Defaults to true. */
  sourceEnv?: boolean;
  /** See execShellCommandWithEnv: forces a specific shell for the env-sourced run. */
  executableOverride?: string;
  signal?: AbortSignal;
  /** Receives the output as it arrives, both streams in order, for a caller that shows it live. */
  onOutput?: (text: string) => void;
  /** Extra variables for the command, over the environment it would get anyway. */
  env?: Record<string, string>;
}

/** Per stream, like exec's default maxBuffer: a version listing never comes close. */
const CAPTURE_MAX_CHARS = 1024 * 1024;

/**
 * Run a one-shot command, capture its output, and always settle.
 *
 * A bare `execCommandWithEnv(cmd, cwd, cb)` never calls `cb` when its
 * preflight refuses (empty pathToEnvScript, missing venv.path), so a caller
 * waiting on the callback hangs forever. It also has no timeout and leaves
 * stdin open, so a vendor CLI that falls back to prompting blocks. Here a
 * refused preflight resolves with `ran: false`, stdin is closed so a prompt
 * sees end of input, and the timeout or abort kills the process tree and
 * resolves with whatever was printed so far.
 *
 * The shell is spawned in its own process group on POSIX: the command it
 * runs (openocd, a vendor CLI) is a grandchild, and killing only the shell
 * would leave that running after a timeout.
 */
export function captureCommand(cmd: string, options: CaptureCommandOptions): Promise<CapturedCommandResult> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: Omit<CapturedCommandResult, 'stdout' | 'stderr'>) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ ...result, stdout, stderr });
    };
    const stop = (reason: 'timedOut' | 'aborted') => {
      if (child) {
        try { killProcessTree(child, 'SIGKILL'); } catch { /* already gone */ }
      }
      finish({ ran: true, [reason]: true });
    };
    const onAbort = () => stop('aborted');
    const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

    // The same shell and environment execCommandWithEnv uses, so a captured
    // probe sees exactly what the panels' probes always saw.
    let command = cmd;
    let shell: string | boolean = true;
    let env: NodeJS.ProcessEnv = windowsPowerShellEnv();
    if (options.sourceEnv !== false) {
      try {
        const prepared = buildEnvSourcedShellCommand(cmd, undefined, options.executableOverride ?? getShellExe());
        command = prepared.command;
        shell = prepared.executable;
        env = envSourcedProcessEnv(prepared);
      } catch (error) {
        finish({ ran: false, error: errorText(error) });
        return;
      }
    }
    if (options.signal?.aborted) {
      finish({ ran: false, aborted: true });
      return;
    }
    if (options.env) {
      env = { ...env, ...options.env };
    }

    try {
      child = spawn(command, {
        shell,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      finish({ ran: false, error: errorText(error) });
      return;
    }
    // A closed stdin makes a CLI that falls back to prompting read end of input.
    child.stdin?.end();
    // Decoded per stream, so a character split across two chunks stays whole.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const forward = (text: string) => {
      try { options.onOutput?.(text); } catch { /* a display error must not lose the result */ }
    };
    child.stdout?.on('data', (text: string) => {
      if (stdout.length < CAPTURE_MAX_CHARS) { stdout += text; }
      forward(text);
    });
    child.stderr?.on('data', (text: string) => {
      if (stderr.length < CAPTURE_MAX_CHARS) { stderr += text; }
      forward(text);
    });
    child.on('error', error => finish({ ran: false, error: errorText(error) }));
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish({ ran: true, exitCode: 0 });
        return;
      }
      finish({
        ran: true,
        ...(typeof code === 'number' ? { exitCode: code } : {}),
        error: signal ? `The command was stopped by ${signal}.` : `The command exited with code ${code}.`,
      });
    });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => stop('timedOut'), options.timeoutMs);
  });
}

/**
 * Synchronous-shaped variant of `execCommandWithEnv`: returns the `ChildProcess`
 * directly (no Promise wrapper) and accepts custom `ExecOptions`. Same env-sourcing
 * behavior. Pick this when you want full control of `ExecOptions` (env, encoding, etc.).
 */
export function execCommandWithEnvCB(
  cmd: string,
  cwd?: string,
  options: ExecOptions = {},
  cb?: (e: ExecException | null, so: string, se: string) => void
): ChildProcess {
  const prepared = buildEnvSourcedShellCommand(cmd, cwd ?? options.cwd);

  options.env = {
    ...(prepared.needsChere ? { CHERE_INVOKING: '1' } : {}),
    ...getProfileEnv(),
    ...options.env,
    ...(prepared.venvPath ? { PYTHON_VENV_PATH: prepared.venvPath } : {})
  };
  if (cwd) {
    options.cwd = cwd;
  }
  options.shell = prepared.executable;

  return exec(prepared.command, { ...options, encoding: 'utf8' }, cb);
}

/**
 * Run a shell command via `child_process.spawn`, sourcing the Zephyr env script. Returns
 * a `ChildProcess` for streaming output (`stdout`/`stderr` via `'data'` events) without
 * a terminal — use for long-running probes where you need to read output incrementally.
 * For one-shot output capture, prefer `execCommandWithEnv`.
 */
export function spawnCommandWithEnv(cmd: string, options: SpawnOptions = {}): ChildProcess {
  const prepared = buildEnvSourcedShellCommand(cmd, options.cwd);

  options.env = {
    ...process.env,
    ...(prepared.needsChere ? { CHERE_INVOKING: '1' } : {}),
    ...getProfileEnv(),
    ...options.env,
    ...(prepared.venvPath ? { PYTHON_VENV_PATH: prepared.venvPath } : {})
  };
  options.shell = prepared.executable;

  return spawn(prepared.command, options);
}

/**
 * Run a fully-pre-built shell command as an env-sourced VS Code task and await
 * completion, with an option to hide the terminal panel. Cygwin-aware (adds
 * `--login -i` and `CHERE_INVOKING=1`).
 *
 * Use only for internal, hidden, project-adjacent tasks that don't fit the standard
 * `tasksMap` shape — currently just the board-discovery probe (`west build -t boards`
 * into a `.tmp` directory). For all normal Zephyr operations (build, flash, config,
 * SPDX) use `buildDirectTask` + `executeTask`.
 */
export async function execShellTaskWithEnvAndWait(
  cmdName: string,
  cmd: string,
  options: vscode.ShellExecutionOptions = {},
  hideTerminal = false,
): Promise<void> {

  const prepared = buildEnvSourcedShellCommand(
    cmd,
    options.cwd,
    options.executable ?? getShellExe(),
    options.shellArgs,
  );

  logShellCommand(cmdName, prepared.command, options.cwd);

  const shExec = new vscode.ShellExecution(prepared.command, {
    ...options,
    executable: prepared.executable,
    shellArgs: prepared.shellArgs,
    env: {
      ...getProfileEnv(),
      ...(prepared.needsChere ? { CHERE_INVOKING: '1' } : {}),
      ...options.env,
      ...(prepared.venvPath ? { PYTHON_VENV_PATH: prepared.venvPath } : {})
    }
  });

  const task = new vscode.Task(
    { label: cmdName, type: 'zephyr-workbench-shell' },
    vscode.TaskScope.Workspace,
    cmdName,
    'Zephyr Workbench',
    shExec
  );
  task.presentationOptions.echo = true;

  if (hideTerminal) {
    task.presentationOptions.reveal = vscode.TaskRevealKind.Never;
    task.presentationOptions.showReuseMessage = false;
    task.presentationOptions.clear = false;
  }

  const exec = await vscode.tasks.executeTask(task);

  return new Promise<void>(resolve => {
    const disp = vscode.tasks.onDidEndTask(e => {
      if (e.execution === exec) {
        disp.dispose();
        resolve();
      }
    });
  });
}

export function getTerminalDefaultProfile(): string | undefined {
  const termCfg = vscode.workspace.getConfiguration('terminal.integrated');

  const key =
    process.platform === 'win32' ? 'defaultProfile.windows' :
      process.platform === 'darwin' ? 'defaultProfile.osx' :
        'defaultProfile.linux';
  return termCfg.get<string>(key);
}

/* git helpers */

/** Parse `git ls-remote --tags` output: version tags first, newest first. */
export function parseGitTagsOutput(out: string): string[] {
  return out
    .trim()
    .split('\n')
    .filter(l => l.trim() !== '' && !l.includes('^{}') && l.includes('\t'))
    .map(l => {
      const parts = l.split('\t');
      return parts[1] ? parts[1].replace('refs/tags/', '') : '';
    })
    .filter(tag => tag !== '')
    .sort((a, b) => {
      const aIsVersionTag = /^v\d/.test(a);
      const bIsVersionTag = /^v\d/.test(b);

      if (aIsVersionTag !== bIsVersionTag) {
        return aIsVersionTag ? -1 : 1;
      }

      if (aIsVersionTag && bIsVersionTag) {
        return compareVersions(b, a);
      }

      return a.localeCompare(b);
    });
}

/** Parse `git ls-remote --heads` output into a sorted branch list. */
export function parseGitBranchesOutput(out: string): string[] {
  return out
    .trim()
    .split('\n')
    .filter(l => l.trim() !== '' && l.includes('\t'))
    .map(l => {
      const parts = l.split('\t');
      return parts[1] ? parts[1].replace('refs/heads/', '') : '';
    })
    .filter(branch => branch !== '')
    .sort();
}

/** How a remote git query may run, for a caller such as an agent tool call. */
export interface GitRemoteQueryOptions {
  /**
   * Never wait for input: git, Git Credential Manager and ssh fail instead of
   * asking for credentials or a host key, and a URL that git could read as
   * one of its options is refused.
   */
  nonInteractive?: boolean;
  /** Overall time limit, 30 seconds by default. */
  timeoutMs?: number;
}

const GIT_LS_REMOTE_TIMEOUT_MS = 30000;

/**
 * The variables that stop git from prompting. ssh gets BatchMode only when the
 * user has not chosen their own ssh command: GIT_SSH_COMMAND would also
 * replace a GIT_SSH they set (plink, for instance).
 */
export function nonInteractiveGitEnv(userEnv: NodeJS.ProcessEnv): Record<string, string> {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    ...(userEnv.GIT_SSH_COMMAND || userEnv.GIT_SSH ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }),
  };
}

function gitLsRemoteTimeoutError(timeoutMs: number): Error {
  return new Error(`git ls-remote did not finish within ${Math.round(timeoutMs / 1000)} seconds.`);
}

/**
 * One `git ls-remote` run against a repo URL. Plain PATH git first: listing a
 * public repo needs no Zephyr environment, and several callers run BEFORE the
 * host tools (and their env script) exist. The env-sourced path remains as
 * fallback for machines whose only git is the zinstaller-provided one.
 *
 * Given options, the fallback shares the overall time limit, runs with stdin
 * closed and the URL quoted for the shell, and is skipped when the URL cannot
 * be quoted safely for that shell. Without options it runs exactly as before.
 */
function gitLsRemoteOutput(
  kind: '--tags' | '--heads',
  gitUrl: string,
  opts?: GitRemoteQueryOptions,
): Promise<string> {
  if (opts?.nonInteractive && gitUrl.startsWith('-')) {
    return Promise.reject(new Error(`Not a repository URL: ${gitUrl}`));
  }
  const timeoutMs = opts?.timeoutMs ?? GIT_LS_REMOTE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  return new Promise<string>((resolve, reject) => {
    execFile(
      'git',
      ['ls-remote', kind, gitUrl],
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        ...(opts?.nonInteractive ? { env: { ...process.env, ...nonInteractiveGitEnv(process.env) } } : {}),
      },
      (error, stdout) => {
        if (error) { reject(error); return; }
        resolve(String(stdout));
      }
    );
  }).catch(error => opts
    ? gitLsRemoteWithEnv(kind, gitUrl, opts, deadline, timeoutMs, error)
    : new Promise<string>((resolve, reject) => {
      execCommandWithEnv(`git ls-remote ${kind} ${gitUrl}`, undefined, (err, out, errStr) => {
        if (err) {
          reject(new Error(`git ls-remote failed: ${errStr || err.message}`));
          return;
        }
        resolve(out);
      // Also settle when execCommandWithEnv itself rejects (e.g. the env-script
      // setting is missing) — the exec callback never fires in that case.
      }).catch(reject);
    }));
}

/** The env-sourced fallback of gitLsRemoteOutput for a caller that passed options. */
async function gitLsRemoteWithEnv(
  kind: '--tags' | '--heads',
  gitUrl: string,
  opts: GitRemoteQueryOptions,
  deadline: number,
  timeoutMs: number,
  firstError: unknown,
): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw gitLsRemoteTimeoutError(timeoutMs);
  }
  const quotedUrl = quoteLiteralForShell(classifyShell(getShellExe()), gitUrl);
  if (quotedUrl === undefined) {
    throw new Error(`git ls-remote failed: ${firstError instanceof Error ? firstError.message : String(firstError)}`);
  }
  const result = await captureCommand(`git ls-remote ${kind} ${quotedUrl}`, {
    timeoutMs: remaining,
    ...(opts.nonInteractive ? { env: nonInteractiveGitEnv({ ...process.env, ...getProfileEnv() }) } : {}),
  });
  if (result.timedOut) {
    throw gitLsRemoteTimeoutError(timeoutMs);
  }
  if (!result.ran || result.exitCode !== 0) {
    throw new Error(`git ls-remote failed: ${result.stderr.trim() || result.error || 'unknown error'}`);
  }
  return result.stdout;
}

export async function getGitTags(gitUrl: string, opts?: GitRemoteQueryOptions): Promise<string[]> {
  return parseGitTagsOutput(await gitLsRemoteOutput('--tags', gitUrl, opts));
}

export async function getGitBranches(gitUrl: string, opts?: GitRemoteQueryOptions): Promise<string[]> {
  return parseGitBranchesOutput(await gitLsRemoteOutput('--heads', gitUrl, opts));
}

/* pyOCD helpers */

export interface PyOCDExecOptions {
  cwd?: string;
  token?: vscode.CancellationToken;
  /** Called on each cmsis-pack-manager download tick; `total` is undefined until known. */
  onProgress?: (current: number, total: number | undefined) => void;
  /** Clear the pyOCD output channel before running (default: append with a separator). */
  clear?: boolean;
  /** Reveal the pyOCD output channel (default: leave it in the background). */
  show?: boolean;
  /**
   * Called with each output line also written to the pyOCD output channel,
   * download ticks excluded, so a caller such as an agent job can keep its
   * own log.
   */
  onLine?: (line: string) => void;
  /**
   * Run pyocd inside this venv instead of the globally configured one. The env
   * script activates whatever PYTHON_VENV_PATH points at, so an app or west
   * workspace local venv gets its own pyocd (version and presence may differ).
   */
  venvPath?: string;
}

export interface PyOCDTargetInfo {
  name: string;
  vendor?: string;
  partNumber?: string;
  source?: string;
}

export interface PyOCDPackInfo {
  part?: string;
  vendor?: string;
  pack: string;
  version?: string;
  installed?: boolean;
}

export function getPyOCDOutputChannel(): vscode.OutputChannel {
  return pyOCDOutput;
}

// cmsis-pack-manager emits "Downloading descriptors (NNN/MMM)\r" ticks (no
// newline) on stdout for both index updates and pack downloads.
const PYOCD_DOWNLOAD_TICK_REGEX = /Downloading descriptors \((\d+|\?+)\/(\d+|\?+)\)/;

// Patterns are part-number globs or target names; anything outside this set is
// not a valid pyocd pattern and would only be a shell-quoting hazard.
function sanitizePyOCDPattern(pattern: string): string {
  return pattern.trim().replace(/[^A-Za-z0-9._*?+-]/g, '');
}

// Builds the environment for a pyocd child. Cannot go through
// spawnCommandWithEnv/execCommandWithEnv: those spread the globally configured
// venv AFTER caller overrides, which would clobber opts.venvPath.
function buildPyOCDSpawn(cmd: string, opts: PyOCDExecOptions) {
  if (opts.venvPath && !fileExists(opts.venvPath)) {
    throw new Error(`Python virtual environment not found: ${opts.venvPath}`);
  }
  const prepared = buildEnvSourcedShellCommand(cmd, opts.cwd);
  const venvPath = opts.venvPath ?? prepared.venvPath;
  return {
    prepared,
    env: {
      ...process.env,
      ...(prepared.needsChere ? { CHERE_INVOKING: '1' } : {}),
      ...getProfileEnv(),
      ...(venvPath ? { PYTHON_VENV_PATH: venvPath } : {}),
    } as NodeJS.ProcessEnv,
  };
}

function spawnPyOCDProcess(cmd: string, opts: PyOCDExecOptions): ChildProcess {
  const { prepared, env } = buildPyOCDSpawn(cmd, opts);
  return spawn(prepared.command, {
    cwd: opts.cwd,
    env,
    shell: prepared.executable,
    // Own process group on POSIX so cancellation can kill the pyocd child, not
    // just the wrapping shell.
    detached: process.platform !== 'win32',
  });
}

async function execPyOCD(cmd: string, opts: PyOCDExecOptions = {}): Promise<string> {
  if (opts.clear) {
    pyOCDOutput.clear();
  }
  if (opts.show) {
    pyOCDOutput.show(true);
  }
  pyOCDOutput.appendLine(`--- ${cmd} ---`);
  opts.onLine?.(`--- ${cmd} ---`);
  let full = '';
  let lineBuf = '';
  let lastTick: string | undefined;
  let cancelled = false;
  // Last few meaningful lines, kept to build an actionable error message
  // ("No matching devices...") instead of a bare exit code.
  const tail: string[] = [];
  const pushTail = (line: string) => {
    // Strip pyocd's "0000652 W " log prefix for readability.
    tail.push(line.trim().replace(/^\d+\s+[A-Z]\s+/, ''));
    if (tail.length > 8) {
      tail.shift();
    }
  };

  const proc = spawnPyOCDProcess(cmd, opts);

  const killProc = () => {
    cancelled = true;
    try {
      if (proc.pid) {
        if (process.platform === 'win32') {
          exec(`taskkill /pid ${proc.pid} /T /F`);
        } else {
          try {
            process.kill(-proc.pid, 'SIGTERM');
          } catch {
            proc.kill('SIGTERM');
          }
        }
      }
    } catch {
      // best effort
    }
  };
  const cancelSub = opts.token?.onCancellationRequested(killProc);

  const handleText = (text: string) => {
    full += text;
    lineBuf += text;
    let sepIdx: number;
    while ((sepIdx = lineBuf.search(/[\r\n]/)) !== -1) {
      const line = lineBuf.slice(0, sepIdx);
      const skip = lineBuf[sepIdx] === '\r' && lineBuf[sepIdx + 1] === '\n' ? 2 : 1;
      lineBuf = lineBuf.slice(sepIdx + skip);
      const tick = line.match(PYOCD_DOWNLOAD_TICK_REGEX);
      if (tick) {
        // Progress ticks arrive by the hundreds; report them, log only the last.
        lastTick = line.trim();
        const current = parseInt(tick[1], 10);
        const total = /^\d+$/.test(tick[2]) ? parseInt(tick[2], 10) : undefined;
        if (!Number.isNaN(current)) {
          opts.onProgress?.(current, total);
        }
      } else if (line.trim()) {
        pyOCDOutput.appendLine(line);
        opts.onLine?.(line);
        pushTail(line);
      }
    }
  };
  proc.stdout?.on('data', c => handleText(c.toString()));
  proc.stderr?.on('data', c => handleText(c.toString()));

  return new Promise((res, rej) => {
    const finishLog = () => {
      if (lineBuf.trim()) {
        pyOCDOutput.appendLine(lineBuf);
        opts.onLine?.(lineBuf);
        pushTail(lineBuf);
      }
      if (lastTick) {
        pyOCDOutput.appendLine(lastTick);
        opts.onLine?.(lastTick);
      }
      cancelSub?.dispose();
    };
    proc.on('error', e => {
      finishLog();
      pyOCDOutput.appendLine(` ${e.message}`);
      rej(e);
    });
    proc.on('close', code => {
      finishLog();
      if (cancelled) {
        pyOCDOutput.appendLine(' Cancelled');
        rej(new vscode.CancellationError());
      } else if (code === 0) {
        res(full);
      } else {
        const detail = tail.slice(-3).join(' | ');
        const e = new Error(detail
          ? `pyocd exited with code ${code}: ${detail}`
          : `pyocd exited with code ${code}`);
        pyOCDOutput.appendLine(` pyocd exited with code ${code}`);
        rej(e);
      }
    });
  });
}

/** Quiet one-shot capture — no output channel, never throws. */
async function execPyOCDCapture(cmd: string, opts: PyOCDExecOptions = {}):
  Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { prepared, env } = buildPyOCDSpawn(cmd, opts);
    return await new Promise((resolve) => {
      exec(prepared.command, {
        cwd: opts.cwd,
        env,
        shell: prepared.executable,
        maxBuffer: 64 * 1024 * 1024,
      }, (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout,
          stderr,
        });
      });
    });
  } catch (e) {
    // Env script/venv not configured — report as a failed run, not a crash.
    return { code: -1, stdout: '', stderr: `${e}` };
  }
}

/**
 * Parse pyocd's table output (header line, dashed separator, rows whose columns
 * are separated by 2+ spaces).
 */
function parsePyOCDTable(output: string): string[][] {
  const lines = output.split(/\r?\n/);
  const sepIdx = lines.findIndex(l => /^-{5,}$/.test(l.trim()));
  if (sepIdx === -1) {
    return [];
  }
  return lines.slice(sepIdx + 1)
    .map(l => l.trim())
    .filter(l => l.length > 0)
    .map(l => l.split(/\s{2,}/));
}

export async function getPyOCDVersion(venvPath?: string): Promise<string | undefined> {
  const { code, stdout } = await execPyOCDCapture('pyocd --version', { venvPath });
  if (code !== 0) {
    return undefined;
  }
  const m = stdout.match(/\b(\d+(?:\.\d+)+)\b/);
  return m ? m[1] : undefined;
}

// The full target catalog is stable between pack operations; caching it makes
// repeated target checks (every Debug Manager Apply) free. Keyed per venv:
// each venv has its own pyocd (version, builtins). The CMSIS pack store itself
// is per-user, so pack operations invalidate every venv's entry at once.
const pyOCDTargetsCache = new Map<string, PyOCDTargetInfo[]>();

export function invalidatePyOCDTargetsCache(): void {
  pyOCDTargetsCache.clear();
}

export async function getPyOCDTargetsJson(forceRefresh = false, venvPath?: string): Promise<PyOCDTargetInfo[]> {
  const cacheKey = venvPath ?? '';
  const cached = pyOCDTargetsCache.get(cacheKey);
  if (cached && !forceRefresh) {
    return cached;
  }
  const { code, stdout } = await execPyOCDCapture('pyocd json --targets', { venvPath });
  if (code === 0) {
    try {
      const data = JSON.parse(stdout);
      if (Array.isArray(data.targets)) {
        const targets: PyOCDTargetInfo[] = data.targets.map((t: any) => ({
          name: `${t.name}`,
          vendor: t.vendor,
          partNumber: t.part_number,
          source: t.source,
        }));
        pyOCDTargetsCache.set(cacheKey, targets);
        return targets;
      }
    } catch {
      // fall through to the text scrape
    }
  }
  // Older pyocd without the `json` subcommand.
  const targets = (await getPyOCDTargets(venvPath)).map(name => ({ name }));
  pyOCDTargetsCache.set(cacheKey, targets);
  return targets;
}

export async function getPyOCDTargets(venvPath?: string): Promise<string[]> {
  const { code, stdout, stderr } = await execPyOCDCapture('pyocd list --targets', { venvPath });
  if (code !== 0) {
    throw new Error(`pyocd list --targets failed: ${stderr || `exit code ${code}`}`);
  }
  return stdout.split('\n').slice(2).filter(l => l.trim()).map(l => l.trim().split(/\s+/)[0]);
}

export async function checkPyOCDTarget(name: string, venvPath?: string): Promise<boolean> {
  const wanted = name.trim().toLowerCase();
  return (await getPyOCDTargetsJson(false, venvPath)).some(t => t.name.toLowerCase() === wanted);
}

/** The CMSIS-Pack index file (`index.json`, per-user, shared by every venv). */
export interface PyOCDPackIndexState {
  /** When the file was last written, in nanoseconds; undefined when there is none. */
  modified?: string;
  /** The number of devices it lists. */
  devices: number;
}

const PYOCD_PACK_INDEX_MARKER = 'ZW_PACK_INDEX';
const PYOCD_INDEX_DOWNLOAD_FAILED = 'The CMSIS-Pack index could not be downloaded. Check your network or proxy, then try again.';

/** Reads the line the query of getPyOCDPackIndexState prints. */
export function parsePyOCDPackIndexState(stdout: string): PyOCDPackIndexState | undefined {
  const match = new RegExp(`${PYOCD_PACK_INDEX_MARKER} (\\S+) (\\d+)`).exec(stdout);
  if (!match) {
    return undefined;
  }
  return { modified: match[1] === '-' ? undefined : match[1], devices: Number(match[2]) };
}

/**
 * The CMSIS-Pack index as cmsis-pack-manager (pyOCD's pack library) sees it.
 * undefined when it cannot be read (no python, no cmsis-pack-manager).
 */
export async function getPyOCDPackIndexState(venvPath?: string): Promise<PyOCDPackIndexState | undefined> {
  const { code, stdout } = await execPyOCDCapture(
    'python -c "import os, cmsis_pack_manager as m; c=m.Cache(True, False); p=c.index_path; '
    + `print('${PYOCD_PACK_INDEX_MARKER}', os.stat(p).st_mtime_ns if os.path.isfile(p) else '-', len(c.index))"`,
    { venvPath },
  );
  return code === 0 ? parsePyOCDPackIndexState(stdout) : undefined;
}

/**
 * Whether the CMSIS pack index has ever been downloaded. undefined when it
 * cannot be determined. Used to proactively suggest "Update index".
 */
export async function hasPyOCDPackIndex(venvPath?: string): Promise<boolean | undefined> {
  const state = await getPyOCDPackIndexState(venvPath);
  return state ? state.devices > 0 : undefined;
}

/**
 * Why `pyocd pack update` left the index as it was, read from the index before
 * and after it; undefined when the index was written again, or when it cannot
 * be read. pyOCD exits 0 when the download fails, and then does not write the
 * index, so an index that was not written again is a failed download.
 */
export function getPyOCDPackIndexUpdateError(
  before: PyOCDPackIndexState | undefined, after: PyOCDPackIndexState | undefined,
): string | undefined {
  if (!after) {
    return undefined;
  }
  const written = after.modified !== undefined && after.modified !== before?.modified;
  if (written && after.devices > 0) {
    return undefined;
  }
  const kept = after.devices > 0 ? ' The index downloaded before is kept.' : '';
  return `${PYOCD_INDEX_DOWNLOAD_FAILED}${kept}`;
}

export async function getInstalledPyOCDPacks(venvPath?: string): Promise<PyOCDPackInfo[]> {
  const { code, stdout, stderr } = await execPyOCDCapture('pyocd pack show', { venvPath });
  if (code !== 0) {
    throw new Error(`pyocd pack show failed: ${stderr || `exit code ${code}`}`);
  }
  return parsePyOCDTable(stdout)
    .filter(row => row[0])
    .map(row => ({ pack: row[0], version: row[1] }));
}

/**
 * The packs of `packs` that `pyocd pack show` does not list. Each entry is
 * "Vendor.Pack.Version", as the install dry run prints it. `pyocd pack install`
 * exits 0 when a download fails, so this is how a caller knows a pack arrived.
 */
export async function getMissingPyOCDPacks(packs: string[], venvPath?: string): Promise<string[]> {
  const installed = new Set((await getInstalledPyOCDPacks(venvPath))
    .map(p => `${p.pack}.${p.version ?? ''}`.toLowerCase()));
  return packs.filter(p => !installed.has(p.toLowerCase()));
}

export async function findPyOCDPacks(pattern: string, opts: PyOCDExecOptions = {}): Promise<PyOCDPackInfo[]> {
  // Streams via execPyOCD: a missing pack index makes `pack find` download it
  // first, which is slow and emits progress ticks.
  const out = await execPyOCD(`pyocd pack find "${sanitizePyOCDPattern(pattern)}"`, opts);
  const packs = parsePyOCDTable(out);
  // pyOCD exits 0 when that download fails, so a network or proxy failure
  // looks like a search with no result: report the download instead. With an
  // index in place, `pack find` downloads nothing and no row means no device.
  if (packs.length === 0 && await hasPyOCDPackIndex(opts.venvPath) === false) {
    throw new Error(PYOCD_INDEX_DOWNLOAD_FAILED);
  }
  return packs
    .filter(row => row.length >= 4)
    .map(row => ({
      part: row[0],
      vendor: row[1],
      pack: row[2],
      version: row[3],
      installed: row[4] !== undefined ? row[4].toLowerCase() === 'true' : undefined,
    }));
}

/**
 * `pyocd pack install -n`: report which pack(s) the pattern resolves to without
 * downloading. Returns e.g. ["Keil.STM32H5xx_DFP.2.3.0"]; empty means pyocd
 * found no matching device (it exits 0 in that case, so this is the only signal).
 */
export async function dryRunInstallPyOCDPacks(pattern: string, opts: PyOCDExecOptions = {}): Promise<string[]> {
  const out = await execPyOCD(`pyocd pack install -n "${sanitizePyOCDPattern(pattern)}"`, opts);
  const lines = out.split(/\r?\n/);
  const startIdx = lines.findIndex(l => l.includes('Would download packs:'));
  if (startIdx === -1) {
    return [];
  }
  const packs: string[] = [];
  for (const line of lines.slice(startIdx + 1)) {
    if (!/^\s+\S/.test(line)) {
      break;
    }
    packs.push(line.trim());
  }
  return packs;
}

// The mutating pack operations reveal the output channel by default (without
// stealing focus) so downloads and their errors are visible as they happen.

export async function updatePyOCDPack(opts: PyOCDExecOptions = {}): Promise<string> {
  try {
    const before = await getPyOCDPackIndexState(opts.venvPath);
    const out = await execPyOCD('pyocd pack update', { show: true, ...opts });
    const error = getPyOCDPackIndexUpdateError(before, await getPyOCDPackIndexState(opts.venvPath));
    if (error) {
      throw new Error(error);
    }
    return out;
  } finally {
    invalidatePyOCDTargetsCache();
  }
}

export async function installPyOCDTarget(name: string, opts: PyOCDExecOptions = {}): Promise<string> {
  try {
    return await execPyOCD(`pyocd pack install "${sanitizePyOCDPattern(name)}"`, { show: true, ...opts });
  } finally {
    invalidatePyOCDTargetsCache();
  }
}

export async function cleanPyOCDPacks(opts: PyOCDExecOptions = {}): Promise<string> {
  try {
    return await execPyOCD('pyocd pack clean', { show: true, ...opts });
  } finally {
    invalidatePyOCDTargetsCache();
  }
}
