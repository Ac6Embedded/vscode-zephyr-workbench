// The "Automatic" toolchain of the Add Application wizard: which GNU toolchain
// a board needs, what is done with the global SDKs found, which SDK version is
// installed, how an Xtensa SoC's toolchain name is read from Kconfig, and the
// settings an application gets while its SDK is still being installed.

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { GlobalZephyrSdkInstallation, ZephyrSdkInstallation } from '../../models/ToolchainInstallations';
import { ZephyrBoard } from '../../models/ZephyrBoard';
import type { WestWorkspace } from '../../models/WestWorkspace';
import { buildDefaultApplicationSettings } from '../../providers/ZephyrTaskProvider';
import { getManagedVenvWestPath } from '../../utils/installUtils';
import {
  automaticGnuToolchains, chooseAutomaticSdk, findBoardGnuToolchains, findSocToolchainName, isAutomaticToolchainValue,
  parseSocKconfig, pickSdkVersionToInstall, planAutomaticSdk, resolveSocToolchainName,
} from '../../utils/zephyr/automaticSdk';
import { refreshGlobalSdkDetection } from '../../utils/zephyr/globalSdkService';
import { planGlobalSdkInstall } from '../../utils/zephyr/toolchainInstall';

const ESP32_KCONFIG = `
config SOC_SERIES
	default "esp32" if SOC_SERIES_ESP32

config SOC_TOOLCHAIN_NAME
	string
	default "espressif_esp32" if SOC_SERIES_ESP32
`;

const INTEL_ACE_KCONFIG = `
config SOC_TOOLCHAIN_NAME
	string
	default "intel_ace15_mtpm" if SOC_ACE15_MTPM
	default "intel_ace30_ptl" if SOC_ACE30

config SOC
	default "ace15_mtpm" if SOC_ACE15_MTPM
	default "ace30" if SOC_ACE30
`;

// The SoC name differs from its symbol: only `config SOC` links them.
const INTEL_CAVS_KCONFIG = `
config SOC
	default "cavs25" if SOC_CAVSV25

config SOC_TOOLCHAIN_NAME
	default "intel_tgl_adsp" if SOC_CAVSV25
`;

// The toolchain belongs to one CPU cluster of the SoC.
const IMX8M_KCONFIG = `
config SOC_MIMX8ML8_ADSP
	bool
	select SOC_SERIES_IMX8M

config SOC_TOOLCHAIN_NAME
	string
	default "nxp_imx8m_adsp" if SOC_MIMX8ML8_ADSP
`;

// The toolchain is set for the series the SoC selects.
const MT8XXX_KCONFIG = `
config SOC_MT8195
	bool
	select SOC_SERIES_MT8195

config SOC_TOOLCHAIN_NAME
	default "mtk_mt8195_adsp" if SOC_SERIES_MT8195
`;

// One default for several SoCs.
const IMXRT7XX_KCONFIG = `
config SOC_TOOLCHAIN_NAME
	string
	default "nxp_rt700_hifi4" if SOC_MIMXRT798S_HIFI4
	default "nxp_rt700_hifi1" if SOC_MIMXRT798S_HIFI1 || SOC_MIMXRT758S_HIFI1 || SOC_MIMXRT735S_HIFI1
`;

