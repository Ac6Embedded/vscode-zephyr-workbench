// The warning of the Debug Manager for a SoC whose OpenOCD is not the default
// one (Ac6Embedded/vscode-zephyr-workbench#267): which SoC a build is for, and
// the text shown with the shipped manifest.

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
// debugUtils first: loading a runner module first runs into an import cycle.
import { getBuildSocName } from '../../utils/debugTools/debugUtils';
import { getOpenocdSelectionInfo } from '../../utils/debugTools/debugToolSelectionUtils';
import { ZephyrBoard } from '../../models/ZephyrBoard';
import { DebugFixture, makeDebugFixture } from './debugTestFixture';
import { FakeUri, tempDir, writeFile } from './appTestWorkspace';

describe('OpenOCD warning for the SoC of a build', () => {
  const savedPortable = process.env.VSCODE_PORTABLE;
  let f: DebugFixture;

  beforeEach(() => {
    f = makeDebugFixture();
    // No env.yml, so the default OpenOCD is the one of the manifest.
    process.env.VSCODE_PORTABLE = tempDir('zw-portable-');
  });
  afterEach(() => {
    if (savedPortable === undefined) {
      delete process.env.VSCODE_PORTABLE;
    } else {
      process.env.VSCODE_PORTABLE = savedPortable;
    }
    f.restore();
  });

  /** A board folder with one twister file per target, and the board of its first target. */
  function board(vendor: string, name: string, socs: string[], targets: string[]): ZephyrBoard {
    const dir = path.join(f.root, 'boards', vendor, name);
    writeFile(path.join(dir, 'board.yml'), `board:\n  name: ${name}\n  vendor: ${vendor}\n  socs:\n${socs.map(soc => `    - name: ${soc}\n`).join('')}`);
    const files = targets.map(target => writeFile(path.join(dir, `${target.replace(/\//g, '_')}.yaml`), `identifier: ${target}\nname: ${name}\narch: arm\n`));
    return new ZephyrBoard(FakeUri.file(files[0]) as never);
  }

  function soc(target: ZephyrBoard | undefined, configured?: string): string | undefined {
    const app = f.app();
    const buildConfig = app.getBuildConfiguration('primary')!;
    const dotConfig = path.join(buildConfig.getBuildDir(app), 'zephyr', '.config');
    fs.rmSync(dotConfig, { force: true });
    if (configured) {
      writeFile(dotConfig, `CONFIG_SOC_SERIES="series"\nCONFIG_SOC="${configured}"\n`);
    }
    return getBuildSocName(app, buildConfig, target);
  }

  const warning = (name: string | undefined) =>
    getOpenocdSelectionInfo({ zephyrSdkVersion: '1.0.1' }, FakeUri.file(process.cwd()) as never, name).warning;

  it('is about the SoC, whoever makes the board', () => {
    const m5stack = board('m5stack', 'm5stack_cores3', ['esp32s3'], ['m5stack_cores3']);
    assert.equal(soc(m5stack), 'esp32s3');
    assert.equal(
      warning(soc(m5stack)),
      'This board usually needs OpenOCD ESP32, but the default OpenOCD is OpenOCD Zephyr. You can change it in Install Runners.',
    );
    assert.equal(warning(soc(board('infineon', 'xmc45_relax_kit', ['xmc4500'], ['xmc45_relax_kit']))), undefined);
  });

  it('is about the SoC of the target, on a board that has several', () => {
    const socs = ['am6232', 'mspm0l1105'];
    assert.equal(soc(board('beagle', 'pocketbeagle_2', socs, ['pocketbeagle_2/am6232/m4'])), 'am6232');
    assert.equal(soc(board('beagle', 'pocketbeagle_2', socs, ['pocketbeagle_2/mspm0l1105'])), 'mspm0l1105');
    assert.equal(warning('am6232'), undefined);
    assert.match(warning('mspm0l1105') ?? '', /needs OpenOCD TI,/);
  });

  it('is about the SoC the build was configured for, whatever board file was found', () => {
    // A target with a revision has no twister file of its own: the board is the one of another target.
    const other = board('beagle', 'pocketbeagle_2', ['am6232', 'mspm0l1105'], ['pocketbeagle_2/am6232/m4']);
    assert.equal(soc(other, 'mspm0l1105'), 'mspm0l1105');
  });

  it('shows nothing without a SoC, or with an SDK that brings its own OpenOCD', () => {
    assert.equal(soc(undefined), undefined);
    assert.equal(warning(undefined), undefined);
    assert.equal(getOpenocdSelectionInfo({ zephyrSdkVersion: '0.17.4' }, FakeUri.file(process.cwd()) as never, 'esp32').warning, undefined);
  });
});
