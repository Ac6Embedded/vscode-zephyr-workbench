import * as vscode from 'vscode';
import fs from 'fs';
import path from "path";
import yaml from 'yaml';
import { ZEPHYR_WORKBENCH_SETTING_SECTION_KEY } from "../../constants";
import { captureCommand } from '../../utils/execUtils';
import { DEFAULT_VERSION_PROBE_TIMEOUT_MS, detectRunnerVersion } from '../../utils/debugTools/debugToolVersionUtils';
import { tokenizeArgs, unquoteToken } from '../../utils/argsTokenizer';
import { DetectableToolLike, findDetectedToolRoots, getDetectPlatform, isMissingToolPath } from '../../utils/debugTools/debugToolPathUtils';
import { getInternalDirRealPath } from '../../utils/utils';

export const ZEPHYR_WORKBENCH_DEBUG_PATH_SETTING_KEY = 'pathExec';

export enum RunnerType {
  FLASH,
  DEBUG
}

interface DebugToolsManifest {
  debug_tools?: Array<DetectableToolLike & { tool?: string }>;
}

/** A flag/value pair the parser should recognize as runner-generated and strip out. */
interface AutoTokenPair {
  flag: string;
  /** The exact value, or a pattern for a value that depends on the build directory. */
  value: string | RegExp;
}

export class WestRunner {
  name!: string;
  label!: string;
  binDirPath: string = "";
  types?: RunnerType[];
  serverPath?: string;
  /**
   * Server output marking it ready. One text, or a list when the server's wording
   * changed between versions (pyOCD: "started" before 0.40, "listening" since).
   * Read it through serverStartedPatterns or serverStartedRegex.
   */
  serverStartedPattern?: string | string[];
  serverAddress?: string;
  serverPort?: string;
  args: { [key: string]: string } = {};
  userArgs: string = "";

  /** serverStartedPattern as a list of texts, empty when the runner has none. */
  get serverStartedPatterns(): string[] {
    const patterns = this.serverStartedPattern;
    return (Array.isArray(patterns) ? patterns : [patterns]).filter((pattern): pattern is string => !!pattern);
  }

  /**
   * serverStartedPattern for cppdbg's `serverStarted`, which takes one pattern: a list becomes
   * alternatives, a single text is passed on as it is, empty or not.
   */
  get serverStartedRegex(): string | undefined {
    const patterns = this.serverStartedPattern;
    return Array.isArray(patterns) ? patterns.filter(Boolean).join('|') : patterns;
  }

  private getSettingKey(key: string): string {
    return `debug.${this.name}.${key}`;
  }

  get executable(): string | undefined {
    if(this.serverPath) {
      return path.basename(this.serverPath);
    } else {
      return undefined;
    }
  }

  /**
   * Parse a saved `debugServerArgs` string and populate `serverPath`, `serverPort`
   * and `userArgs`.
   *
   * The parser walks tokens and consumes anything it recognizes as runner-generated
   * (--runner / --build-dir / server-path / gdb-port / per-runner extras) regardless
   * of where it appears in the string. Whatever is not recognized is kept verbatim in
   * `userArgs`, so a user can hand-edit `launch.json` (add custom flags, reorder
   * things) and the Debug Manager will round-trip those edits without losing them.
   *
   * Args written by an older version are first brought to the current form
   * (`refreshStoredArgs`), so only the current generated tokens need recognizing.
   *
   * Subclasses customize the parser via these small hooks:
   *   - `refreshStoredArgs()`   — turns args written by an older version into the current form
   *   - `getServerPathFlags()`  — which flag(s) carry the executable path
   *   - `getGdbPortFlag()`      — which flag carries the port (default `--gdb-port`)
   *   - `getExtraAutoTokens()`  — extra flag/value pairs the runner emits in
   *                                its args (e.g. OpenOCD's gdb.cfg `--cmd-pre-init`)
   *   - `getExtraAutoFlags()`   — extra single-token flags (e.g. J-Link's `--tool-opt=-nosilent`)
   */
  loadArgs(args: string | undefined) {
    if (!args) {
      return;
    }

    const tokens = WestRunner.tokenizeArgs(this.refreshStoredArgs(args));
    const serverPathFlags = new Set(this.getServerPathFlags());
    const gdbPortFlag = this.getGdbPortFlag();
    const extraTokens = this.getExtraAutoTokens();
    const extraFlags = new Set(this.getExtraAutoFlags());
    const remaining: string[] = [];

    let i = 0;
    // Skip the leading west subcommand when present (`debugserver` for debug,
    // `flash` for flash, `build` for the QEMU emulator target). Anything else
    // means the args were stored without the command prefix, so start parsing
    // from the first token.
    if (tokens[0] === 'debugserver' || tokens[0] === 'flash' || tokens[0] === 'build') {
      i = 1;
    }

    while (i < tokens.length) {
      const tok = tokens[i];
      const next = tokens[i + 1];
      const hasNext = next !== undefined;

      // Always-known runner-emitted pairs.
      if (hasNext && (tok === '--build-dir' || tok === '--runner' || tok === '--domain')) {
        i += 2;
        continue;
      }

      if (hasNext && serverPathFlags.has(tok)) {
        this.serverPath = WestRunner.unquote(next);
        i += 2;
        continue;
      }

      if (hasNext && gdbPortFlag && tok === gdbPortFlag) {
        this.serverPort = WestRunner.unquote(next);
        i += 2;
        continue;
      }

      // Runner-declared extras (e.g. OpenOCD's `--config <file>` lines). Compare
      // unquoted values so quoting differences between save/read don't matter.
      if (hasNext && extraTokens.some(p => p.flag === tok && WestRunner.matchesAutoValue(p.value, next))) {
        i += 2;
        continue;
      }

      // Runner-declared single-token flags (e.g. J-Link's `--tool-opt=-nosilent`).
      if (extraFlags.has(WestRunner.unquote(tok))) {
        i++;
        continue;
      }

      // Anything else is treated as a user-provided argument.
      remaining.push(tok);
      i++;
    }

    this.userArgs = remaining.join(' ');
  }