describe('utils/zephyr/automaticSdk', () => {
  it('recognizes the wizard value of the Automatic entry only', () => {
    assert.equal(isAutomaticToolchainValue('automatic'), true);
    assert.equal(isAutomaticToolchainValue('global'), false);
    assert.equal(isAutomaticToolchainValue(undefined), false);
  });

  describe('automaticGnuToolchains', () => {
    it('maps the board arch to the SDK toolchain package', () => {
      assert.deepEqual(automaticGnuToolchains('arm'), ['arm-zephyr-eabi']);
      assert.deepEqual(automaticGnuToolchains('arm64'), ['aarch64-zephyr-elf']);
      assert.deepEqual(automaticGnuToolchains('riscv'), ['riscv64-zephyr-elf']);
      assert.deepEqual(automaticGnuToolchains('x86'), ['x86_64-zephyr-elf']);
      assert.deepEqual(automaticGnuToolchains('arc'), ['arc-zephyr-elf']);
      assert.deepEqual(automaticGnuToolchains('openrisc'), ['or1k-zephyr-elf']);
    });

    it('takes the ARCv3 toolchain when the defconfig of the board says so', () => {
      const boardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automaticSdk-arc-'));
      const board = (name: string, defconfig?: string) => {
        fs.writeFileSync(path.join(boardDir, `${name}.yaml`), `identifier: ${name}\narch: arc\n`);
        if (defconfig !== undefined) {
          fs.writeFileSync(path.join(boardDir, `${name}_defconfig`), defconfig);
        }
        return new ZephyrBoard(vscode.Uri.file(path.join(boardDir, `${name}.yaml`)));
      };
      try {
        assert.deepEqual(findBoardGnuToolchains('/zephyr', board('hs6x', 'CONFIG_SMP=y\nCONFIG_ISA_ARCV3=y\n')), ['arc64-zephyr-elf']);
        assert.deepEqual(findBoardGnuToolchains('/zephyr', board('hs', '# CONFIG_ISA_ARCV3=y\nCONFIG_SMP=y\n')), ['arc-zephyr-elf']);
        assert.deepEqual(findBoardGnuToolchains('/zephyr', board('em')), ['arc-zephyr-elf']);
      } finally {
        fs.rmSync(boardDir, { recursive: true, force: true });
      }
    });

    it('needs no GNU toolchain for posix, which builds with the host compiler', () => {
      assert.deepEqual(automaticGnuToolchains('posix'), []);
    });

    it('names the Xtensa toolchain after the SoC toolchain name, and cannot tell without it', () => {
      assert.deepEqual(automaticGnuToolchains('xtensa', 'espressif_esp32'), ['xtensa-espressif_esp32_zephyr-elf']);
      assert.equal(automaticGnuToolchains('xtensa'), undefined);
    });

    it('cannot tell for a board with no arch, such as a hand-typed custom board', () => {
      assert.equal(automaticGnuToolchains(undefined), undefined);
      assert.equal(automaticGnuToolchains(''), undefined);
    });
  });

  describe('planAutomaticSdk', () => {
    it('installs an SDK when no compatible global SDK is found', () => {
      assert.deepEqual(planAutomaticSdk(['arm-zephyr-eabi'], undefined), { kind: 'install' });
      assert.deepEqual(planAutomaticSdk([], undefined), { kind: 'install' });
    });

    it('downloads nothing when the compatible SDK has the toolchain', () => {
      assert.deepEqual(planAutomaticSdk(['arm-zephyr-eabi'], ['arm-zephyr-eabi', 'riscv64-zephyr-elf']), { kind: 'ready' });
      assert.deepEqual(planAutomaticSdk([], []), { kind: 'ready' });
    });

    it('adds only the missing toolchain to the compatible SDK', () => {
      assert.deepEqual(
        planAutomaticSdk(['arm-zephyr-eabi'], ['riscv64-zephyr-elf']),
        { kind: 'add-toolchains', toolchains: ['arm-zephyr-eabi'] },
      );
    });
  });

  describe('pickSdkVersionToInstall', () => {
    const matrix = ['1.0.1', '1.0.0', '0.17.4', '0.17.0', '0.16.8'];
    const statusOf = (compatible: string[]) => (version: string) => compatible.includes(version) ? 'compatible' as const : 'incompatible' as const;

    it('takes the version the Zephyr tree recommends', () => {
      assert.equal(pickSdkVersionToInstall('0.17.0', matrix, statusOf([])), '0.17.0');
      assert.equal(pickSdkVersionToInstall('v1.0.1', matrix, statusOf([])), '1.0.1');
    });

    it('takes the newest compatible version of the matrix for a tree older than 3.6', () => {
      assert.equal(pickSdkVersionToInstall(undefined, ['0.16.8', '0.17.4', '0.17.0'], statusOf(['0.16.8', '0.17.0'])), '0.17.0');
    });

    it('finds none when no version of the matrix is compatible', () => {
      assert.equal(pickSdkVersionToInstall(undefined, matrix, statusOf([])), undefined);
    });
  });

  describe('Xtensa SoC toolchain name', () => {
    it('reads the default set for the SoC series', () => {
      assert.equal(resolveSocToolchainName(parseSocKconfig([ESP32_KCONFIG]), 'esp32', 'procpu'), 'espressif_esp32');
    });

    it('reads the default set for the SoC symbol', () => {
      const kconfig = parseSocKconfig([INTEL_ACE_KCONFIG]);
      assert.equal(resolveSocToolchainName(kconfig, 'ace15_mtpm'), 'intel_ace15_mtpm');
      assert.equal(resolveSocToolchainName(kconfig, 'ace30'), 'intel_ace30_ptl');
    });

    it('finds the SoC symbol through the config SOC default when the names differ', () => {
      assert.equal(resolveSocToolchainName(parseSocKconfig([INTEL_CAVS_KCONFIG]), 'cavs25'), 'intel_tgl_adsp');
    });

    it('prefers the default of the CPU cluster', () => {
      assert.equal(resolveSocToolchainName(parseSocKconfig([IMX8M_KCONFIG]), 'mimx8ml8', 'adsp'), 'nxp_imx8m_adsp');
    });

    it('follows the series the SoC selects', () => {
      assert.equal(resolveSocToolchainName(parseSocKconfig([MT8XXX_KCONFIG]), 'mt8195'), 'mtk_mt8195_adsp');
    });

    it('reads a default set for several SoCs at once', () => {
      const kconfig = parseSocKconfig([IMXRT7XX_KCONFIG]);
      assert.equal(resolveSocToolchainName(kconfig, 'mimxrt758s', 'hifi1'), 'nxp_rt700_hifi1');
      assert.equal(resolveSocToolchainName(kconfig, 'mimxrt798s', 'hifi4'), 'nxp_rt700_hifi4');
    });

    it('finds nothing for an unknown SoC, or no SoC', () => {
      const kconfig = parseSocKconfig([ESP32_KCONFIG, INTEL_ACE_KCONFIG]);
      assert.equal(resolveSocToolchainName(kconfig, 'esp32c3'), undefined);
      assert.equal(resolveSocToolchainName(kconfig, ''), undefined);
    });

    it('reads the Kconfig files of the Zephyr soc folder for a board', () => {
      const zephyrBase = fs.mkdtempSync(path.join(os.tmpdir(), 'automaticSdk-zephyr-'));
      try {
        const socDir = path.join(zephyrBase, 'soc', 'espressif', 'esp32');
        fs.mkdirSync(socDir, { recursive: true });
        fs.writeFileSync(path.join(socDir, 'Kconfig.soc'), ESP32_KCONFIG);
        fs.writeFileSync(path.join(socDir, 'soc.c'), 'default "wrong" if SOC_SERIES_ESP32');
        const board = ZephyrBoard.fromIdentifier('esp32_devkitc/esp32/procpu');
        assert.equal(findSocToolchainName(zephyrBase, board), 'espressif_esp32');
        assert.equal(findSocToolchainName(zephyrBase, ZephyrBoard.fromIdentifier('some_board')), undefined);

        // A board.yml describing several boards gives each its own SoC.
        const boardDir = path.join(zephyrBase, 'boards', 'adafruit', 'feather_esp32s2');
        fs.mkdirSync(boardDir, { recursive: true });
        fs.writeFileSync(path.join(boardDir, 'board.yml'), [
          'boards:',
          '- name: other_board',
          '  socs:',
          '  - name: esp32c3',
          '- name: adafruit_feather_esp32s2',
          '  socs:',
          '  - name: esp32',
        ].join('\n'));
        const boardYaml = path.join(boardDir, 'adafruit_feather_esp32s2_B.yaml');
        fs.writeFileSync(boardYaml, 'identifier: adafruit_feather_esp32s2@B\narch: xtensa\n');
        const multiBoard = new ZephyrBoard(vscode.Uri.file(boardYaml));
        assert.equal(multiBoard.getSocName(), 'esp32');
        assert.equal(findSocToolchainName(zephyrBase, multiBoard), 'espressif_esp32');
      } finally {
        fs.rmSync(zephyrBase, { recursive: true, force: true });
      }
    });
  });

  describe('a global SDK being installed', () => {
    let home: string;
    const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ZEPHYR_SDK_INSTALL_DIR: process.env.ZEPHYR_SDK_INSTALL_DIR };

    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'automaticSdk-home-'));
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      delete process.env.ZEPHYR_SDK_INSTALL_DIR;
    });

    afterEach(async () => {
      // Detect again with the fake SDKs gone, so no other test sees them.
      fs.rmSync(home, { recursive: true, force: true });
      await refreshGlobalSdkDetection();
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });

    it('is installed with west sdk install into the base when no SDK of its version is found', async () => {
      const plan = await planGlobalSdkInstall({
        version: '98.0.0', installBase: home, sdkType: 'minimal', toolchains: ['arm'], llvm: false, hostTools: false,
      });
      assert.equal(plan.existingPath, undefined);
      assert.equal(plan.sdkPath, path.join(home, 'zephyr-sdk-98.0.0'));
      assert.deepEqual(plan.westOptions, {
        version: '98.0.0', installBase: home, gnuToolchains: ['arm-zephyr-eabi'], noGnuToolchains: false, llvm: false, noHostTools: true,
      });
    });

    it('keeps the host tools of the Add Toolchain install, and installs no GNU toolchain for posix', async () => {
      const full = await planGlobalSdkInstall({
        version: '98.0.0', installBase: home, sdkType: 'full', toolchains: [], llvm: true, hostTools: true,
      });
      assert.equal(full.westOptions.noHostTools, false);
      assert.equal(full.westOptions.gnuToolchains, undefined);
      const posix = await planGlobalSdkInstall({
        version: '98.0.0', installBase: home, sdkType: 'minimal', toolchains: [], llvm: false, hostTools: false,
      });
      assert.equal(posix.westOptions.noGnuToolchains, true);
    });

    it('reuses the global SDK of the same version through its setup script', async function () {
      if (process.platform === 'win32') {
        this.skip();
      }
      const sdkRoot = path.join(home, 'zephyr-sdk-98.0.0');
      fs.mkdirSync(path.join(sdkRoot, 'cmake'), { recursive: true });
      fs.writeFileSync(path.join(sdkRoot, 'sdk_version'), '98.0.0\n');
      fs.writeFileSync(path.join(sdkRoot, 'sdk_gnu_toolchains'), 'arm-zephyr-eabi\n');
      fs.writeFileSync(path.join(sdkRoot, 'cmake', 'Zephyr-sdkConfig.cmake'), '');
      const registry = path.join(home, '.cmake', 'packages', 'Zephyr-sdk');
      fs.mkdirSync(registry, { recursive: true });
      fs.writeFileSync(path.join(registry, 'automatic-test'), path.join(sdkRoot, 'cmake'));

      const plan = await planGlobalSdkInstall({
        version: '98.0.0', installBase: path.join(home, 'elsewhere'), sdkType: 'minimal', toolchains: ['riscv64-zephyr-elf'], llvm: false, hostTools: false,
      });
      assert.equal(plan.existingPath, sdkRoot);
      assert.equal(plan.sdkPath, sdkRoot);
      assert.deepEqual(plan.components.setupGnuToolchains, ['riscv64-zephyr-elf']);
    });

    it('stores the application as global, or with the path of the SDK, and has no compiler yet', () => {
      const uri = vscode.Uri.file(path.join(home, 'zephyr-sdk-98.0.0'));
      const pending = { version: '98.0.0', gnuToolchainIds: ['arm-zephyr-eabi'] };
      for (const [sdk, stored] of [
        [new GlobalZephyrSdkInstallation(uri, pending), 'global'],
        [new ZephyrSdkInstallation(uri, pending), uri.fsPath],
      ] as const) {
        assert.equal(sdk.version, '98.0.0');
        assert.equal(sdk.getCompilerPath('arm'), '');
        assert.equal(sdk.hasLlvmToolchain(), false);
        const settings = buildDefaultApplicationSettings(
          { uri: vscode.Uri.file(path.join(home, 'app')), name: 'app', index: 0 },
          { rootUri: vscode.Uri.file(path.join(home, 'west')) } as WestWorkspace,
          ZephyrBoard.fromIdentifier('nucleo_u385rg_q'),
          sdk,
          { toolchainVariant: 'zephyr', pathMode: 'absolute' },
          false,
        );
        assert.equal(settings.values.toolchain, 'zephyr');
        assert.equal(settings.values.sdk, stored);
      }
    });
  });

  // CMake makes the final pick for an application set to 'global': the newest SDK
  // the Zephyr tree accepts. Whatever Automatic prepares must be what the build uses.
  describe('the SDK an application is created with', () => {
    const vscodeStub = require('vscode') as Record<string, unknown>;
    const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ZEPHYR_SDK_INSTALL_DIR: process.env.ZEPHYR_SDK_INSTALL_DIR };
    let savedUri: unknown;
    let home: string;

    beforeEach(() => {
      home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'automaticSdk-choice-')));
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      delete process.env.ZEPHYR_SDK_INSTALL_DIR;
      // Reading the env script setting checks `scope instanceof vscode.Uri`, which needs a class.
      savedUri = vscodeStub.Uri;
      vscodeStub.Uri = class FakeUri {
        constructor(readonly fsPath: string) {}
        static file(fsPath: string) { return new FakeUri(fsPath); }
        static joinPath(base: FakeUri, ...parts: string[]) { return new FakeUri(path.join(base.fsPath, ...parts)); }
      };
      // west is there, so an SDK can be installed.
      const west = getManagedVenvWestPath(path.join(home, '.zephyr-workbench', '.venv'));
      fs.mkdirSync(path.dirname(west), { recursive: true });
      fs.writeFileSync(west, '');
    });

    afterEach(async () => {
      fs.rmSync(home, { recursive: true, force: true });
      await refreshGlobalSdkDetection();
      vscodeStub.Uri = savedUri;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });

    function addSdk(version: string, toolchains: string[], base = home): string {
      const root = path.join(base, `zephyr-sdk-${version}`);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'sdk_version'), `${version}\n`);
      fs.writeFileSync(path.join(root, 'sdk_toolchains'), '');
      toolchains.forEach(toolchain => fs.mkdirSync(path.join(root, toolchain)));
      return root;
    }

    /** Automatic's choice for an Arm board, with a Zephyr tree of this version. */
    async function choose(zephyr: { version: string; recommended?: string; minimum?: string }) {
      const zephyrBase = path.join(home, `zephyr-${zephyr.version}`);
      const [major, minor, patch] = zephyr.version.split('.');
      fs.mkdirSync(path.join(zephyrBase, 'cmake', 'modules'), { recursive: true });
      fs.writeFileSync(path.join(zephyrBase, 'VERSION'), `VERSION_MAJOR = ${major}\nVERSION_MINOR = ${minor}\nPATCHLEVEL = ${patch}\n`);
      if (zephyr.recommended) {
        fs.writeFileSync(path.join(zephyrBase, 'SDK_VERSION'), `${zephyr.recommended}\n`);
      }
      if (zephyr.minimum) {
        fs.writeFileSync(path.join(zephyrBase, 'cmake', 'modules', 'FindHostTools.cmake'), `find_package(Zephyr-sdk ${zephyr.minimum})\n`);
      }
      const choice = await chooseAutomaticSdk(
        { name: 'west', kernelUri: vscode.Uri.file(zephyrBase) } as WestWorkspace,
        { identifier: 'nucleo_f401re', arch: 'arm' } as ZephyrBoard,
      );
      assert.ok(choice);
      return {
        stored: choice.toolchain instanceof GlobalZephyrSdkInstallation ? 'global' : choice.toolchain.rootUri.fsPath,
        version: choice.toolchain.version,
        install: choice.install && (choice.install.plan.existingPath ? 'add' : 'new'),
      };
    }
    const ZEPHYR_3_7 = { version: '3.7.0', recommended: '0.16.8', minimum: '0.16' };
    const ZEPHYR_4_3 = { version: '4.3.0', recommended: '0.17.4', minimum: '0.16' };

    it('is the global one when no other SDK is there, or only ones the build cannot take', async () => {
      assert.deepEqual(await choose(ZEPHYR_4_3), { stored: 'global', version: '0.17.4', install: 'new' });
      addSdk('0.16.8', []);
      addSdk('1.0.1', ['arm-zephyr-eabi']);
      // The older SDK is compatible: it is completed. A build asking for 0.16 refuses SDK 1.x.
      assert.deepEqual(await choose(ZEPHYR_4_3), { stored: 'global', version: '0.16.8', install: 'add' });
    });

    it('is a path when the build would take a newer SDK the matrix rules out', async () => {
      addSdk('0.17.4', ['riscv64-zephyr-elf']);
      assert.deepEqual(await choose(ZEPHYR_3_7), { stored: path.join(home, 'zephyr-sdk-0.16.8'), version: '0.16.8', install: 'new' });
      const compatible = addSdk('0.16.8', ['arm-zephyr-eabi']);
      assert.deepEqual(await choose(ZEPHYR_3_7), { stored: compatible, version: '0.16.8', install: undefined });
    });

    it('is a path when another SDK has the same version, or the tree declares no minimum', async () => {
      const first = addSdk('0.17.4', ['arm-zephyr-eabi']);
      assert.equal((await choose({ version: '4.3.0', recommended: '0.17.4' })).stored, 'global');
      addSdk('1.0.1', []);
      assert.equal((await choose({ version: '4.3.0', recommended: '0.17.4' })).stored, first);
      fs.rmSync(path.join(home, 'zephyr-sdk-1.0.1'), { recursive: true });
      addSdk('0.17.4', ['arm-zephyr-eabi'], path.join(home, 'bin'));
      assert.notEqual((await choose(ZEPHYR_4_3)).stored, 'global');
    });

    it('is global with ZEPHYR_SDK_INSTALL_DIR only when the variable names that SDK', async () => {
      const older = addSdk('0.16.8', ['arm-zephyr-eabi']);
      const newer = addSdk('0.17.4', ['arm-zephyr-eabi']);
      process.env.ZEPHYR_SDK_INSTALL_DIR = `${newer}${path.sep}`;
      assert.equal((await choose(ZEPHYR_4_3)).stored, 'global');
      process.env.ZEPHYR_SDK_INSTALL_DIR = older;
      assert.equal((await choose(ZEPHYR_4_3)).stored, newer);
    });

    it('completes a toolchain an interrupted install left half unpacked', async () => {
      const sdk = addSdk('0.17.4', ['arm-zephyr-eabi']);
      assert.equal((await choose(ZEPHYR_4_3)).install, undefined);
      fs.writeFileSync(path.join(sdk, 'toolchain_linux-x86_64_arm-zephyr-eabi.tar.xz'), '');
      assert.equal((await choose(ZEPHYR_4_3)).install, 'add');
    });
  });
});
