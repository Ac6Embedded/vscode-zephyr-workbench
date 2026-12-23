import fs from 'fs';
import path from 'path';

import { probeInstalledVersion } from "../../utils/debugTools/debugToolVersionUtils";
import { quoteIfNeeded } from "../../utils/shellQuoting";
import { RunnerType, WestRunner } from "./WestRunner";

export class JLink extends WestRunner {
  name = 'jlink';
  label = 'J-Link';
  types = [ RunnerType.FLASH, RunnerType.DEBUG ];
  // Printed once the server has reached the target; the port has been listening since before. Not the
  // 'Waiting for GDB connection...' that follows it: that one has no line end until GDB connects, so a
  // reader that works by lines (cppdbg's serverStarted) never sees it before the connection it waits for.
  // The settings banner before both comes first even when the connection fails and the server exits.
  serverStartedPattern = 'Connected to target';

  /**
   * West starts the J-Link server with `-silent`, which hides every line after the settings
   * banner, the one above included. A later `-nosilent` brings them back. One token, since
   * argparse would take `--tool-opt -nosilent` for another option.
   */
  private static readonly DEBUG_SERVER_FLAGS = ['--tool-opt=-nosilent'];

  get executable(): string | undefined {
    const exec = super.executable;
    if(!exec) {
      return process.platform === 'win32' ? 'JLinkGDBServerCL.exe' : 'JLinkGDBServerCL';
    }
  }

  /**
   * Detect installation like the Install Runners panel: run J-Link's `version-command`
   * from debug-tools.yml in the env-sourced shell and use the `installed` flag. Reuses
   * the same by-id probe `detectVersion()` already uses (`probeInstalledVersion`); the
   * base `detect()` instead runs a single `${executable} --version` which fails for
   * J-Link (its real Linux/macOS binary is `JLinkGDBServerCLExe`, not `JLinkGDBServerCL`)
   * and which treats a non-zero exit as not-installed even when the command ran.
   */
  override async detect(): Promise<boolean> {
    return (await probeInstalledVersion(this.name)).installed;
  }

  /**
   * The GDB server of the newest J-Link installed (`JLink_V954`), for a native Cortex-Debug
   * entry: without a path, Cortex-Debug only looks on the PATH, where J-Link is not on Windows.
   * Undefined when none is installed.
   */
  static findInstalledServerPath(): string | undefined {
    const executable = process.platform === 'win32' ? 'JLinkGDBServerCL.exe' : 'JLinkGDBServerCLExe';
    // `/opt/SEGGER/JLink` has no version: it is a link to one of the others.
    const version = (root: string) => /_V(\d+[a-z]?)/i.exec(path.basename(root))?.[1] ?? '';
    return new JLink().findInstalledToolRoots('jlink')
      .sort((left, right) => version(right).localeCompare(version(left), undefined, { numeric: true }))
      .map(root => path.join(root, executable))
      .find(server => fs.existsSync(server));
  }

  /**
   * J-Link's saved args can carry the server path under either flag:
   *   - `--jlink <path>`     — injected by `runnerPathArg` in DebugManagerPanel
   *   - `--gdbserver <path>` — emitted by this runner's own `autoArgs`
   * Both must be recognized so a round-trip doesn't leave one of them in `userArgs`.
   */
  protected getServerPathFlags(): string[] {
    return [`--${this.name}`, '--gdbserver'];
  }

  /** Adds the server's messages, which the started pattern needs. Not for `west flash`. */
  protected override getDebugAutoArgs(relativeBuildDir: string): string {
    return [super.getDebugAutoArgs(relativeBuildDir), ...JLink.DEBUG_SERVER_FLAGS].join(' ');
  }

  protected getExtraAutoFlags(): string[] {
    return JLink.DEBUG_SERVER_FLAGS;
  }

  get autoArgs(): string {
    let cmdArgs = super.autoArgs;
    if(this.serverPath) {
      // One argument, even with a space in the path.
      cmdArgs += ` --gdbserver ${quoteIfNeeded(this.serverPath)}`;
    }
    return cmdArgs;
  }
}
