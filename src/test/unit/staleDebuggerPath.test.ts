// A launch.json entry keeps the concrete debugger path "Apply" wrote
// (Ac6Embedded/vscode-zephyr-workbench#222). When that debugger is gone, because the SDK
// moved or the entry came from another machine, starting the session refreshes the path from
// the build, else from the application's SDK; a path that exists, or a variable VS Code
// resolves, is left alone, and launch.json itself is never rewritten. The three entry types
// (cppdbg, zephyr-workbench, native cortex-debug) follow the same rule.

import { strict as assert } from 'assert';
import * as path from 'path';
// debugUtils first: loading a runner module first runs into an import cycle.
import * as fs from 'fs';
import { syncLaunchConfigurationProjectPaths } from '../../utils/debugTools/debugUtils';
import { getDebugServerOutputChannel } from '../../debug/backends/serverProcess';
import { DebugFixture, makeDebugFixture } from './debugTestFixture';
import { makeSdk, readSettingsFile, tempDir, writeFile, writeSettingsFile } from './appTestWorkspace';

const NAME = 'Zephyr Workbench Debug [primary]';
const GONE = path.join(path.sep, 'nowhere', 'zephyr-sdk-1.0.1', 'gnu', 'arm-zephyr-eabi', 'bin', 'arm-zephyr-eabi-gdb');

function entry(miDebuggerPath: string): Record<string, unknown> {
  return {
    name: NAME,
    type: 'cppdbg',
    miDebuggerPath,
    debugServerArgs: 'debugserver --build-dir "${workspaceFolder}/build/primary" --runner jlink',
  };
}

// The entries of the other two backends. Native Cortex-Debug names the debugger `gdbPath`, and
// stores the toolchain folder and prefix that Apply derived from it.
function westEntry(miDebuggerPath: string): Record<string, unknown> {
  return { ...entry(miDebuggerPath), type: 'zephyr-workbench' };
}

function nativeEntry(gdbPath: string): Record<string, unknown> {
  return {
    name: NAME,
    type: 'cortex-debug',
    gdbPath,
    armToolchainPath: path.dirname(gdbPath),
    toolchainPrefix: 'arm-zephyr-eabi',
  };
}

