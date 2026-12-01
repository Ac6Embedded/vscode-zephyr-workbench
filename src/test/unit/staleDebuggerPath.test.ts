// A launch.json entry keeps the concrete debugger path "Apply" wrote
// (Ac6Embedded/vscode-zephyr-workbench#222). When that debugger is gone, because the SDK
// moved or the entry came from another machine, starting the session refreshes the path from
// the build; a path that exists, or a variable VS Code resolves, is left alone.

import { strict as assert } from 'assert';
import * as path from 'path';
// debugUtils first: loading a runner module first runs into an import cycle.
import { syncLaunchConfigurationProjectPaths } from '../../utils/debugTools/debugUtils';
import { DebugFixture, makeDebugFixture } from './debugTestFixture';
import { tempDir, writeFile } from './appTestWorkspace';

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

describe('stale miDebuggerPath', () => {
  let fixture: DebugFixture | undefined;
  afterEach(() => {
    fixture?.restore();
    fixture = undefined;
  });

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

  it('is left as it is when the build does not name a debugger yet', () => {
    fixture = makeDebugFixture({ builtPrimary: false });
    const config = entry(GONE);
    syncLaunchConfigurationProjectPaths(config, fixture.app(), 'primary');
    assert.equal(config.miDebuggerPath, GONE);
  });
});
