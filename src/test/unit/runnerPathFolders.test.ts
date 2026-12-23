// The PATH west gets in a debug session. West finds the ST-LINK GDB Server and
// the STM32CubeProgrammer it needs on the PATH, or in its default folder only
// (Ac6Embedded/vscode-zephyr-workbench#269), so a session of that runner puts
// the pair of the newest STM32CubeCLT first. Both ways of starting west run
// here, through their providers, with a `west` that prints its PATH.

import { strict as assert } from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
// debugUtils first: loading a runner module first runs into an import cycle.
import { createWestWrapper, getRunner } from '../../utils/debugTools/debugUtils';
import { getDebugServerOutputChannel } from '../../debug/backends/serverProcess';
import { ZephyrDebugConfigurationProvider } from '../../providers/ZephyrDebugConfigurationProvider';
import { ZephyrWestServerDebugConfigurationProvider } from '../../providers/ZephyrWestServerDebugConfigurationProvider';
import { prependToPath } from '../../utils/env/pathEnvUtils';
import { DebugFixture, makeDebugFixture } from './debugTestFixture';
import { tempDir, writeFile } from './appTestWorkspace';

const stub = require('vscode') as Record<string, any>;
const isWindows = process.platform === 'win32';

/** An STM32CubeCLT in `<home>/st`, with the folders of its GDB server and programmer. */
function makeCubeClt(home: string, version: string): string[] {
  const root = path.join(home, 'st', isWindows ? `STM32CubeCLT_${version}` : `stm32cubeclt_${version}`);
  const folders = [path.join(root, 'STLink-gdb-server', 'bin'), path.join(root, 'STM32CubeProgrammer', 'bin')];
  writeFile(path.join(folders[0], isWindows ? 'ST-LINK_gdbserver.exe' : 'ST-LINK_gdbserver'));
  writeFile(path.join(folders[1], isWindows ? 'STM32_Programmer_CLI.exe' : 'STM32_Programmer_CLI'));
  return folders;
}

const entry = (type: string, runner: string) => ({
  name: 'Zephyr Workbench Debug [primary]',
  type,
  request: 'launch',
  debugServerArgs: `debugserver --build-dir "build/primary" --runner ${runner} ${runner === 'stlink_gdbserver' ? '--port-number' : '--gdb-port'} 47613`,
});

describe('the PATH of a debug session', () => {
  let f: DebugFixture;
  let cubeClt: string[];
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
  const channel = getDebugServerOutputChannel();
  const { appendLine } = channel;
  const { withProgress, showErrorMessage } = stub.window;

  beforeEach(() => {
    f = makeDebugFixture();
    const home = tempDir('zw-home-');
    // Newer than any real one in west's default folder on the computer running the tests.
    makeCubeClt(home, '998.9.0');
    cubeClt = makeCubeClt(home, '998.10.0');
    const bin = path.dirname(writeFile(path.join(f.root, 'bin', isWindows ? 'west.bat' : 'west'), isWindows ? '@echo PATH=%PATH%\r\n' : '#!/bin/sh\necho "PATH=$PATH"\n'));
    fs.chmodSync(path.join(bin, isWindows ? 'west.bat' : 'west'), 0o755);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PATH = [bin, saved.PATH].join(path.delimiter);
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    channel.appendLine = appendLine;
    Object.assign(stub.window, { withProgress, showErrorMessage });
    f.restore();
  });

  const pathIn = (output: string) => (/^PATH=(.*)$/m.exec(output)?.[1] ?? assert.fail(output)).trim().split(path.delimiter);

  /** Start a session as VS Code does, and return the PATH west got. */
  const sessionPath: Record<string, (runner: string) => Promise<string[]>> = {
    async cppdbg(runner) {
      const folder = stub.workspace.workspaceFolders[0];
      await new ZephyrDebugConfigurationProvider().resolveDebugConfiguration(folder, entry('cppdbg', runner));
      const wrapper = path.join(f.appRoot, 'build', 'primary', '.debug', isWindows ? 'west_wrapper.bat' : 'west_wrapper.sh');
      return pathIn(spawnSync(`"${wrapper}"`, { shell: true, encoding: 'utf8' }).stdout);
    },
    async 'zephyr-workbench'(runner) {
      const lines: string[] = [];
      channel.appendLine = line => { lines.push(line); };
      const never = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
      stub.window.withProgress = (_options: unknown, task: (progress: unknown, token: unknown) => unknown) => task({ report() {} }, never);
      stub.window.showErrorMessage = async () => undefined;
      const folder = stub.workspace.workspaceFolders[0];
      await new ZephyrWestServerDebugConfigurationProvider()
        .resolveDebugConfigurationWithSubstitutedVariables(folder, entry('zephyr-workbench', runner));
      return pathIn(lines.join('\n'));
    },
  };

  for (const type of Object.keys(sessionPath)) {
    it(`starts with the pair of the newest STM32CubeCLT for the ST-LINK GDB Server (${type})`, async () => {
      assert.deepEqual((await sessionPath[type]('stlink_gdbserver')).slice(0, 2).map(path.normalize), cubeClt);
    });

    it(`has no STM32CubeCLT for another runner (${type})`, async () => {
      const folders = await sessionPath[type]('openocd');
      assert.ok(folders.length > 1);
      assert.ok(!folders.some(folder => folder.includes('998.')), folders.join('\n'));
    });
  }

  it('is left as it is without an STM32CubeCLT', () => {
    const stlink = getRunner('stlink_gdbserver')!;
    assert.deepEqual(stlink.getPathFolders().map(path.normalize), cubeClt);
    (stlink as unknown as { getCubeCltDirectories(): string[] }).getCubeCltDirectories = () => [];
    assert.deepEqual(stlink.getPathFolders(), []);
    const env = { A: '1' };
    assert.equal(prependToPath(env, []), env);
  });

  it('keeps the folders already on it', () => {
    assert.deepEqual(prependToPath({ PATH: 'c' }, ['a', 'b']), { PATH: ['a', 'b', 'c'].join(path.delimiter) });
    assert.deepEqual(prependToPath({ A: '1' }, ['a']), { A: '1', PATH: ['a', process.env.PATH].join(path.delimiter) });
  });

  it('writes the wrapper without a PATH when the runner needs no folder', () => {
    const wrapper = createWestWrapper(f.app(), 'primary', 'openocd')!;
    assert.doesNotMatch(fs.readFileSync(wrapper, 'utf8'), /\bPATH=/);
  });
});
