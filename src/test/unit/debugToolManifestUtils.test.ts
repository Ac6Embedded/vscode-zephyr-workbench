import { strict as assert } from 'assert';
import fs from 'fs';
import path from 'path';
import yaml from 'yaml';
import {
  buildAliasProbeTool,
  findAliasSocMismatch,
  findDebugToolIdsForRunner,
  getConfiguredDebugToolPath,
  getDefaultToolIdForAlias,
  isDebugToolCompatible,
  listDebugToolSelectors,
  ManifestDebugTool,
  resolveDebugToolSelectors,
} from '../../utils/debugTools/debugToolManifestUtils';
import type { DebugToolsManifest } from '../../utils/debugTools/debugToolVersionUtils';

// The shipped manifest, so a renamed tool or a lost `runners:` entry fails here
// before an agent is told a board's runner has no tool.
const SHIPPED: DebugToolsManifest = yaml.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../scripts/runners/debug-tools.yml'), 'utf8'));

const SMALL: DebugToolsManifest = {
  aliases: [{ alias: 'probe', default: 'probe-b', ['version-command']: 'probe --version' }],
  debug_tools: [
    { tool: 'probe-a', alias: 'probe', version: '1.0' },
    { tool: 'probe-b', alias: 'probe', version: '2.0' },
    { tool: 'flasher', version: '3.0', runners: ['vendor_flash'] },
  ] as ManifestDebugTool[],
};

describe('debugToolManifestUtils', () => {
  it('maps a runner to the manifest tool that serves it, from the shipped manifest', () => {
    assert.deepEqual(findDebugToolIdsForRunner(SHIPPED, 'openocd'), ['openocd'], 'an alias row follows its selected variant');
    assert.deepEqual(findDebugToolIdsForRunner(SHIPPED, 'jlink'), ['jlink']);
    assert.deepEqual(findDebugToolIdsForRunner(SHIPPED, 'pyocd'), ['pyocd']);
    assert.deepEqual(findDebugToolIdsForRunner(SHIPPED, 'stlink_gdbserver'), ['stm32cubeclt']);
    assert.deepEqual(findDebugToolIdsForRunner(SHIPPED, 'silabs_commander'), ['simplicity_commander']);
    assert.deepEqual(findDebugToolIdsForRunner(SHIPPED, 'qemu'), [], 'a runner the workbench does not install maps to nothing');
  });

  it('resolves tool ids, aliases and runner names, and returns the unknown ones', () => {
    const { ids, unknown } = resolveDebugToolSelectors(SHIPPED, ['openocd-esp32', 'openocd', 'stlink_gdbserver', 'nope', 'jlink']);
    assert.deepEqual(ids.sort(), ['jlink', 'openocd', 'openocd-esp32', 'stm32cubeclt']);
    assert.deepEqual(unknown, ['nope']);
  });

  it('lists every accepted name once, runner names included', () => {
    const names = listDebugToolSelectors(SHIPPED);
    for (const expected of ['openocd', 'openocd-zephyr', 'jlink', 'stm32cubeclt', 'stlink_gdbserver', 'silabs_commander']) {
      assert.ok(names.includes(expected), `${expected} should be selectable`);
    }
    assert.equal(names.length, new Set(names).size);
    assert.deepEqual(names, [...names].sort());
  });

  it('picks an alias default from env.yml, then the manifest, then the first variant', () => {
    assert.equal(getDefaultToolIdForAlias(SMALL, undefined, 'probe'), 'probe-b');
    assert.equal(getDefaultToolIdForAlias(SMALL, { runners: { probe: { default: 'probe-a' } } }, 'probe'), 'probe-a');
    const noDefault: DebugToolsManifest = { ...SMALL, aliases: [{ alias: 'probe' }] };
    assert.equal(getDefaultToolIdForAlias(noDefault, undefined, 'probe'), 'probe-a');
  });

  it('probes an alias with its own command and the selected variant reference version', () => {
    const probe = buildAliasProbeTool(SMALL, { runners: { probe: { default: 'probe-a' } } }, 'probe');
    assert.equal(probe?.tool, 'probe');
    assert.equal(probe?.version, '1.0');
    assert.equal(probe?.['version-command'], 'probe --version');
    assert.equal(buildAliasProbeTool(SMALL, undefined, 'missing'), undefined);
  });

  it('maps runner names declared under `runners` on a tool', () => {
    assert.deepEqual(findDebugToolIdsForRunner(SMALL, 'vendor_flash'), ['flasher']);
    assert.deepEqual(resolveDebugToolSelectors(SMALL, ['vendor_flash']).ids, ['flasher']);
  });

  it('tells whether the panel can install a tool on each OS', () => {
    const tool = { os: { linux: {}, darwin: {} } };
    assert.equal(isDebugToolCompatible(tool, 'linux'), true);
    assert.equal(isDebugToolCompatible(tool, 'darwin'), true);
    assert.equal(isDebugToolCompatible(tool, 'win32'), false);
    assert.equal(isDebugToolCompatible({}, 'linux'), false, 'no os entry: not installable from the panel');
  });

  it('reads only a non-empty configured path', () => {
    assert.equal(getConfiguredDebugToolPath({ runners: { jlink: { path: '/opt/jlink' } } }, 'jlink'), '/opt/jlink');
    assert.equal(getConfiguredDebugToolPath({ runners: { jlink: { path: '' } } }, 'jlink'), undefined);
    assert.equal(getConfiguredDebugToolPath(undefined, 'jlink'), undefined);
  });
});

