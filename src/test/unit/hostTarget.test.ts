import { strict as assert } from 'assert';

import { getHostTarget, HostTarget } from '../../utils/hostTarget';

describe('getHostTarget', () => {
  it('names the supported hosts as the manifests do', () => {
    const hosts: Array<[NodeJS.Platform, string, HostTarget]> = [
      ['linux', 'x64', { os: 'linux', arch: 'x86_64' }],
      ['linux', 'arm64', { os: 'linux', arch: 'aarch64' }],
      ['win32', 'x64', { os: 'windows', arch: 'x86_64' }],
      ['win32', 'arm64', { os: 'windows', arch: 'aarch64' }],
      ['darwin', 'x64', { os: 'darwin', arch: 'x86_64' }],
      ['darwin', 'arm64', { os: 'darwin', arch: 'aarch64' }],
    ];

    for (const [platform, arch, expected] of hosts) {
      assert.deepEqual(getHostTarget(platform, arch), expected, `${platform} ${arch}`);
    }
  });

  it('knows no host for a 32-bit or unknown system', () => {
    assert.equal(getHostTarget('linux', 'arm'), undefined);
    assert.equal(getHostTarget('linux', 'ia32'), undefined);
    assert.equal(getHostTarget('freebsd', 'x64'), undefined);
  });

  it('defaults to the machine it runs on', () => {
    assert.deepEqual(getHostTarget(), getHostTarget(process.platform, process.arch));
  });
});
