import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// The application and build configuration rows add `-sysbuild` to their contextValue when
// sysbuild is on, so the menus match them by pattern and the submenu label shows the state.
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

  it('offers the Sysbuild submenu under the label of the current state', () => {
    const menus = manifest.contributes.menus;
    const labels = Object.fromEntries(manifest.contributes.submenus.map((m: { id: string; label: string }) => [m.id, m.label]));
    const on = 'zephyr-workbench-app-explorer.sysbuild-submenu-on';
    const off = 'zephyr-workbench-app-explorer.sysbuild-submenu';
    assert.equal(labels[on], 'Sysbuild [enabled]');
    assert.equal(labels[off], 'Sysbuild [disabled]');

    const whens = (id: string): string[] => Object.values<Array<{ submenu?: string; when?: string }>>(menus)
      .flat().filter(item => item.submenu === id).map(item => item.when ?? '');
    for (const row of ['zephyr-application', 'zephyr-build-config', 'zephyr-build-config-active']) {
      const onRow = `${row}-sysbuild`;
      const matches = (when: string, value: string): boolean => {
        const pattern = /viewItem =~ \/(.+?)\/(?: |$|\))/.exec(when);
        return pattern ? new RegExp(pattern[1]).test(value) : when.includes(`viewItem == ${value}`);
      };
      assert.ok(whens(on).some(w => matches(w, onRow)), `${onRow} shows the active submenu`);
      assert.ok(!whens(on).some(w => matches(w, row)), `${row} does not show the active submenu`);
      assert.ok(whens(off).some(w => matches(w, row)), `${row} shows the inactive submenu`);
      assert.ok(!whens(off).some(w => matches(w, onRow)), `${onRow} does not show the inactive submenu`);
    }
  });

  it('marks the current state in each submenu and keeps the choice that changes it', () => {
    const submenus = manifest.contributes.menus;
    const ids = (key: string): string[] => submenus[key].map((i: { command: string }) => i.command.split('.').pop());
    assert.deepEqual(ids('zephyr-workbench-app-explorer.sysbuild-submenu'), ['enable', 'disabled']);
    assert.deepEqual(ids('zephyr-workbench-app-explorer.sysbuild-submenu-on'), ['enabled', 'disable']);
  });
});
