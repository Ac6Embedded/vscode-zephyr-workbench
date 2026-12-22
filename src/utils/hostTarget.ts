// The computer the workbench runs on, named as in its manifests (tools.yml).
// This is the one place that maps Node's platform and architecture: code that
// depends on both goes through it, so that a new host is added here, and a unit
// test can ask for any host on any machine.

export type HostOs = 'linux' | 'windows' | 'darwin';
export type HostArch = 'x86_64' | 'aarch64';

export interface HostTarget {
  os: HostOs;
  arch: HostArch;
}

const HOST_OS: Partial<Record<NodeJS.Platform, HostOs>> = {
  linux: 'linux',
  win32: 'windows',
  darwin: 'darwin',
};

const HOST_ARCH: Record<string, HostArch | undefined> = {
  x64: 'x86_64',
  arm64: 'aarch64',
};

/** The host, or undefined for one the workbench does not support, such as 32-bit Arm. */
export function getHostTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): HostTarget | undefined {
  const hostOs = HOST_OS[platform];
  const hostArch = HOST_ARCH[arch];
  return hostOs && hostArch ? { os: hostOs, arch: hostArch } : undefined;
}
