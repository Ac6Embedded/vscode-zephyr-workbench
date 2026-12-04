import { strict as assert } from 'assert';

import { waitForWestDebugServerReady, type ManagedServerProcess } from '../../debug/backends/serverProcess';
import { JLink } from '../../debug/runners/JLink';
import { Openocd } from '../../debug/runners/Openocd';
import { PyOCD } from '../../debug/runners/PyOCD';
import { STM32CubeProgrammer } from '../../debug/runners/STM32CubeProgrammer';
import { WestRunner } from '../../debug/runners/WestRunner';

// The line pyOCD prints when its GDB server is ready: "started" up to 0.39, "listening" from 0.40 on.
const STARTED_BEFORE_0_40 = 'I GDB server started on port 3333 (core 0) [gdbserver]';
const LISTENING_SINCE_0_40 = '0000123 I GDB server listening on port 3333 (core 0) [gdbserver]';
const STOPPED = '0009999 I GDB server on port 3333 stopped [gdbserver]';

describe('WestRunner server started patterns', () => {
  it('lists the patterns of a runner with a list, with one text, or with none', () => {
    assert.deepEqual(new PyOCD().serverStartedPatterns, ['GDB server started on port', 'GDB server listening on port']);
    assert.deepEqual(new Openocd().serverStartedPatterns, ['halted due to debug-request, current mode: Thread']);
    assert.deepEqual(new STM32CubeProgrammer().serverStartedPatterns, [], 'an empty text is no pattern');
    assert.deepEqual(new WestRunner().serverStartedPatterns, []);
  });

  it('gives cppdbg one pattern: alternatives for a list, a single text as it is', () => {
    const pyocd = new PyOCD().serverStartedRegex!;
    assert.equal(pyocd, 'GDB server started on port|GDB server listening on port');
    assert.ok(new RegExp(pyocd).test(STARTED_BEFORE_0_40));
    assert.ok(new RegExp(pyocd).test(LISTENING_SINCE_0_40));
    assert.ok(!new RegExp(pyocd).test(STOPPED));
    assert.equal(new Openocd().serverStartedRegex, 'halted due to debug-request, current mode: Thread');
    assert.equal(new STM32CubeProgrammer().serverStartedRegex, '', 'what launch.json got before');
    assert.equal(new WestRunner().serverStartedRegex, undefined);
  });
});

describe('waitForWestDebugServerReady with a list of patterns', () => {
  /** A server process whose output the test writes line by line. */
  function fakeProcess(tail = ''): ManagedServerProcess & { print(line: string): void } {
    const listeners = new Set<(line: string) => void>();
    return {
      child: undefined as never,
      exited: new Promise<number | null>(() => undefined),
      hasExited: () => false,
      outputTail: () => tail,
      onOutputLine: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      dispose: async () => undefined,
      print: line => listeners.forEach(listener => listener(line)),
    };
  }

  // The bind probe only starts after half the timeout and then polls every 500 ms; port 1 is never bound here.
  const wait = (proc: ManagedServerProcess, startedPatterns?: string[]) =>
    waitForWestDebugServerReady(proc, { port: 1, startedPatterns, timeoutMs: 300 });

  it('is ready on either wording of the pyOCD line', async () => {
    const patterns = new PyOCD().serverStartedPatterns;
    for (const line of [STARTED_BEFORE_0_40, LISTENING_SINCE_0_40]) {
      const proc = fakeProcess();
      const ready = wait(proc, patterns);
      proc.print(line);
      await ready;
    }
  });

  it('is ready when the line was printed before it started to wait', async () => {
    await wait(fakeProcess(`${LISTENING_SINCE_0_40}\n`), new PyOCD().serverStartedPatterns);
  });

  it('is not ready on a line that holds neither wording', async () => {
    const proc = fakeProcess();
    const ready = wait(proc, new PyOCD().serverStartedPatterns);
    proc.print(STOPPED);
    await assert.rejects(ready, /Timed out/);
  });

  it('still takes one pattern, and none', async () => {
    const proc = fakeProcess();
    const ready = wait(proc, ['Waiting for debugger connection...']);
    proc.print('Waiting for debugger connection...');
    await ready;
    await assert.rejects(wait(fakeProcess(LISTENING_SINCE_0_40), []), /Timed out/);
    await assert.rejects(wait(fakeProcess(LISTENING_SINCE_0_40)), /Timed out/);
  });
});

describe('JLink server started pattern', () => {
  // What JLinkGDBServerCL V9.54 prints without -silent. With no probe or target it ends after the banner or the failure.
  const BANNER = '-----GDB Server start settings-----';
  const FAILURES = ['Connecting to J-Link failed. Connected correctly?', 'Could not connect to J-Link.', 'Could not connect to target.', 'ERROR: Could not connect to target.'];
  const CONNECTED = 'Connected to target';

  it('is not satisfied by the settings banner, the progress lines or the failure lines', () => {
    const jlink = new JLink();
    for (const line of [BANNER, 'Connecting to J-Link...', 'Listening on TCP/IP port 3333', 'Connecting to target...', ...FAILURES]) {
      assert.ok(!jlink.serverStartedPatterns.some(pattern => line.includes(pattern)), line);
      assert.ok(!new RegExp(jlink.serverStartedRegex!).test(line), line);
    }
  });

  it('is satisfied once the server has reached the target', () => {
    const jlink = new JLink();
    assert.deepEqual(jlink.serverStartedPatterns, [CONNECTED]);
    assert.ok(new RegExp(jlink.serverStartedRegex!).test(CONNECTED));
  });
});

describe('JLink debug server messages', () => {
  const FLAG = '--tool-opt=-nosilent';

  it('asks for the server messages in the debug args, not in the flash args', () => {
    const jlink = new JLink();
    assert.ok(jlink.getWestDebugArgs('build/primary').split(' ').includes(FLAG));
    assert.ok(!jlink.getWestFlashArgs('build/primary').includes('-nosilent'));
  });

  it('strips the flag on read, so it never reaches userArgs or doubles on save', () => {
    const first = new JLink();
    const saved = first.getWestDebugArgs('build/primary');
    const second = new JLink();
    second.loadArgs(saved);
    assert.equal(second.userArgs, '');
    assert.equal(second.getWestDebugArgs('build/primary'), saved);
  });

  it('keeps a flag of the user next to it', () => {
    const jlink = new JLink();
    jlink.loadArgs(`${jlink.getWestDebugArgs('build/primary')} --tool-opt=-nogui`);
    assert.equal(jlink.userArgs, '--tool-opt=-nogui');
    assert.equal(jlink.getWestDebugArgs('build/primary').split(FLAG).length, 2, 'the flag appears once');
  });
});