describe('stale miDebuggerPath', () => {
  let fixture: DebugFixture | undefined;
  let lines: string[];
  const channel = getDebugServerOutputChannel();
  const appendLine = channel.appendLine;
  beforeEach(() => {
    lines = [];
    channel.appendLine = line => { lines.push(line); };
  });
  afterEach(() => {
    channel.appendLine = appendLine;
    fixture?.restore();
    fixture = undefined;
  });

  // The SDK the application uses, with the debugger of the arm toolchain in it.
  function useSdk(f: DebugFixture): string {
    const sdk = makeSdk(path.join(f.root, 'sdk-new'), '1.0.1');
    // The layout of SDKs 0.16 and later: the toolchains are in gnu/, listed in sdk_gnu_toolchains.
    fs.rmSync(path.join(sdk, 'sdk_toolchains'));
    writeFile(path.join(sdk, 'sdk_gnu_toolchains'), 'arm-zephyr-eabi\n');
    const gdb = writeFile(path.join(sdk, 'gnu', 'arm-zephyr-eabi', 'bin', process.platform === 'win32' ? 'arm-zephyr-eabi-gdb.exe' : 'arm-zephyr-eabi-gdb'));
    writeSettingsFile(f.appRoot, { ...readSettingsFile(f.appRoot), 'zephyr-workbench.sdk': sdk });
    return gdb;
  }

  it('is refreshed from the build when the debugger is not there any more', () => {
    fixture = makeDebugFixture();
    const config = entry(GONE);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(path.normalize(config.miDebuggerPath as string), path.normalize(fixture.gdb));
  });

  it('is refreshed when it is written in quotes', () => {
    fixture = makeDebugFixture();
    const config = entry(`"${GONE}"`);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(path.normalize(config.miDebuggerPath as string), path.normalize(fixture.gdb));
  });

  it('is kept when the debugger exists, even when the build names another one', () => {
    fixture = makeDebugFixture();
    const mine = writeFile(path.join(tempDir('zw-gdb-'), 'my-gdb'));
    const config = entry(mine);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(config.miDebuggerPath, mine);
  });

  it('is kept when it holds a variable VS Code resolves', () => {
    fixture = makeDebugFixture();
    const variable = '${config:zephyr-workbench.sdk}/gnu/arm-zephyr-eabi/bin/arm-zephyr-eabi-gdb';
    const config = entry(variable);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(config.miDebuggerPath, variable);
  });

  it('says which debugger replaced the stale one', () => {
    fixture = makeDebugFixture();
    syncLaunchConfigurationProjectPaths(entry(GONE), fixture.app(), 'primary');
    assert.ok(lines.some(line => line.includes(GONE) && line.includes('using')), lines.join('\n'));
  });

  it('takes the debugger of the SDK when the build still names the old one, as after an SDK move', () => {
    fixture = makeDebugFixture();
    const gdb = useSdk(fixture);
    fs.rmSync(fixture.gdb);
    const config = entry(GONE);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(config.miDebuggerPath, path.join('${config:zephyr-workbench.sdk}', 'gnu', 'arm-zephyr-eabi', 'bin', path.basename(gdb)));
  });

  it('is left as it is, and the output says what to do, when neither the build nor the SDK names a debugger that exists', () => {
    fixture = makeDebugFixture();
    fs.rmSync(fixture.gdb);
    const config = entry(GONE);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(config.miDebuggerPath, GONE);
    assert.ok(lines.some(line => line.includes('Build the application again')), lines.join('\n'));
  });

  it('is left as it is when the build does not name a debugger yet', () => {
    fixture = makeDebugFixture({ builtPrimary: false });
    const config = entry(GONE);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(config.miDebuggerPath, GONE);
  });

  describe('in a zephyr-workbench entry', () => {
    it('is refreshed from the build', () => {
      fixture = makeDebugFixture();
      const config = westEntry(GONE);
      syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
      assert.equal(path.normalize(config.miDebuggerPath as string), path.normalize(fixture.gdb));
      assert.equal(config.gdbPath, undefined);
    });

    it('is kept when the debugger exists', () => {
      fixture = makeDebugFixture();
      const mine = writeFile(path.join(tempDir('zw-gdb-'), 'my-gdb'));
      const config = westEntry(mine);
      syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
      assert.equal(config.miDebuggerPath, mine);
    });
  });

  describe('in a native cortex-debug entry', () => {
    it('is refreshed from the build, with the toolchain folder and prefix that go with it', () => {
      fixture = makeDebugFixture();
      const config = nativeEntry(GONE);
      syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
      assert.equal(path.normalize(config.gdbPath as string), path.normalize(fixture.gdb));
      assert.equal(path.normalize(config.armToolchainPath as string), path.normalize(path.dirname(fixture.gdb)));
      assert.equal(config.toolchainPrefix, 'arm-zephyr-eabi');
      assert.equal(config.miDebuggerPath, undefined);
    });

    it('takes the debugger of the SDK when the build still names the old one', () => {
      fixture = makeDebugFixture();
      const gdb = useSdk(fixture);
      fs.rmSync(fixture.gdb);
      const config = nativeEntry(GONE);
      syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
      const expected = path.join('${config:zephyr-workbench.sdk}', 'gnu', 'arm-zephyr-eabi', 'bin', path.basename(gdb));
      assert.equal(config.gdbPath, expected);
      assert.equal(config.armToolchainPath, path.dirname(expected));
    });

    it('is kept, with its toolchain, when the debugger exists', () => {
      fixture = makeDebugFixture();
      const mine = writeFile(path.join(tempDir('zw-gdb-'), 'arm-none-eabi-gdb'));
      const config = nativeEntry(mine);
      config.toolchainPrefix = 'arm-none-eabi';
      syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
      assert.equal(config.gdbPath, mine);
      assert.equal(config.toolchainPrefix, 'arm-none-eabi');
    });

    it('is left as it is, and the output says what to do, when no debugger exists', () => {
      fixture = makeDebugFixture();
      fs.rmSync(fixture.gdb);
      const config = nativeEntry(GONE);
      syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
      assert.equal(config.gdbPath, GONE);
      assert.equal(config.armToolchainPath, path.dirname(GONE));
      assert.ok(lines.some(line => line.includes('Build the application again')), lines.join('\n'));
    });
  });
});
