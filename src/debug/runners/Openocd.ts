import path from "path";
import { ZEPHYR_WORKBENCH_DEBUG_DIRNAME } from "../../constants";
import { RunnerType, WestRunner } from "./WestRunner";

const GDB_CFG_FILENAME = 'gdb.cfg';

/**
 * Runner for OpenOCD (Open On-Chip Debugger).
 * Simplified version - assumes `openocd` is available in the system PATH.
 * Used for flashing and debugging ARM-based targets.
 */
export class Openocd extends WestRunner {
  name = 'openocd';
  label = 'OpenOCD';
  types = [RunnerType.FLASH, RunnerType.DEBUG]; // Supports both flashing and debugging
  serverStartedPattern = 'halted due to debug-request, current mode: Thread'; // Pattern used to detect when OpenOCD is ready

  /**
   * Matches the generated gdb.cfg however launch.json names it: under a build
   * configuration, under the older per-app build/.debug, or absolute.
   */
  static readonly GDB_CFG_PATTERN = /(?:^|[\\/])\.debug[\\/]gdb\.cfg$/;

  /** Matches the `--cmd-pre-init` value that sources the generated gdb.cfg: `source {<path>}`, the path in group 1. */
  static readonly GDB_CFG_SOURCE_PATTERN = /^source\s+\{((?:.*[\\/])?\.debug[\\/]gdb\.cfg)\}$/;

  /**
   * Returns the executable name based on the current platform.
   * On Windows: openocd.exe
   * On Linux/macOS: openocd
   */
  get executable(): string {
    return process.platform === 'win32' ? 'openocd.exe' : 'openocd';
  }

  /** Adds the gdb.cfg generated in the build configuration's debug folder. */
  protected override getDebugAutoArgs(relativeBuildDir: string): string {
    return `${super.autoArgs} ${Openocd.getGdbCfgArg(relativeBuildDir)}`;
  }

  /**
   * Tell the base parser about the gdb.cfg line we add, so it is stripped on
   * read instead of being mistaken for a user argument. It is matched by
   * pattern, as its folder depends on the build. The forms older versions
   * wrote are turned into this one first, by `refreshStoredArgs`.
   */
  protected getExtraAutoTokens() {
    return [
      { flag: '--cmd-pre-init', value: Openocd.GDB_CFG_SOURCE_PATTERN },
    ];
  }

