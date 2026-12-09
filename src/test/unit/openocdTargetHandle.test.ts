// Multicore OpenOCD targets (Ac6Embedded/vscode-zephyr-workbench#224): OpenOCD
// serves the first core on the GDB port and the next cores on the following
// ports. A multicore board names the core each build runs on with west's
// `--target-handle` (board.cmake writes it to runners.yaml), so the domain
// being debugged picks the core. gdb.cfg serves that core on the GDB port and
// the other cores on none, and keeps the shutdown on GDB detach.

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
// debugUtils first: loading a runner module first runs into the
// WestRunner -> ... -> debugUtils -> Linkserver -> WestRunner import cycle.
import { createOpenocdCfg, getOpenocdCfgOptions } from '../../utils/debugTools/debugUtils';
import { Openocd } from '../../debug/runners/Openocd';
import { ZephyrApplication } from '../../models/ZephyrApplication';
import {
  FakeUri, FakeWindow, installFakeWindow, makeApplicationFolder, tempDir, writeFile, writeSettingsFile,
} from './appTestWorkspace';

const BUILD_CONFIGS = [{ name: 'primary', board: 'frdm_mcxn947/mcxn947/cpu0', active: 'true' }];

describe('OpenOCD target handle', () => {
  describe('findTargetHandle', () => {
    it('reads the handle in the = form and in the separate form', () => {
      assert.equal(Openocd.findTargetHandle(['--target-handle=_CHIPNAME.cpu1']), '_CHIPNAME.cpu1');
      assert.equal(Openocd.findTargetHandle(['--target-handle', 'TARGET.cm33']), 'TARGET.cm33');
      assert.equal(Openocd.findTargetHandle(['"--target-handle=cat1c.cpu.cm0"']), 'cat1c.cpu.cm0');
      assert.equal(Openocd.findTargetHandle(['--target-handle', '"_CHIPNAME.cpu0"']), '_CHIPNAME.cpu0');
    });

    it('keeps the last handle, as west does', () => {
      assert.equal(Openocd.findTargetHandle([
        '--config=/board/support/openocd.cfg', '--target-handle=_CHIPNAME.cpu0', '--gdb-port', '3333', '--target-handle', '_CHIPNAME.cpu1',
      ]), '_CHIPNAME.cpu1');
    });

    it('gives nothing without a handle, or with one that is not a plain Tcl name', () => {
      assert.equal(Openocd.findTargetHandle([]), undefined);
      assert.equal(Openocd.findTargetHandle(['--config', 'openocd.cfg', '--target-handle']), undefined);
      for (const bad of ['', '_CHIPNAME.cpu1]; shutdown; [', '$_CHIPNAME.cpu1', 'a b', '1abc', '_CHIPNAME.']) {
        assert.equal(Openocd.findTargetHandle([`--target-handle=${bad}`]), undefined, bad);
      }
    });
  });

  describe('getGdbCfgContent', () => {
    it('without a handle, only shuts OpenOCD down on GDB detach, as before', () => {
      const content = Openocd.getGdbCfgContent();
      assert.ok(content.startsWith('# Auto-generated: Force OpenOCD to shutdown when GDB detaches\n'), content);
      assert.ok(content.includes('$_TARGETNAME configure -event gdb-detach'), content);
      assert.ok(!content.includes('-gdb-port'), content);
      assert.equal(Openocd.getGdbCfgContent('not a handle'), content);
    });

    it('with a handle, serves its core on the GDB port and the other cores on none', () => {
      const content = Openocd.getGdbCfgContent('_CHIPNAME.cpu1');
      assert.ok(content.includes('catch {set zw_target [subst {$_CHIPNAME.cpu1}]}'), content);
      assert.ok(content.includes('set zw_port [string trim [gdb_port]]'), content);
      assert.ok(content.includes('$zw_t configure -gdb-port $zw_port'), content);
      assert.ok(content.includes('$zw_t configure -gdb-port disabled'), content);
      assert.ok(content.includes('$zw_target configure -event gdb-detach'), content);
    });

    it('with a handle that names no target, leaves the ports as they are and keeps the shutdown on detach', () => {
      const content = Openocd.getGdbCfgContent('_CHIPNAME.cpu7');
      const fallback = content.slice(content.indexOf('\n} else {'));
      assert.ok(fallback.includes('--target-handle=_CHIPNAME.cpu7 names no target'), fallback);
      assert.ok(fallback.includes('$_TARGETNAME configure -event gdb-detach'), fallback);
      assert.ok(!fallback.includes('-gdb-port'), fallback);
    });

    it('balances its braces, so OpenOCD reads it as one script', () => {
      for (const content of [Openocd.getGdbCfgContent(), Openocd.getGdbCfgContent('TARGET.cm33')]) {
        let depth = 0;
        for (const char of content) {
          depth += char === '{' ? 1 : char === '}' ? -1 : 0;
          assert.ok(depth >= 0, content);
        }
        assert.equal(depth, 0, content);
      }
    });
  });

  describe('createOpenocdCfg', () => {
    let window: FakeWindow | undefined;
    afterEach(() => {
      window?.restore();
      window = undefined;
    });

    // A sysbuild build of `app` with a remote core domain, each domain with its
    // own runners.yaml, as board.cmake writes them for a dual-core board.
    function sysbuildApplication(): { app: ZephyrApplication; gdbCfg: string } {
      const appDir = makeApplicationFolder(tempDir('zw-openocd-handle-'));
      writeSettingsFile(appDir, { 'zephyr-workbench.build.configurations': BUILD_CONFIGS });
      window = installFakeWindow([appDir]);
      ZephyrApplication.clearApplicationWorkspaceCache();
      const app = new ZephyrApplication({ uri: FakeUri.file(appDir), name: 'app', index: 0 } as never, appDir);
      const buildConfig = app.getBuildConfiguration('primary')!;
      const buildDir = buildConfig.getBuildDir(app);
      for (const [domain, handle] of [[path.basename(appDir), '_CHIPNAME.cpu0'], ['remote', '_CHIPNAME.cpu1']]) {
        writeFile(path.join(buildDir, domain, 'zephyr', 'runners.yaml'), [
          'runners:', '- openocd', 'args:', '  openocd:', '  - --config=/board/support/openocd.cfg', `  - --target-handle=${handle}`, '',
        ].join('\n'));
      }
      return { app, gdbCfg: path.join(buildConfig.getInternalDebugDir(app), 'gdb.cfg') };
    }

    it('serves the core of the domain being debugged', () => {
      const { app, gdbCfg } = sysbuildApplication();
      createOpenocdCfg(app, 'primary', { domain: 'remote' });
      assert.ok(fs.readFileSync(gdbCfg, 'utf8').includes('[subst {$_CHIPNAME.cpu1}]'));

      createOpenocdCfg(app, 'primary');
      assert.ok(fs.readFileSync(gdbCfg, 'utf8').includes('[subst {$_CHIPNAME.cpu0}]'), 'the application domain by default');
    });

    it('lets a --target-handle the user typed in the debug server args win', () => {
      const { app, gdbCfg } = sysbuildApplication();
      createOpenocdCfg(app, 'primary', { domain: 'remote', debugServerArgs: '--gdb-port 3333 --target-handle "_CHIPNAME.cpu0"' });
      assert.ok(fs.readFileSync(gdbCfg, 'utf8').includes('[subst {$_CHIPNAME.cpu0}]'));
    });

    it('writes the former gdb.cfg when no runners.yaml names a core', () => {
      const { app, gdbCfg } = sysbuildApplication();
      createOpenocdCfg(app, 'primary', { domain: 'unknown' });
      assert.equal(fs.readFileSync(gdbCfg, 'utf8'), Openocd.getGdbCfgContent());
    });

    it('takes the domain and the args from a launch configuration', () => {
      assert.deepEqual(getOpenocdCfgOptions({
        name: 'Zephyr Workbench Debug: applications/hws [primary] (remote)',
        debugServerArgs: '--target-handle=_CHIPNAME.cpu1',
      }), { domain: 'remote', debugServerArgs: '--target-handle=_CHIPNAME.cpu1' });
      assert.deepEqual(getOpenocdCfgOptions({ name: 'Zephyr Workbench Debug [primary]', debugServerArgs: 42 }),
        { domain: undefined, debugServerArgs: undefined });
    });
  });
});
