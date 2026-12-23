// Multicore OpenOCD targets (Ac6Embedded/vscode-zephyr-workbench#224): OpenOCD
// serves the first core on the GDB port and the next cores on the following
// ports. board.cmake tells west which core each build runs on, by the name of its
// OpenOCD target (`--target-handle`) or by its port (`--gdb-client-port`,
// `--gdb-init`), so the domain being debugged picks the core. gdb.cfg puts that
// core on the GDB port, and keeps the shutdown on GDB detach.

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
// debugUtils first: loading a runner module first runs into the
// WestRunner -> ... -> debugUtils -> Linkserver -> WestRunner import cycle.
import { createOpenocdCfg } from '../../utils/debugTools/debugUtils';
import { Openocd, type OpenocdCore } from '../../debug/runners/Openocd';
import { getSetupCommands } from '../../debug/gdbUtils';
import { ZephyrApplication } from '../../models/ZephyrApplication';
import { getOptionValues, tokenizeArgs } from '../../utils/argsTokenizer';
import { parseRunnersYamlText } from '../../utils/zephyr/runnersYamlUtils';
import {
  FakeUri, FakeWindow, installFakeWindow, makeApplicationFolder, tempDir, writeFile, writeSettingsFile,
} from './appTestWorkspace';

const BUILD_CONFIGS = [{ name: 'primary', board: 'frdm_mcxn947/mcxn947/cpu0', active: 'true' }];

