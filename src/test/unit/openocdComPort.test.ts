import { strict as assert } from 'assert';
import * as vscode from 'vscode';
import { confirmOpenocdComPort } from '../../utils/debugTools/openocdComPort';

describe('OpenOCD COM port in west debugserver arguments (#95)', () => {
  const base = 'debugserver --build-dir "path with spaces/primary" --runner openocd --gdb-port 3333';
  const bad = '-c "adapter serial COM18"';
  const config = (debugServerArgs: string): vscode.DebugConfiguration => ({
    type: 'cppdbg', request: 'launch', name: 'Zephyr Workbench Debug [primary]', debugServerArgs,
  });
  const original = Object.getOwnPropertyDescriptor(vscode.window, 'showWarningMessage');
  let warnings: number;
  let accept: boolean;

  beforeEach(() => {
    warnings = 0;
    accept = true;
    Object.assign(vscode.window, {
      showWarningMessage: async (message: string, options: vscode.MessageOptions, action: string) => {
        warnings++;
        assert.match(message, /CMake cache/);
        assert.equal(options.modal, true);
        assert.match(options.detail ?? '', /-c "adapter serial COM18"/);
        assert.equal(action, 'Remove for This Launch');
        return accept ? action : undefined;
      },
    });
  });

  afterEach(() => {
    if (original) {
      Object.defineProperty(vscode.window, 'showWarningMessage', original);
    } else {
      Reflect.deleteProperty(vscode.window, 'showWarningMessage');
    }
  });

  it('removes just the invalid pair after confirmation and keeps quoted arguments', async () => {
    const extra = '--cmd-pre-init "source {a b/gdb.cfg}"';
    const launch = config(base + ' ' + bad + ' ' + extra);
    assert.equal(await confirmOpenocdComPort(launch), true);
    assert.equal(launch.debugServerArgs, base + ' ' + extra);
    assert.equal(await confirmOpenocdComPort(launch), true);
    assert.equal(warnings, 1);
  });

  it('cancels without changing arguments when the dialog is dismissed', async () => {
    accept = false;
    const launch = config(base + ' ' + bad);
    assert.equal(await confirmOpenocdComPort(launch), false);
    assert.equal(launch.debugServerArgs, base + ' ' + bad);
    assert.equal(warnings, 1);
  });

  it('handles a repeated selector once and leaves trailing arguments alone', async () => {
    const tail = ' -- ' + bad;
    const launch = config(base + ' ' + bad + ' -c "adapter serial com9"' + tail);
    assert.equal(await confirmOpenocdComPort(launch), true);
    assert.equal(warnings, 1);
    assert.equal(launch.debugServerArgs, base + tail);
  });

  it('handles the short runner flag and a quoted runner name', async () => {
    const args = 'debugserver -r "openocd" --build-dir "example folder"';
    const launch = config(args + ' ' + bad);
    assert.equal(await confirmOpenocdComPort(launch), true);
    assert.equal(launch.debugServerArgs, args);
    assert.equal(warnings, 1);
  });

  it('leaves other runners, valid cache paths and actual OpenOCD commands alone', async () => {
    for (const args of [
      'openocd ' + bad,
      'flash --runner openocd ' + bad,
      'debugserver --runner pyocd ' + bad,
      base + ' -- ' + bad,
      base + ' -c "C:/cache folder/CMakeCache.txt"',
      base + ' --cmd-pre-init "adapter serial COM18"',
      base + ' --dev-id 00112233',
      base + ' -c "adapter serial ABC123"',
      base + ' -c',
    ]) {
      const launch = config(args);
      assert.equal(await confirmOpenocdComPort(launch), true);
      assert.equal(launch.debugServerArgs, args);
    }
    assert.equal(warnings, 0);
  });
});
