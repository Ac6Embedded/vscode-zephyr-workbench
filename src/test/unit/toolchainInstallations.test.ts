import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as vscode from 'vscode';

import { ZephyrSdkInstallation } from '../../models/ToolchainInstallations';

describe('ZephyrSdkInstallation', () => {
  let sdkRoot: string;

  before(() => {
    sdkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-sdk-'));
    fs.writeFileSync(path.join(sdkRoot, 'sdk_version'), '1.0.1');
    fs.writeFileSync(path.join(sdkRoot, 'sdk_gnu_toolchains'), 'arm-zephyr-eabi\n');
    fs.mkdirSync(path.join(sdkRoot, 'gnu'));
  });

  after(() => {
    fs.rmSync(sdkRoot, { recursive: true, force: true });
  });

  describe('getDebuggerPath', () => {
    it('returns the gdb path for a known arch', () => {
      const sdk = new ZephyrSdkInstallation(vscode.Uri.file(sdkRoot));
      const ext = process.platform === 'win32' ? '.exe' : '';
      assert.equal(
        sdk.getDebuggerPath('arm'),
        path.join('${config:zephyr-workbench.sdk}', 'gnu', 'arm-zephyr-eabi', 'bin', `arm-zephyr-eabi-gdb${ext}`),
      );
    });

    it('returns an empty path instead of throwing when the arch is missing', () => {
      // Out-of-tree boards defined only by board.yml have no twister yaml, so
      // ZephyrBoard.arch stays undefined.
      const sdk = new ZephyrSdkInstallation(vscode.Uri.file(sdkRoot));
      assert.equal(sdk.getDebuggerPath(undefined as unknown as string), '');
      assert.equal(sdk.getDebuggerPath(''), '');
    });

    it('uses the SDK name of the OpenRISC toolchain', () => {
      const sdk = new ZephyrSdkInstallation(vscode.Uri.file(sdkRoot));
      assert.match(sdk.getDebuggerPath('openrisc'), /or1k-zephyr-elf-gdb/);
    });
  });

  describe('toolchains on disk', () => {
    /** An SDK whose toolchains and setup script archives are `entries`: names ending in / are folders. */
    function sdkWith(toolchainsFile: string, entries: string[]): ZephyrSdkInstallation {
      const root = fs.mkdtempSync(path.join(sdkRoot, 'case-'));
      fs.writeFileSync(path.join(root, 'sdk_version'), '1.0.1');
      fs.writeFileSync(path.join(root, toolchainsFile), '');
      for (const entry of entries) {
        const target = path.join(root, ...entry.split('/'));
        if (entry.endsWith('/')) {
          fs.mkdirSync(target, { recursive: true });
        } else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, '');
        }
      }
      return new ZephyrSdkInstallation(vscode.Uri.file(root));
    }
    const installed = (sdk: ZephyrSdkInstallation) => sdk.getInstalledGnuToolchains().map(toolchain => toolchain.name);
    const incomplete = (sdk: ZephyrSdkInstallation) => sdk.getIncompleteToolchains().map(toolchain => toolchain.name);

    it('lists the Xtensa toolchains too, whose names have an underscore', () => {
      const sdk = sdkWith('sdk_gnu_toolchains', ['gnu/arm-zephyr-eabi/', 'gnu/xtensa-espressif_esp32_zephyr-elf/', 'gnu/other/']);
      assert.deepEqual(installed(sdk), ['arm-zephyr-eabi', 'xtensa-espressif_esp32_zephyr-elf']);
    });

    it('leaves out a toolchain whose archive the setup script has not deleted yet', () => {
      const sdk = sdkWith('sdk_gnu_toolchains', [
        'gnu/arc-zephyr-elf/', 'gnu/arc64-zephyr-elf/', 'gnu/toolchain_gnu_linux-x86_64_arc64-zephyr-elf.tar.xz',
        'gnu/xtensa-espressif_esp32_zephyr-elf/', 'gnu/toolchain_gnu_windows-x86_64_xtensa-espressif_esp32_zephyr-elf.7z',
        'gnu/toolchain_gnu_macos-aarch64_riscv64-zephyr-elf.tar.xz',
      ]);
      assert.deepEqual(installed(sdk), ['arc-zephyr-elf']);
      assert.deepEqual(incomplete(sdk).sort(), ['arc64-zephyr-elf', 'riscv64-zephyr-elf', 'xtensa-espressif_esp32_zephyr-elf']);
    });

    it('does the same in an SDK older than 1.0, whose toolchains are at its root', () => {
      const sdk = sdkWith('sdk_toolchains', ['arm-zephyr-eabi/', 'riscv64-zephyr-elf/', 'toolchain_linux-aarch64_arm-zephyr-eabi.tar.xz']);
      assert.deepEqual(installed(sdk), ['riscv64-zephyr-elf']);
      const [arm] = sdk.getIncompleteToolchains();
      assert.equal(arm.toolchainPath, path.join(sdk.rootUri.fsPath, 'arm-zephyr-eabi'));
      assert.equal(arm.archivePath, path.join(sdk.rootUri.fsPath, 'toolchain_linux-aarch64_arm-zephyr-eabi.tar.xz'));
    });

    it('knows an LLVM toolchain left half unpacked', () => {
      const sdk = sdkWith('sdk_gnu_toolchains', ['gnu/arm-zephyr-eabi/', 'llvm/', 'toolchain_llvm_linux-x86_64.tar.xz']);
      assert.deepEqual(installed(sdk), ['arm-zephyr-eabi']);
      assert.deepEqual(sdk.getIncompleteToolchains(), [{
        name: 'llvm',
        toolchainPath: path.join(sdk.rootUri.fsPath, 'llvm'),
        archivePath: path.join(sdk.rootUri.fsPath, 'toolchain_llvm_linux-x86_64.tar.xz'),
      }]);
    });
  });
});
