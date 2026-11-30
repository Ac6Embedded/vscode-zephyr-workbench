import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// The application and build configuration rows add `-sysbuild` to their contextValue when
// sysbuild is on, so the menus must match them by pattern and the two commands must grey out.
const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'));
const manifestText = JSON.stringify(manifest);

function command(id: string): { enablement?: string } {
  return manifest.contributes.commands.find((c: { command: string }) => c.command === id);
}

describe('sysbuild state in the Applications view menus', () => {
  it('matches the application row by pattern, never by the bare contextValue', () => {
    assert.ok(!/viewItem == zephyr-application(?![-\w])/.test(manifestText));
    assert.ok(manifestText.includes('viewItem =~ /^zephyr-application(-sysbuild)?$/'));
  });

  it('greys out Enable when sysbuild is on and Disable when it is off', () => {
    const enable = new RegExp('-sysbuild$');
    assert.equal(command('zephyr-workbench-app-explorer.sysbuild.enable').enablement, 'viewItem !~ /-sysbuild$/');
    assert.equal(command('zephyr-workbench-app-explorer.sysbuild.disable').enablement, 'viewItem =~ /-sysbuild$/');
    for (const on of ['zephyr-application-sysbuild', 'zephyr-build-config-active-sysbuild', 'zephyr-build-config-sysbuild']) {
      assert.ok(enable.test(on));
    }
    for (const off of ['zephyr-application', 'zephyr-build-config-active', 'zephyr-build-config']) {
      assert.ok(!enable.test(off));
    }
  });
});