describe('SoC that needs a vendor OpenOCD', () => {
  const withDefault = (tool: string) => ({ runners: { openocd: { default: tool } } });
  const neededFor = (soc: string, defaultTool = 'openocd-zephyr') =>
    findAliasSocMismatch(SHIPPED, withDefault(defaultTool), 'openocd', soc)?.needed.tool;

  it('names the vendor OpenOCD of the SoC', () => {
    const needed: Record<string, string[]> = {
      'openocd-esp32': ['esp32', 'esp32s3', 'ESP32C6'],
      'openocd-modustoolbox': [
        'cy8c4149azi_s598', 'cy8c6247', 'cyble_416045_02', 'cyt4bfbche', 'cyw20829b0lkml', 'psc3m5fds2afq1', 'pse846gps2dbzc4a', 'xmc7200d_e272k8384',
      ],
      'openocd-ti': ['mspm0g3507', 'MSPM0L2228', 'mspm33c321a', 'am13e23019', 'am2434', 'cc2340r5', 'cc2755r10', 'cc3551e'],
    };
    for (const [tool, socs] of Object.entries(needed)) {
      for (const soc of socs) {
        assert.equal(neededFor(soc), tool, soc);
      }
    }
  });

  it('names none for the SoCs OpenOCD Zephyr debugs, also of these vendors', () => {
    for (const soc of ['cc1312r', 'cc2652r', 'cc3220sf', 'msp432p401r', 'ti_tm4c123gh6pm', 'am6254', 'xmc4500', 'stm32u385xx', 'nrf52840']) {
      assert.equal(neededFor(soc), undefined, soc);
    }
  });

  it('stays quiet when the default is the right one, or a custom build', () => {
    assert.equal(neededFor('esp32', 'openocd-esp32'), undefined);
    assert.equal(neededFor('esp32', 'openocd-custom'), undefined);
  });

  it('reports the default variant set instead, from env.yml or the manifest', () => {
    assert.equal(findAliasSocMismatch(SHIPPED, undefined, 'openocd', 'esp32')?.current.tool, 'openocd-zephyr');
    assert.equal(findAliasSocMismatch(SHIPPED, withDefault('openocd-xpack'), 'openocd', 'cy8c6247')?.current.tool, 'openocd-xpack');
  });
});