describe('OpenOCD core of a multicore target', () => {
  describe('getOptionValues', () => {
    it('reads both forms, in order and without quotes', () => {
      const tokens = tokenizeArgs('--gdb-init=disconnect --gdb-init "target extended-remote :3334" "--gdb-init=tb main" --gdb-port 3333');
      assert.deepEqual(getOptionValues(tokens, '--gdb-init'), ['disconnect', 'target extended-remote :3334', 'tb main']);
      assert.deepEqual(getOptionValues(tokens, '--gdb-port'), ['3333']);
      assert.deepEqual(getOptionValues(tokens, '--gdb'), [], 'not an option that only starts the same');
      assert.deepEqual(getOptionValues(['--gdb-port'], '--gdb-port'), [], 'an option without its value');
    });
  });

  describe('findCore', () => {
    it('reads the target handle, the last one when given twice', () => {
      assert.deepEqual(Openocd.findCore(['--target-handle=_CHIPNAME.cpu1']), { targetHandle: '_CHIPNAME.cpu1' });
      assert.deepEqual(Openocd.findCore(['--target-handle', '"TARGET.cm33"']), { targetHandle: 'TARGET.cm33' });
      assert.deepEqual(Openocd.findCore(['--target-handle=_CHIPNAME.cpu0', '--gdb-port', '3333', '--target-handle', '_CHIPNAME.cpu1']),
        { targetHandle: '_CHIPNAME.cpu1' });
    });

    it('reads the port west\'s own GDB ends on', () => {
      assert.deepEqual(Openocd.findCore(['--no-init', '--gdb-client-port=3339']), { clientPort: '3339' });
      // A --gdb-init command runs once GDB is connected to the client port, wherever it is in the arguments.
      assert.deepEqual(Openocd.findCore(['--gdb-init=disconnect', '--gdb-init=target extended-remote :3334', '--gdb-client-port=3339']),
        { clientPort: '3334' });
      assert.deepEqual(Openocd.findCore(['--gdb-init', 'target remote localhost:3335', '--gdb-init', 'tb main']), { clientPort: '3335' });
      assert.deepEqual(Openocd.findCore(['--gdb-client-port=3334', '--target-handle=CHIPNAME.cm55']),
        { targetHandle: 'CHIPNAME.cm55', clientPort: '3334' });
    });

    it('gives nothing when the arguments pick no core', () => {
      assert.equal(Openocd.findCore([]), undefined);
      assert.equal(Openocd.findCore(['--config', 'openocd.cfg', '--gdb-init=tb main', '--target-handle']), undefined);
      assert.equal(Openocd.findCore(['--gdb-client-port=', '--target-handle=']), undefined);
    });

    it('refuses what is not a plain Tcl name or a port, as it goes into a script', () => {
      for (const bad of ['_CHIPNAME.cpu1]; shutdown; [', '$_CHIPNAME.cpu1', 'a b', '1abc', '_CHIPNAME.', 'x"y']) {
        assert.equal(Openocd.findCore([`--target-handle=${bad}`]), undefined, bad);
      }
      for (const bad of ['3334]', '-1', '3334; shutdown', 'disabled']) {
        assert.equal(Openocd.findCore([`--gdb-client-port=${bad}`]), undefined, bad);
      }
    });
  });

  describe('getGdbCfgContent', () => {
    it('without a core, only shuts OpenOCD down when GDB detaches', () => {
      const content = Openocd.getGdbCfgContent();
      assert.ok(content.includes('foreach zw_t [target names] {\n  $zw_t configure -event gdb-detach { shutdown }\n}\n'), content);
      assert.ok(!content.includes('gdb-port') && !content.includes('gdb_port'), content);
      // In some configs _TARGETNAME is only the prefix of the cores' names, and OpenOCD stops on an unknown target.
      assert.ok(!content.includes('_TARGETNAME'), content);
    });

    it('with a core, adds the script that serves it on the GDB port', () => {
      const values = (core: OpenocdCore) => Openocd.getGdbCfgContent(core).match(/^set zw_(?:handle|client_port) .*$/gm);
      assert.deepEqual(values({ targetHandle: '_CHIPNAME.cpu1' }), ['set zw_handle "_CHIPNAME.cpu1"', 'set zw_client_port 3333']);
      assert.deepEqual(values({ clientPort: '3339' }), ['set zw_handle ""', 'set zw_client_port 3339']);
      assert.ok(Openocd.getGdbCfgContent({ clientPort: '3339' }).startsWith(Openocd.getGdbCfgContent()), 'the shutdown comes first');
    });

    it('is one valid Tcl script: balanced braces, and errors caught, as they would stop OpenOCD', () => {
      for (const content of [Openocd.getGdbCfgContent(), Openocd.getGdbCfgContent({ targetHandle: 'TARGET.cm33', clientPort: '3334' })]) {
        let depth = 0;
        for (const char of content) {
          depth += char === '{' ? 1 : char === '}' ? -1 : 0;
          assert.ok(depth >= 0, content);
        }
        assert.equal(depth, 0, content);
      }
      const [, script] = Openocd.getGdbCfgContent({ clientPort: '3334' }).split('set zw_client_port 3334\n');
      assert.match(script, /^\nif \{\[catch \{\n[\s\S]*\n\} zw_error\]\} \{\n[^\n]*\n\}\n$/);
    });
  });

  describe('runners.yaml', () => {
    it('keeps an option given twice, with its two values', () => {
      const runnersYaml = parseRunnersYamlText([
        'args:', '  openocd:', '  - --gdb-init', '  - disconnect', '  - --gdb-init', '  - target extended-remote :3334', '',
      ].join('\n'))!;
      assert.deepEqual(runnersYaml.runnerArgs.openocd, ['--gdb-init', 'disconnect', '--gdb-init', 'target extended-remote :3334']);
      assert.deepEqual(Openocd.findCore(runnersYaml.runnerArgs.openocd), { clientPort: '3334' });
    });
  });

  describe('createOpenocdCfg', () => {
    let window: FakeWindow | undefined;
    const closeWindow = () => {
      window?.restore();
      window = undefined;
    };
    afterEach(closeWindow);

    // A sysbuild build of `app` with a remote core domain, each domain with its
    // own runners.yaml, as board.cmake writes them for a dual-core board.
    function sysbuildApplication(remoteCore = '--target-handle=_CHIPNAME.cpu1'): (debugServerArgs?: string, entry?: object) => string {
      const appDir = makeApplicationFolder(tempDir('zw-openocd-core-'));
      writeSettingsFile(appDir, { 'zephyr-workbench.build.configurations': BUILD_CONFIGS });
      closeWindow();
      window = installFakeWindow([appDir]);
      ZephyrApplication.clearApplicationWorkspaceCache();
      const app = new ZephyrApplication({ uri: FakeUri.file(appDir), name: 'app', index: 0 } as never, appDir);
      const buildConfig = app.getBuildConfiguration('primary')!;
      for (const [domain, core] of [[path.basename(appDir), '--target-handle=_CHIPNAME.cpu0'], ['remote', remoteCore]]) {
        writeFile(path.join(buildConfig.getBuildDir(app), domain, 'zephyr', 'runners.yaml'), [
          'runners:', '- openocd', 'args:', '  openocd:', '  - --config=/board/support/openocd.cfg', `  - ${core}`, '',
        ].join('\n'));
      }
      return (debugServerArgs, entry) => {
        createOpenocdCfg(app, 'primary', { debugServerArgs, ...entry });
        return fs.readFileSync(path.join(buildConfig.getInternalDebugDir(app), 'gdb.cfg'), 'utf8');
      };
    }

    it('serves the core of the domain west is given', () => {
      const gdbCfg = sysbuildApplication();
      assert.equal(gdbCfg('debugserver --domain remote --runner openocd --gdb-port 3333'), Openocd.getGdbCfgContent({ targetHandle: '_CHIPNAME.cpu1' }));
      assert.equal(gdbCfg('debugserver --runner openocd --gdb-port 3333'), Openocd.getGdbCfgContent({ targetHandle: '_CHIPNAME.cpu0' }),
        'the application\'s own image without a domain');
      assert.equal(sysbuildApplication('--gdb-client-port=3339')('--domain remote'), Openocd.getGdbCfgContent({ clientPort: '3339' }));
    });

    it('lets the core the user picks in the entry win over the board\'s, whichever way each is given', () => {
      const gdbCfg = sysbuildApplication();
      assert.equal(gdbCfg('--domain remote --target-handle "_CHIPNAME.cpu0"'), Openocd.getGdbCfgContent({ targetHandle: '_CHIPNAME.cpu0' }));
      assert.equal(gdbCfg('--domain remote --gdb-client-port=3335'), Openocd.getGdbCfgContent({ clientPort: '3335' }));
    });

    it('leaves the ports alone when no board argument picks a core', () => {
      const gdbCfg = sysbuildApplication();
      assert.equal(gdbCfg('--domain unknown'), Openocd.getGdbCfgContent());
      assert.equal(sysbuildApplication('--no-halt')('--domain remote'), Openocd.getGdbCfgContent());
    });

    it('leaves the ports alone for an entry edited to connect to another port than the server\'s', () => {
      const gdbCfg = sysbuildApplication();
      const connectTo = (port: string) => ({ setupCommands: getSetupCommands('/app/build/zephyr.elf', 'localhost', port, 'program', 'openocd') });
      assert.equal(gdbCfg('--domain remote --gdb-port 3333', connectTo('3334')), Openocd.getGdbCfgContent());
      assert.equal(gdbCfg('--domain remote --gdb-port 3400', connectTo('3400')), Openocd.getGdbCfgContent({ targetHandle: '_CHIPNAME.cpu1' }));
      assert.equal(gdbCfg('--domain remote', connectTo('3333')), Openocd.getGdbCfgContent({ targetHandle: '_CHIPNAME.cpu1' }), 'west\'s default port');
    });
  });
});
