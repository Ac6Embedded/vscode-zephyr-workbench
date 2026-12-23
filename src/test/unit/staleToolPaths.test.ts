// Apply writes the paths of the tools a session uses into launch.json: the runner path of
// west debugserver (`--gdbserver`, `--pyocd`, ...), the server and STM32CubeProgrammer folder of
// a native Cortex-Debug entry, and the SVD file. When a tool is updated into another folder (a
// new STM32CubeCLT or J-Link version), or the entry comes from another computer, starting the
// session takes the same tool installed now instead of the path that is gone, else nothing, so
// the tool is found as when the Runner Path field is empty. A path that exists, a bare name and
// a variable are left alone, and launch.json is never rewritten. Same rule as the debugger path
// (staleDebuggerPath.test.ts).

import { strict as assert } from 'assert';
import * as path from 'path';
// debugUtils first: loading a runner module first runs into an import cycle.
import { syncLaunchConfigurationProjectPaths } from '../../utils/debugTools/debugUtils';
import { getDebugServerOutputChannel } from '../../debug/backends/serverProcess';
import { JLink } from '../../debug/runners/JLink';
import { DebugFixture, makeDebugFixture } from './debugTestFixture';
import { tempDir, writeFile } from './appTestWorkspace';

const NAME = 'Zephyr Workbench Debug [primary]';
const GONE_CUBECLT = path.join(path.sep, 'nowhere', 'st', 'STM32CubeCLT_1.18.0');
const GONE_JLINK = path.join(path.sep, 'nowhere', 'SEGGER', 'JLink_V794', 'JLinkGDBServerCLExe');
const EXE = process.platform === 'win32' ? '.exe' : '';
const JLINK_SERVER = process.platform === 'win32' ? 'JLinkGDBServerCL.exe' : 'JLinkGDBServerCLExe';
// The same tools on the other kinds of system: one of the two is always foreign to this one.
const FOREIGN = [
  { cubeClt: 'C:\\ST\\STM32CubeCLT_1.18.0', sep: '\\', jlink: 'C:\\Program Files\\SEGGER\\JLink_V794\\JLinkGDBServerCL.exe' },
  { cubeClt: '/opt/nowhere/STM32CubeCLT_1.18.0', sep: '/', jlink: '/opt/nowhere/JLink_V794/JLinkGDBServerCLExe' },
];

function westEntry(debugServerArgs: string, type = 'cppdbg'): Record<string, unknown> {
  return { name: NAME, type, debugServerArgs };
}

function nativeEntry(fields: Record<string, unknown>): Record<string, unknown> {
  return { name: NAME, type: 'cortex-debug', ...fields };
}