  /**
   * Bring `debugServerArgs` stored in launch.json to the form this version writes: args
   * written by an older version, and, with `relativeBuildDir`, generated paths that point at
   * another build folder. Both the Debug Manager (through `loadArgs`) and the session start
   * use it, so they agree on which tokens are generated and which are the user's. A token
   * that cannot be told apart from a user's must be left alone. Default: unchanged.
   */
  refreshStoredArgs(args: string, _relativeBuildDir?: string): string {
    return args;
  }

  /**
   * Leave out of `debugServerArgs` a runner path (`--gdbserver <path>`, `--pyocd <path>`, ...)
   * that no longer exists, as after the tool was updated into another folder. West then finds
   * the tool as it does when the Runner Path field is empty. Returns the args unchanged, with
   * no `missingPaths`, when the path exists or is not an absolute path.
   */
  withoutMissingServerPath(args: string): { args: string; missingPaths: string[] } {
    const tokens = WestRunner.tokenizeArgs(args);
    const serverPathFlags = new Set(this.getServerPathFlags());
    const kept: string[] = [];
    const missingPaths: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      if (serverPathFlags.has(tokens[i]) && isMissingToolPath(tokens[i + 1])) {
        missingPaths.push(WestRunner.unquote(tokens[++i]));
      } else {
        kept.push(tokens[i]);
      }
    }
    return { args: missingPaths.length > 0 ? kept.join(' ') : args, missingPaths };
  }

  /**
   * Flag(s) used to pass this runner's executable path on the west command line.
   * Default is `--<runner-name>` because that is what `runnerPathArg` injects.
   * Override to add more (e.g. JLink also accepts `--gdbserver`).
   */
  protected getServerPathFlags(): string[] {
    return [`--${this.name}`];
  }

  /** Flag used to pass the GDB server port. Override per runner if it differs. */
  protected getGdbPortFlag(): string {
    return '--gdb-port';
  }

  /**
   * Flag/value pairs that this runner appends in `autoArgs` (config files, etc.).
   * Declaring them here lets `loadArgs` strip them on read so they don't leak into
   * `userArgs` and accumulate on every save/open round-trip.
   */
  protected getExtraAutoTokens(): AutoTokenPair[] {
    return [];
  }

  /**
   * Single-token flags (`--flag=value`) that this runner appends in its debug args,
   * stripped on read like `getExtraAutoTokens` so they do not leak into `userArgs`.
   */
  protected getExtraAutoFlags(): string[] {
    return [];
  }

  /**
   * Shell-style tokenizer: splits on whitespace but treats a `"…"` span as one token
   * (quotes are kept on the token; `unquote` strips them when needed). Sufficient for
   * the args VS Code stores in launch.json.
   */
  static tokenizeArgs(input: string): string[] {
    return tokenizeArgs(input);
  }

  /** Strip a single pair of surrounding double quotes, if any. */
  protected static unquote(value: string): string {
    return unquoteToken(value);
  }

  private static matchesAutoValue(expected: string | RegExp, token: string): boolean {
    const value = WestRunner.unquote(token);
    return typeof expected === 'string' ? WestRunner.unquote(expected) === value : expected.test(value);
  }

  async loadInternalArgs() {
  }

  /** The folders where a tool of debug-tools.yml is installed now, found with its detection patterns. */
  protected findInstalledToolRoots(toolId: string): string[] {
    const tool = this.getManifestTool(toolId);
    return tool ? findDetectedToolRoots(tool, getInternalDirRealPath(), getDetectPlatform()) : [];
  }

  private getManifestTool(toolId: string): DetectableToolLike | undefined {
    const yamlPath = this.getDebugToolsYamlPath();
    if (!yamlPath || !fs.existsSync(yamlPath)) {
      return undefined;
    }

    try {
      const manifest = yaml.parse(fs.readFileSync(yamlPath, 'utf8')) as DebugToolsManifest;
      return manifest.debug_tools?.find(tool => tool.tool === toolId);
    } catch {
      return undefined;
    }
  }

  private getDebugToolsYamlPath(): string | undefined {
    const extensionUri = vscode.extensions.getExtension('Ac6.zephyr-workbench')?.extensionUri;
    if (extensionUri) {
      return vscode.Uri.joinPath(extensionUri, 'scripts', 'runners', 'debug-tools.yml').fsPath;
    }

    const candidates = [
      path.resolve(process.cwd(), 'scripts', 'runners', 'debug-tools.yml'),
      path.resolve(__dirname, '..', '..', '..', 'scripts', 'runners', 'debug-tools.yml'),
      path.resolve(__dirname, '..', '..', 'scripts', 'runners', 'debug-tools.yml'),
    ];

    return candidates.find(candidate => fs.existsSync(candidate));
  }

  /**
   * Kept as a no-op for backward compatibility with subclasses (notably the
   * flash-only runners) that still call `this.loadUserArgs(args)` after
   * `super.loadArgs(args)`. The new token-based `loadArgs` now extracts user args
   * itself, so there is nothing left to do here.
   */
  protected loadUserArgs(_args: string) {
    // intentionally empty
  }

  getWestDebugArgs(relativeBuildDir: string, domain?: string): string {
    // For sysbuild builds the build dir stays the top-level dir and the image is
    // selected with --domain. Not put in autoArgs: autoArgs also feeds
    // getWestFlashArgs, and `west flash --domain` would stop flashing all domains.
    const domainArg = domain ? ` --domain ${domain}` : '';
    return `debugserver --build-dir "\${workspaceFolder}/${relativeBuildDir}"${domainArg} ${this.getDebugAutoArgs(relativeBuildDir)} ${this.userArgs}`;
  }

  /**
   * Runner-generated args for `west debugserver`. Runners that pass a file
   * generated in the build directory override this to add it, so its path is
   * built from the same directory as --build-dir.
   */
  protected getDebugAutoArgs(relativeBuildDir: string): string {
    return this.autoArgs;
  }

  getWestFlashArgs(relativeBuildDir: string): string {
    return `flash --build-dir "\${workspaceFolder}/build/${relativeBuildDir}" ${this.autoArgs} ${this.userArgs}`;
  }

  get autoArgs(): string {
    let args = `--runner ${this.name}`;
    if(this.serverPort) {
       args += ` --gdb-port ${this.serverPort}`;
    }
    return args;
  }

  loadSettings() {
    // No-op: runner paths are detected from environment; settings removed
  }

  async updateSettings() {
    // No-op: do not persist runner path to settings
  }

  getSetting(key: string): string | undefined {
    // Settings for debug runner paths are no longer used
    return undefined;
  }

  async updateSetting(key: string, value: string) {
    await vscode.workspace.getConfiguration(ZEPHYR_WORKBENCH_SETTING_SECTION_KEY).update(this.getSettingKey(key), value);
  }

  async detect(): Promise<boolean> {
    let execPath = '';
    if(this.serverPath) {
      execPath = this.serverPath;
    } else if(this.executable) {
      execPath = this.executable;
    }

    if(execPath.includes(' ')) {
      execPath=`"${execPath}"`;
    }

    let versionCmd = `${execPath} --version`;
    if(process.platform === 'linux' || process.platform === 'darwin') {
      versionCmd = `${versionCmd} 2>&1`;
    }
    // captureCommand settles even when the env script setting is empty or
    // venv.path is missing, where a bare execCommandWithEnv callback never ran
    // and left the Debug Manager waiting forever.
    const result = await captureCommand(versionCmd, { timeoutMs: DEFAULT_VERSION_PROBE_TIMEOUT_MS });
    return result.ran && !result.timedOut && result.exitCode === 0;
  }

  async detectVersion(): Promise<string | undefined> {
    const execPath = this.serverPath || this.executable;
    const normalizedExecPath = execPath?.replace(/^"(.*)"$/, '$1');
    return detectRunnerVersion(this.name, normalizedExecPath);
  }

  get versionRegex(): any | undefined {
    return undefined;
  }

  static extractRunner(args: any): string | undefined {
    if (typeof args !== 'string') {
      return undefined;
    }
    const runnerRegex = /--runner\s+("[^"]+"|\S+)/;
    const runnerMatch = args.match(runnerRegex);

    if(runnerMatch) {
      return runnerMatch[1];
    }

    // The QEMU runner carries no `--runner` flag; it is identified by the
    // CMake target it drives (`build -t debugserver_qemu`).
    if (/(?:^|\s)(?:-t|--target)\s+debugserver_qemu\b/.test(args)) {
      return 'qemu';
    }

    return undefined;
  }

}
