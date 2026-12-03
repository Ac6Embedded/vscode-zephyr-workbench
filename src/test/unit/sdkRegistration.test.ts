import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { registerZephyrSDK, unregisterZephyrSDK } from '../../utils/zephyr/sdkUtils';
import { normalizeSdkPathKey } from '../../utils/zephyr/sdkPathKey';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const vscodeStub = require('vscode');

/** Runs `body` as if on `platform`, which decides how SDK paths are compared. */
async function onPlatform(platform: NodeJS.Platform, body: () => Promise<void> | void): Promise<void> {
  const saved = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    await body();
  } finally {
    Object.defineProperty(process, 'platform', saved);
  }
}

describe('SDK registration in listSDKs', () => {
  let savedGetConfiguration: unknown;
  let stored: string[] | undefined;
  let writes: string[][];

  before(() => {
    savedGetConfiguration = vscodeStub.workspace.getConfiguration;
    vscodeStub.workspace.getConfiguration = () => ({
      get: (_key: string) => stored,
      update: async (_key: string, value: string[]) => { writes.push(value); stored = value; },
    });
  });
  after(() => {
    vscodeStub.workspace.getConfiguration = savedGetConfiguration;
  });
  beforeEach(() => {
    stored = [];
    writes = [];
  });

  describe('on a case-insensitive platform (Windows)', () => {
    it('removes an SDK imported with an upper-case drive letter when the view gives it in lower case', async () => {
      await onPlatform('win32', async () => {
        stored = ['C:\\sdk\\zephyr-sdk-1.0.1', 'C:\\other\\zephyr-sdk-0.17.0'];
        await unregisterZephyrSDK('c:\\sdk\\zephyr-sdk-1.0.1');
        assert.deepEqual(stored, ['C:\\other\\zephyr-sdk-0.17.0']);
      });
    });

    it('refuses to register an SDK that is already registered under another spelling', async () => {
      await onPlatform('win32', async () => {
        stored = ['C:\\sdk\\zephyr-sdk-1.0.1'];
        await assert.rejects(registerZephyrSDK('c:\\sdk\\zephyr-sdk-1.0.1'), /already registered/);
        assert.deepEqual(writes, []);
      });
    });

    it('removes every entry of the folder, so a duplicate does not keep the SDK listed', async () => {
      await onPlatform('win32', async () => {
        stored = ['C:\\sdk\\zephyr-sdk-1.0.1', 'c:\\sdk\\zephyr-sdk-1.0.1', 'D:\\keep'];
        await unregisterZephyrSDK('C:\\sdk\\zephyr-sdk-1.0.1');
        assert.deepEqual(stored, ['D:\\keep']);
      });
    });
  });

  describe('on a case-sensitive platform (Linux)', () => {
    it('keeps two spellings that differ only by case apart', async () => {
      await onPlatform('linux', async () => {
        stored = ['/opt/Sdk'];
        await registerZephyrSDK('/opt/sdk');
        assert.deepEqual(stored, ['/opt/Sdk', '/opt/sdk']);
        await assert.rejects(unregisterZephyrSDK('/opt/SDK'), /not found/);
      });
    });
  });

  describe('on every platform', () => {
    it('registers a new SDK and removes it again', async () => {
      await registerZephyrSDK('/opt/zephyr-sdk-1.0.1');
      assert.deepEqual(stored, ['/opt/zephyr-sdk-1.0.1']);
      await unregisterZephyrSDK('/opt/zephyr-sdk-1.0.1');
      assert.deepEqual(stored, []);
    });

    it('still refuses an exact duplicate, and reports an unknown SDK', async () => {
      stored = ['/opt/zephyr-sdk-1.0.1'];
      await assert.rejects(registerZephyrSDK('/opt/zephyr-sdk-1.0.1'), /already registered/);
      await assert.rejects(unregisterZephyrSDK('/opt/unknown'), /This SDK \[\/opt\/unknown\] is not found/);
      assert.deepEqual(writes, []);
    });

    it('treats a folder reached through a symlink as the same SDK', function () {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zw-sdk-reg-'));
      try {
        const real = path.join(root, 'zephyr-sdk-1.0.1');
        const link = path.join(root, 'link');
        fs.mkdirSync(real);
        try {
          fs.symlinkSync(real, link, 'dir');
        } catch {
          this.skip();
        }
        assert.equal(normalizeSdkPathKey(link), normalizeSdkPathKey(real));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('ignores entries that are not text, as a hand-edited setting may hold them', async () => {
      stored = [42 as unknown as string, '/opt/zephyr-sdk-1.0.1'];
      await unregisterZephyrSDK('/opt/zephyr-sdk-1.0.1');
      assert.deepEqual(stored, [42]);
    });
  });
});
