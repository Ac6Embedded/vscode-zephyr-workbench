import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import yaml from 'yaml';
import {
  buildAliasProbeTool,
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

  // env.py puts the `auto-detect` folders on the PATH, where `west flash` looks
  // for STM32CubeProgrammer (Ac6Embedded/vscode-zephyr-workbench#269).
  describe('STM32CubeProgrammer of STM32CubeCLT', () => {
    const patterns = (tool: string, list: 'auto-detect' | 'explicit-detect') =>
      SHIPPED.debug_tools!.find(entry => entry.tool === tool)![list] as Record<string, string[]>;
    const programmer = patterns('stm32cubeprogrammer', 'auto-detect');
    const isOfCubeClt = (pattern: string) => /\/(\*|STM32CubeCLT_\*)\/STM32CubeProgrammer\/bin$/.test(pattern);

    it('is listed for every folder where the Debug Tools panel finds STM32CubeCLT, after the standalone ones', () => {
      for (const [platform, folders] of Object.entries(patterns('stm32cubeclt', 'explicit-detect'))) {
        const listed = programmer[platform].filter(isOfCubeClt);
        assert.deepEqual(listed.map(pattern => pattern.split('/').slice(0, -3).join('/')), folders.map(pattern => path.posix.dirname(pattern)), platform);
        assert.deepEqual(programmer[platform].slice(-listed.length), listed, platform);
      }
    });

    it('is found in the folder the Linux installer writes, as case-sensitive as env.py', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-cubeclt-')).split(path.sep).join('/');
      const bin = `${home}/st/stm32cubeclt_1.23.0/STM32CubeProgrammer/bin`;
      fs.mkdirSync(bin, { recursive: true });
      const { sync: globSync } = require('glob');
      const found = programmer.linux
        .filter(pattern => isOfCubeClt(pattern) && pattern.startsWith('${HOME}/'))
        .flatMap(pattern => globSync(pattern.replace('${HOME}', home), { nocase: false }) as string[]);
      assert.deepEqual(found.map(match => match.split(path.sep).join('/')), [bin]);
    });
  });
});