describe('stale tool paths in a launch entry', () => {
  let fixture: DebugFixture | undefined;
  let lines: string[];
  const channel = getDebugServerOutputChannel();
  const appendLine = channel.appendLine;
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

  beforeEach(() => {
    lines = [];
    channel.appendLine = line => { lines.push(line); };
    fixture = makeDebugFixture();
  });
  afterEach(() => {
    delete (JLink.prototype as unknown as { findInstalledToolRoots?: unknown }).findInstalledToolRoots;
    channel.appendLine = appendLine;
    process.env.HOME = home.HOME;
    process.env.USERPROFILE = home.USERPROFILE;
    fixture?.restore();
    fixture = undefined;
  });

  function sync(config: Record<string, unknown>): Record<string, unknown> {
    syncLaunchConfigurationProjectPaths(config, fixture!.app(), 'primary');
    return config;
  }

  // An STM32CubeCLT newer than any on the machine, found by the `${HOME}/st/STM32CubeCLT_*`
  // pattern of debug-tools.yml.
  function installCubeClt() {
    const userHome = tempDir('zw-home-');
    process.env.HOME = userHome;
    process.env.USERPROFILE = userHome;
    const root = path.join(userHome, 'st', 'STM32CubeCLT_99.0.0');
    return {
      server: writeFile(path.join(root, 'STLink-gdb-server', 'bin', `ST-LINK_gdbserver${EXE}`)),
      programmer: path.dirname(writeFile(path.join(root, 'STM32CubeProgrammer', 'bin', `STM32_Programmer_CLI${EXE}`))),
      svd: writeFile(path.join(root, 'STMicroelectronics_CMSIS_SVD', 'STM32U385.svd')),
    };
  }

  // J-Link folders in the order detection gives them, each with its GDB server unless `empty`.
  function installJLink(folders: string[], empty: string[] = []): (folder: string) => string {
    const segger = tempDir('zw-segger-');
    folders.filter(folder => !empty.includes(folder)).forEach(folder => writeFile(path.join(segger, folder, JLINK_SERVER)));
    (JLink.prototype as unknown as { findInstalledToolRoots(id: string): string[] }).findInstalledToolRoots =
      id => (id === 'jlink' ? folders.map(folder => path.join(segger, folder)) : []);
    return folder => path.join(segger, folder, JLINK_SERVER);
  }

  describe('runner path in debugServerArgs', () => {
    it('is left out when the J-Link server is gone, and the output says so', () => {
      const config = sync(westEntry(`debugserver --build-dir x --runner jlink --gdbserver ${GONE_JLINK} --speed 4000`));
      assert.ok(!(config.debugServerArgs as string).includes('--gdbserver'), config.debugServerArgs as string);
      assert.ok((config.debugServerArgs as string).includes('--speed 4000'), config.debugServerArgs as string);
      assert.ok(lines.some(line => line.includes(GONE_JLINK) && line.includes('PATH')), lines.join('\n'));
    });

    it('is left out when it is quoted, in a zephyr-workbench entry too', () => {
      const gone = path.join(path.sep, 'nowhere', 'py ocd', 'pyocd');
      const config = sync(westEntry(`debugserver --build-dir x --runner pyocd --pyocd "${gone}"`, 'zephyr-workbench'));
      assert.ok(!(config.debugServerArgs as string).includes('--pyocd'), config.debugServerArgs as string);
    });

    it('is kept when it exists, is a bare name, or holds a variable', () => {
      const mine = writeFile(path.join(tempDir('zw-tool-'), 'JLinkGDBServerCLExe'));
      for (const value of [mine, 'JLinkGDBServerCLExe', '${env:JLINK}/JLinkGDBServerCLExe']) {
        const config = sync(westEntry(`debugserver --runner jlink --gdbserver ${value}`));
        assert.ok((config.debugServerArgs as string).includes(`--gdbserver ${value}`), config.debugServerArgs as string);
      }
      assert.deepEqual(lines, []);
    });

    it('is recognized by the flags the runner reads its path from', () => {
      const result = new JLink().withoutMissingServerPath(`--runner jlink --jlink ${GONE_JLINK} --tool-opt=-nosilent`);
      assert.deepEqual(result, { args: '--runner jlink --tool-opt=-nosilent', missingPaths: [GONE_JLINK] });
    });

    it('is left out under each of these flags, and when it was written on another system', () => {
      for (const { jlink } of FOREIGN) {
        const result = new JLink().withoutMissingServerPath(`--runner jlink --jlink ${GONE_JLINK} --speed 4000 --gdbserver "${jlink}"`);
        assert.deepEqual(result, { args: '--runner jlink --speed 4000', missingPaths: [GONE_JLINK, jlink] });
      }
    });
  });

  describe('native ST-LINK entry', () => {
    it('takes the server and STM32CubeProgrammer folder of the STM32CubeCLT installed now', () => {
      const cubeClt = installCubeClt();
      const config = sync(nativeEntry({
        servertype: 'stlink',
        serverpath: path.join(GONE_CUBECLT, 'STLink-gdb-server', 'bin', `ST-LINK_gdbserver${EXE}`),
        stm32cubeprogrammer: path.join(GONE_CUBECLT, 'STM32CubeProgrammer', 'bin'),
      }));
      assert.equal(path.normalize(config.serverpath as string), path.normalize(cubeClt.server));
      assert.equal(path.normalize(config.stm32cubeprogrammer as string), path.normalize(cubeClt.programmer));
      assert.equal(lines.filter(line => line.includes('using')).length, 2, lines.join('\n'));
    });

    it('keeps a server that exists', () => {
      installCubeClt();
      const mine = writeFile(path.join(tempDir('zw-tool-'), `ST-LINK_gdbserver${EXE}`));
      const config = sync(nativeEntry({ servertype: 'stlink', serverpath: mine }));
      assert.equal(config.serverpath, mine);
    });
  });

  describe('native J-Link entry', () => {
    it('takes the server of the newest J-Link installed now', () => {
      const server = installJLink(['JLink_V954', 'JLink_V1100', 'JLink_V794e', 'JLink_Linux_V1002_x86_64', 'JLink'], ['JLink_V1100']);
      for (const gone of [GONE_JLINK, ...FOREIGN.map(({ jlink }) => jlink)]) {
        const config = sync(nativeEntry({ servertype: 'jlink', serverpath: gone }));
        assert.equal(config.serverpath, server('JLink_Linux_V1002_x86_64'), gone);
      }
    });

    it('has no server path when no J-Link is found, so Cortex-Debug looks for one', () => {
      installJLink([]);
      const config = sync(nativeEntry({ servertype: 'jlink', serverpath: GONE_JLINK }));
      assert.equal(config.serverpath, undefined);
      assert.ok(lines.some(line => line.includes(GONE_JLINK) && line.includes('Cortex-Debug')), lines.join('\n'));
    });
  });

  describe('SVD file', () => {
    const goneSvd = path.join(GONE_CUBECLT, 'STMicroelectronics_CMSIS_SVD', 'STM32U385.svd');

    it('is the same file in the STM32CubeCLT installed now, for every entry type', () => {
      const cubeClt = installCubeClt();
      const entries: [Record<string, unknown>, string][] = [
        [{ ...westEntry('debugserver --runner stlink_gdbserver'), svdPath: goneSvd }, 'svdPath'],
        [{ ...westEntry('debugserver --runner stlink_gdbserver', 'zephyr-workbench'), svdPath: goneSvd }, 'svdPath'],
        [nativeEntry({ servertype: 'stlink', svdFile: goneSvd }), 'svdFile'],
      ];
      for (const [config, key] of entries) {
        sync(config);
        assert.equal(path.normalize(config[key] as string), path.normalize(cubeClt.svd), `${config.type} ${key}`);
      }
    });

    it('is the same file when the entry was written on another system', () => {
      const cubeClt = installCubeClt();
      for (const { cubeClt: folder, sep } of FOREIGN) {
        const gone = [folder, 'STMicroelectronics_CMSIS_SVD', 'STM32U385.svd'].join(sep);
        const config = sync({ ...westEntry('debugserver --runner stlink_gdbserver'), svdPath: gone });
        assert.equal(path.normalize(config.svdPath as string), path.normalize(cubeClt.svd), gone);
      }
    });

    it('is left out, and the output says what to do, when no STM32CubeCLT has it', () => {
      installCubeClt();
      const gone = path.join(path.sep, 'nowhere', 'svd', 'nrf52840.svd');
      const config = sync({ ...westEntry('debugserver --runner jlink'), svdPath: gone });
      assert.equal(config.svdPath, undefined);
      assert.ok(lines.some(line => line.includes(gone) && line.includes('Debug Manager')), lines.join('\n'));
    });
  });
});
