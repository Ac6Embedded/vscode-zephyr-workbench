import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  CMAKE_SETTING_KEYS,
  composeCmakeSettingsScript,
  getCmakeSettingsFilePath,
  settingsSetInWestArgs,
  withoutCmakeSettings,
} from '../../utils/zephyr/cmakeSettingsFile';
import { prepareWestBuildExecution, writeCmakeSettingsFile } from '../../utils/zephyr/westBuildExecution';
import { WEST_BUILD_STATE_FORMAT_VERSION, writeWestBuildState } from '../../utils/zephyr/westBuildState';

describe('cmakeSettingsFile', () => {
  describe('withoutCmakeSettings', () => {
    it('drops the four settings and keeps the rest', () => {
      const env = {
        BOARD: 'nucleo_f429zi', EXTRA_CONF_FILE: ['a.conf'], EXTRA_DTC_OVERLAY_FILE: ['a.overlay'],
        EXTRA_ZEPHYR_MODULES: ['/m'], SHIELD: ['x'], SNIPPETS: ['s'],
      };
      assert.deepEqual(withoutCmakeSettings(env), { BOARD: 'nucleo_f429zi', SNIPPETS: ['s'] });
      assert.deepEqual(Object.keys(env).length, 6, 'the input is not changed');
    });
  });

  describe('getCmakeSettingsFilePath', () => {
    it('puts the file next to the build folder, which a pristine build empties', () => {
      assert.equal(getCmakeSettingsFilePath(path.join('/ws', 'app', 'build', 'primary')),
        path.join('/ws', 'app', 'build', '.zephyr-workbench', 'primary.cmake'));
    });
  });

  describe('composeCmakeSettingsScript', () => {
    it('writes each list as one cache entry, and an empty one for an empty list', () => {
      const script = composeCmakeSettingsScript({
        EXTRA_CONF_FILE: ['C:\\ws\\a b.conf', '/ws/c.conf'],
        EXTRA_DTC_OVERLAY_FILE: [],
        EXTRA_ZEPHYR_MODULES: '',
        SHIELD: ['x_nucleo_iks01a3'],
      });
      const lines = script.trim().split('\n').filter(line => !line.startsWith('#'));
      assert.deepEqual(lines, [
        'set(EXTRA_CONF_FILE [[C:/ws/a b.conf;/ws/c.conf]] CACHE STRING "" FORCE)',
        'set(EXTRA_DTC_OVERLAY_FILE [[]] CACHE STRING "" FORCE)',
        'set(EXTRA_ZEPHYR_MODULES [[]] CACHE STRING "" FORCE)',
        'set(SHIELD [[x_nucleo_iks01a3]] CACHE STRING "" FORCE)',
      ]);
    });

    it('leaves out an unset shield, which a pristine rebuild clears', () => {
      assert.doesNotMatch(composeCmakeSettingsScript({ SHIELD: [] }), /SHIELD/);
    });

    it('takes any character as it is, picking a bracket the value does not close', () => {
      const script = composeCmakeSettingsScript({ EXTRA_CONF_FILE: ['/ws/"$%!;&]].conf', '/ws/end]'] });
      assert.match(script, /set\(EXTRA_CONF_FILE \[=\[\/ws\/"\$%!;&\]\]\.conf;\/ws\/end\]\]=\] CACHE/);
    });

    it('leaves out the settings the user sets in the west arguments', () => {
      const script = composeCmakeSettingsScript({ EXTRA_CONF_FILE: ['a.conf'], SHIELD: ['x'] }, new Set(['EXTRA_CONF_FILE']));
      assert.doesNotMatch(script, /EXTRA_CONF_FILE/);
      assert.match(script, /set\(SHIELD/);
    });
  });

  describe('settingsSetInWestArgs', () => {
    it('finds west options and -D flags, with or without a type or a space', () => {
      assert.deepEqual([...settingsSetInWestArgs('--extra-conf a.conf --shield=x', '')].sort(), ['EXTRA_CONF_FILE', 'SHIELD']);
      assert.deepEqual([...settingsSetInWestArgs('', '-DEXTRA_DTC_OVERLAY_FILE:STRING=a.overlay -D EXTRA_ZEPHYR_MODULES=/m')].sort(),
        ['EXTRA_DTC_OVERLAY_FILE', 'EXTRA_ZEPHYR_MODULES']);
    });

    it('ignores other flags and image-scoped names', () => {
      assert.equal(settingsSetInWestArgs('--pristine always', '-DCONF_FILE=a.conf -Dapp_EXTRA_CONF_FILE=b.conf').size, 0);
    });
  });
});

describe('prepareWestBuildExecution with the settings file', () => {
  let root: string;
  let app: any;
  let workspace: any;
  let config: any;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-cmake-settings-'));
    app = {
      appRootPath: path.join(root, 'app'),
      appWorkspaceFolder: undefined,
      venvPath: '',
      zephyrSdkPath: undefined,
      getToolchainEnv: () => ({}),
    };
    workspace = { buildEnv: { ZEPHYR_BASE: '/ws/zephyr' } };
    config = {
      name: 'primary',
      boardIdentifier: 'nucleo_f429zi',
      sysbuild: 'true',
      westArgs: '',
      westFlagsD: [],
      envVars: {
        EXTRA_CONF_FILE: ['/ws/app/ble.conf'], EXTRA_DTC_OVERLAY_FILE: ['/ws/app/a.overlay'],
        EXTRA_ZEPHYR_MODULES: [], SHIELD: [], SNIPPETS: [],
      },
    };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const prepare = (pristine: 'never' | 'always' = 'never') =>
    prepareWestBuildExecution(app, workspace, config, { pristine, shellKind: 'bash' });

  it('passes the settings with -C, never in the environment, with or without sysbuild', () => {
    for (const sysbuild of ['true', 'false']) {
      config.sysbuild = sysbuild;
      const execution = prepare();
      const settingsPath = getCmakeSettingsFilePath(execution.buildDirPath);
      assert.ok(execution.command.endsWith(` -- -C "${settingsPath}"`), execution.command);
      assert.equal(execution.cmakeSettingsFile?.path, settingsPath);
      assert.match(execution.cmakeSettingsFile!.content, /set\(EXTRA_CONF_FILE \[\[\/ws\/app\/ble\.conf\]\]/);
      for (const key of CMAKE_SETTING_KEYS) {
        assert.equal(execution.env[key], undefined, `${key} with sysbuild ${sysbuild}`);
      }
    }
  });

  it('writes nothing and passes no -C when CMake does not run', () => {
    const first = prepare();
    fs.mkdirSync(first.buildDirPath, { recursive: true });
    fs.writeFileSync(path.join(first.buildDirPath, 'CMakeCache.txt'), '');
    writeWestBuildState(first.buildDirPath, first.buildState);
    const second = prepare();
    assert.equal(second.needsConfigure, false);
    assert.equal(second.cmakeSettingsFile, undefined);
    assert.doesNotMatch(second.command, / -C /);
  });

  it('re-runs CMake, without a pristine build, for a build folder of an older version', () => {
    const first = prepare();
    fs.mkdirSync(first.buildDirPath, { recursive: true });
    fs.writeFileSync(path.join(first.buildDirPath, 'CMakeCache.txt'), '');
    const { formatVersion, ...olderState } = first.buildState;
    assert.equal(formatVersion, WEST_BUILD_STATE_FORMAT_VERSION);
    writeWestBuildState(first.buildDirPath, olderState);
    const second = prepare();
    assert.equal(second.needsConfigure, true);
    assert.match(second.command, /--pristine never --cmake /);
  });

  it('lets a -D flag of the user win over the setting', () => {
    config.westFlagsD = ['EXTRA_CONF_FILE=mine.conf'];
    const execution = prepare();
    assert.doesNotMatch(execution.cmakeSettingsFile!.content, /EXTRA_CONF_FILE/);
    assert.match(execution.cmakeSettingsFile!.content, /EXTRA_DTC_OVERLAY_FILE/);
  });

  it('writes the file where the command reads it', () => {
    const execution = prepare('always');
    writeCmakeSettingsFile(execution.cmakeSettingsFile!);
    assert.equal(fs.readFileSync(execution.cmakeSettingsFile!.path, 'utf8'), execution.cmakeSettingsFile!.content);
  });
});
