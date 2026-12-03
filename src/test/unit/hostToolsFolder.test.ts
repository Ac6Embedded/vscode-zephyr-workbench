import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The vscode import of these modules resolves to the stub under
// src/test/unit/stubs (NODE_PATH), like the other unit tests.
import { getHostToolsInstallDirRealPath, getInternalDirRealPath } from '../../utils/utils';
import { buildDebugToolsInstallCommand } from '../../utils/installUtils';

// The host tools folder follows VSCODE_PORTABLE into a scratch folder, so
// nothing here depends on this machine.
describe('host tools folder', () => {
  let root: string;
  let savedPortable: string | undefined;
  const newDir = () => path.join(root, '.zephyr-workbench');
  const oldDir = () => path.join(root, '.zinstaller');
  /** A finished install: the installer writes its stamp last. */
  const finish = (dir: string) => {
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'zinstaller_version'), 'Script Version: 2.0\n');
  };

  beforeEach(() => {
    savedPortable = process.env.VSCODE_PORTABLE;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-host-tools-'));
    process.env.VSCODE_PORTABLE = root;
  });
  afterEach(() => {
    if (savedPortable === undefined) {
      delete process.env.VSCODE_PORTABLE;
    } else {
      process.env.VSCODE_PORTABLE = savedPortable;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('is .zephyr-workbench when nothing is installed', () => {
    assert.equal(getInternalDirRealPath(), newDir());
  });

  it('is .zephyr-workbench when that folder only holds the MCP and Devicetree Manager data', () => {
    fs.mkdirSync(path.join(newDir(), 'mcp'), { recursive: true });
    fs.mkdirSync(path.join(newDir(), 'devicetree-manager'), { recursive: true });
    assert.equal(getInternalDirRealPath(), newDir());
  });

  it('stays .zinstaller for host tools an earlier version installed, until a reinstall finishes', () => {
    finish(oldDir());
    assert.equal(getInternalDirRealPath(), oldDir());
    // A reinstall that started, or failed, has no stamp yet.
    fs.mkdirSync(path.join(newDir(), 'tools'), { recursive: true });
    assert.equal(getInternalDirRealPath(), oldDir());
    finish(newDir());
    assert.equal(getInternalDirRealPath(), newDir());
  });

  it('stays .zinstaller when it holds an unfinished install, as before', () => {
    fs.mkdirSync(path.join(oldDir(), 'tools'), { recursive: true });
    assert.equal(getInternalDirRealPath(), oldDir());
  });

  it('is .zephyr-workbench once .zinstaller is deleted', () => {
    finish(oldDir());
    finish(newDir());
    fs.rmSync(oldDir(), { recursive: true, force: true });
    assert.equal(getInternalDirRealPath(), newDir());
  });

  it('installs and reinstalls into .zephyr-workbench, whatever folder is in use', () => {
    finish(oldDir());
    assert.equal(getHostToolsInstallDirRealPath(), newDir());
  });

  it('installs debug tools into the folder in use', () => {
    finish(oldDir());
    const built = buildDebugToolsInstallCommand(path.join(root, 'scripts'), ['openocd'], { platform: 'linux' });
    assert.ok(built?.command.includes(` -D ${oldDir()} `), built?.command);
  });
});