  /**
   * Bring OpenOCD args written by an older version to the current form:
   *   - every released version up to 4.3.8 wrote `--config openocd.cfg --config <gdb.cfg>`,
   *     side by side. That `--config openocd.cfg` is dropped: it replaced the board's own
   *     config from runners.yaml, and fails on boards that have no support/openocd.cfg.
   *     A `--config openocd.cfg` anywhere else was typed by the user and is kept: it is how
   *     a user keeps the board's support/openocd.cfg next to a config of their own;
   *   - a gdb.cfg passed with `--config` is passed with `--cmd-pre-init`, which works for
   *     boards without a support folder;
   *   - with `relativeBuildDir`, the gdb.cfg is the one of that build folder: entries written
   *     before it moved under the build configuration point at another one.
   * Args with nothing to change are returned as they are.
   */
  override refreshStoredArgs(args: string, relativeBuildDir?: string): string {
    const tokens = WestRunner.tokenizeArgs(args);
    const refreshed: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      if (Openocd.isLegacyConfigPair(tokens, i)) {
        i++;
        continue;
      }
      const gdbCfgPath = Openocd.readGdbCfgPath(tokens[i], tokens[i + 1]);
      if (gdbCfgPath !== undefined) {
        refreshed.push(Openocd.sourceGdbCfgArg(relativeBuildDir ? Openocd.getGdbCfgLaunchPath(relativeBuildDir) : gdbCfgPath));
        i++;
        continue;
      }
      refreshed.push(tokens[i]);
    }
    const result = refreshed.join(' ');
    return result === tokens.join(' ') ? args : result;
  }

  /** The `--config openocd.cfg` older versions wrote, right before their `--config <gdb.cfg>`. */
  private static isLegacyConfigPair(tokens: string[], i: number): boolean {
    return tokens[i] === '--config'
      && WestRunner.unquote(tokens[i + 1] ?? '') === 'openocd.cfg'
      && tokens[i + 2] === '--config'
      && Openocd.GDB_CFG_PATTERN.test(WestRunner.unquote(tokens[i + 3] ?? ''));
  }

  /** The path of the generated gdb.cfg when `flag value` passes it, in the current or an older form. */
  private static readGdbCfgPath(flag: string, value: string | undefined): string | undefined {
    if (value === undefined) {
      return undefined;
    }
    const unquoted = WestRunner.unquote(value);
    if (flag === '--config') {
      return Openocd.GDB_CFG_PATTERN.test(unquoted) ? unquoted : undefined;
    }
    return flag === '--cmd-pre-init' ? Openocd.GDB_CFG_SOURCE_PATTERN.exec(unquoted)?.[1] : undefined;
  }

  /**
   * The generated gdb.cfg as launch.json passes it to OpenOCD, for the build
   * directory `${workspaceFolder}/<relativeBuildDir>` that --build-dir names.
   */
  static getGdbCfgLaunchPath(relativeBuildDir: string): string {
    return path.posix.join('${workspaceFolder}', relativeBuildDir, ZEPHYR_WORKBENCH_DEBUG_DIRNAME, GDB_CFG_FILENAME);
  }

  /**
   * The argument that has OpenOCD run the generated gdb.cfg. It goes through
   * `--cmd-pre-init`, not `--config`: west's OpenOCD runner compares the folder
   * of every `--config` file with the board's `support` folder and fails when
   * the board has none. The script is sourced after the board's configuration,
   * so its targets exist. The path sits in Tcl braces, which keep spaces; it
   * must not hold unbalanced braces.
   */
  static getGdbCfgArg(relativeBuildDir: string): string {
    return Openocd.sourceGdbCfgArg(Openocd.getGdbCfgLaunchPath(relativeBuildDir));
  }

  private static sourceGdbCfgArg(gdbCfgPath: string): string {
    return `--cmd-pre-init "source {${gdbCfgPath}}"`;
  }

  /**
   * The OpenOCD target of the core to debug, as west's `--target-handle` names
   * it: a Tcl expression west reads as `$<handle>` (`_CHIPNAME.cpu1` for the
   * second core of an STM32H7). A multicore board gives each core's build its
   * own handle in board.cmake, so the domain being debugged picks the core.
   * `args` are the runner arguments in the order west reads them, the ones of
   * runners.yaml first, then the user's: the last one wins, as in west.
   * Undefined when none is given, or when it is not a plain Tcl name.
   */
  static findTargetHandle(args: readonly string[]): string | undefined {
    let handle: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const token = WestRunner.unquote(args[i]);
      if (token.startsWith('--target-handle=')) {
        handle = WestRunner.unquote(token.slice('--target-handle='.length));
      } else if (token === '--target-handle' && args[i + 1] !== undefined) {
        handle = WestRunner.unquote(args[++i]);
      }
    }
    return handle && Openocd.TARGET_HANDLE_PATTERN.test(handle) ? handle : undefined;
  }

  /** What a handle may hold: a Tcl variable name, then dotted parts (`TARGET.cm33`, `cat1c.cpu.cm0`). */
  private static readonly TARGET_HANDLE_PATTERN = /^[A-Za-z_][\w:]*(?:\.[\w:]+)*$/;

  /**
   * Writes gdb.cfg in `debugDir`, the script OpenOCD runs through
   * `--cmd-pre-init`: after the board's config and `gdb_port`, before its GDB
   * servers start. See getGdbCfgContent.
   */
  static createWorkaroundCfg(debugDir: string, targetHandle?: string) {
    const fs = require('fs');

    // Ensure directory exists
    if (!fs.existsSync(debugDir)) {
      fs.mkdirSync(debugDir, { recursive: true });
    }

    fs.writeFileSync(path.join(debugDir, GDB_CFG_FILENAME), Openocd.getGdbCfgContent(targetHandle));
  }

  /**
   * The content of gdb.cfg. OpenOCD serves the first target on the GDB port and
   * the next ones on the following ports. With `targetHandle`, the core it names
   * is served on the GDB port instead, and the other ones on none: the debugger
   * reaches the core of the domain being debugged on the port the Debug Manager
   * shows. A handle that names no target leaves the ports as they are.
   * In every case OpenOCD shuts down when GDB detaches from the core it serves.
   */
  static getGdbCfgContent(targetHandle?: string): string {
    const shutdownOnDetach = `if {[info exists _TARGETNAME]} {
  $_TARGETNAME configure -event gdb-detach {
    shutdown
  }
} else {
  set targets [target names]
  foreach t $targets {
    if {[string match "*.cpu*" $t]} {
      $t configure -event gdb-detach {
        shutdown
      }
    }
  }
}
`;
    const handle = targetHandle && Openocd.TARGET_HANDLE_PATTERN.test(targetHandle) ? targetHandle : undefined;
    if (!handle) {
      return `# Auto-generated: Force OpenOCD to shutdown when GDB detaches

${shutdownOnDetach}`;
    }
    return `# Auto-generated by Zephyr Workbench.
# Serve the core this build runs on (west --target-handle=${handle}) on the GDB
# port, and the other cores on none. Force OpenOCD to shutdown when GDB detaches.

set zw_target ""
catch {set zw_target [subst {$${handle}}]}
if {[lsearch -exact [target names] $zw_target] >= 0} {
  set zw_port [string trim [gdb_port]]
  foreach zw_t [target names] {
    if {$zw_t eq $zw_target} {
      $zw_t configure -gdb-port $zw_port
    } else {
      $zw_t configure -gdb-port disabled
    }
  }
  echo "Zephyr Workbench: the GDB port $zw_port serves $zw_target"
  $zw_target configure -event gdb-detach {
    shutdown
  }
} else {
  echo "Zephyr Workbench: --target-handle=${handle} names no target, the GDB port serves the first one"
${shutdownOnDetach.replace(/^(?=.)/gm, '  ')}}
`;
  }
}
