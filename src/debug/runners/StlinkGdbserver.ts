import fs from 'fs';
import path from 'path';

import { RunnerType, WestRunner } from './WestRunner';

interface CubeCltInstall {
  directory: string;
  version: string;
}

/**
 * Runner for ST-LINK GDB Server.
 *
 * The server is launched indirectly through west and the STM32CubeCLT bundle, so
 * the launch arguments must not receive a `--stlink_gdbserver <path>` override.
 * The path is still detected internally for UI state, version display, and SVD
 * lookup. CubeCLT install roots are read from `debug-tools.yml`.
 */
export class StlinkGdbserver extends WestRunner {
  name = 'stlink_gdbserver';
  label = 'ST-LINK GDB Server';
  types = [RunnerType.DEBUG];
  serverStartedPattern = 'Waiting for debugger connection...';

  get executable(): string {
    return process.platform === 'win32'
      ? 'ST-LINK_gdbserver.exe'
      : 'ST-LINK_gdbserver';
  }

  protected getGdbPortFlag(): string {
    return '--port-number';
  }

  override get autoArgs(): string {
    let args = `--runner ${this.name}`;
    if (this.serverPort && `${this.serverPort}`.trim().length > 0) {
      args += ` --port-number ${this.serverPort}`;
    }
    return args;
  }

  override async loadInternalArgs() {
    this.refreshDetectedServerPath();
  }

  private normalizePathSlashes(value: string): string {
    return value.replace(/\\/g, '/');
  }

  private getCubeCltRootFromDetectedPath(detectedPath: string): string | undefined {
    let current = path.resolve(detectedPath);

    while (true) {
      if (/^STM32CubeCLT_/i.test(path.basename(current))) {
        return current;
      }

      const parent = path.dirname(current);
      if (parent === current) {
        return undefined;
      }
      current = parent;
    }
  }

  private getCubeCltVersionFromDirectory(cubeCltDir: string): string | undefined {
    const match = path.basename(cubeCltDir).match(/^STM32CubeCLT_(.+)$/i);
    return match?.[1]?.trim() || undefined;
  }

  private getCubeCltVersionParts(cubeCltDir: string): number[] {
    return (this.getCubeCltVersionFromDirectory(cubeCltDir) ?? '')
      .split('.')
      .map(part => Number(part))
      .map(part => (Number.isFinite(part) ? part : 0));
  }

  private compareCubeCltDirectories(left: string, right: string): number {
    const leftParts = this.getCubeCltVersionParts(left);
    const rightParts = this.getCubeCltVersionParts(right);

    for (let idx = 0; idx < Math.max(leftParts.length, rightParts.length); idx += 1) {
      const leftPart = leftParts[idx] || 0;
      const rightPart = rightParts[idx] || 0;
      if (leftPart !== rightPart) {
        return rightPart - leftPart;
      }
    }

    return path.basename(right).localeCompare(path.basename(left));
  }

  private getCubeCltServerPath(cubeCltDir: string): string {
    return path.join(cubeCltDir, 'STLink-gdb-server', 'bin', this.executable);
  }

  private isUsableCubeCltRoot(cubeCltDir: string): boolean {
    return fs.existsSync(this.getCubeCltServerPath(cubeCltDir));
  }

  protected getCubeCltDirectories(): string[] {
    const detectedRoots = this.findInstalledToolRoots('stm32cubeclt')
      .map(root => this.getCubeCltRootFromDetectedPath(root))
      .filter((root): root is string => typeof root === 'string' && root.length > 0)
      .map(root => this.normalizePathSlashes(root));

    return Array.from(new Set(detectedRoots))
      .filter(root => this.isUsableCubeCltRoot(root))
      .sort((left, right) => this.compareCubeCltDirectories(left, right));
  }

  public getLatestCubeCLTDirectory(): string | undefined {
    return this.getCubeCltDirectories()[0];
  }

  private getLatestCubeCltInstall(): CubeCltInstall | undefined {
    const directory = this.getLatestCubeCLTDirectory();
    if (!directory) {
      return undefined;
    }

    const version = this.getCubeCltVersionFromDirectory(directory);
    if (!version) {
      return undefined;
    }

    return { directory, version };
  }

  public findCubeCltFile(...relativePathSegments: string[]): string | undefined {
    for (const cubeCltDir of this.getCubeCltDirectories()) {
      const candidate = path.join(cubeCltDir, ...relativePathSegments);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return undefined;
  }

  /**
   * The file that a path inside an STM32CubeCLT folder names, in the STM32CubeCLT installed now:
   * `/opt/st/STM32CubeCLT_1.18.0/STMicroelectronics_CMSIS_SVD/STM32U385.svd` gives the same SVD
   * in the newest STM32CubeCLT that has it, also for a path written on another OS. Undefined
   * when the path is not inside an STM32CubeCLT folder, or when no installed one has the file.
   */
  public findInInstalledCubeClt(storedPath: string): string | undefined {
    const segments = storedPath.split(/[\\/]+/).filter(Boolean);
    const cubeClt = segments.findIndex(segment => /^STM32CubeCLT_/i.test(segment));
    return cubeClt >= 0 && cubeClt < segments.length - 1
      ? this.findCubeCltFile(...segments.slice(cubeClt + 1))
      : undefined;
  }

  /**
   * The ST-LINK GDB server and the STM32CubeProgrammer folder of the newest STM32CubeCLT
   * installed, as a native Cortex-Debug entry names them. Apply writes them, and the session
   * start takes them again when the stored ones no longer exist. Empty when none is installed.
   */
  static findNativeServerPaths(): { serverPath?: string; stm32CubeProgrammerDir?: string } {
    try {
      const runner = new StlinkGdbserver();
      return {
        serverPath: runner.resolveCubeCltServerPath(),
        stm32CubeProgrammerDir: runner.findCubeCltFile('STM32CubeProgrammer', 'bin'),
      };
    } catch {
      // CubeCLT probing is best effort; cortex-debug falls back to its settings.
      return {};
    }
  }

  private resolveCubeCltServerPath(): string | undefined {
    const directory = this.getLatestCubeCLTDirectory();
    if (!directory) {
      return undefined;
    }

    return this.getCubeCltServerPath(directory);
  }

  private refreshDetectedServerPath() {
    if (this.serverPath && fs.existsSync(this.serverPath)) {
      return;
    }

    const detectedPath = this.resolveCubeCltServerPath();
    if (detectedPath) {
      this.serverPath = detectedPath;
    }
  }

  public getVersionCubeCLT(showList = false): string | null {
    const versions = this.getCubeCltDirectories()
      .map(dir => this.getCubeCltVersionFromDirectory(dir))
      .filter((version): version is string => typeof version === 'string' && version.length > 0);

    if (showList) {
      console.log('STM32CubeCLTs found:', versions);
    }

    return versions[0] ?? null;
  }

  override async detect(): Promise<boolean> {
    this.refreshDetectedServerPath();
    return this.getLatestCubeCltInstall() !== undefined;
  }

  override async detectVersion(): Promise<string | undefined> {
    return this.getLatestCubeCltInstall()?.version;
  }
}
