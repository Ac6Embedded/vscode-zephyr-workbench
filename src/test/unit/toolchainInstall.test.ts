// The toolchain install and removal functions the Add Toolchain wizard, the
// Toolchains view and the agent tools share. The view commands show exactly
// the messages these return and report the progress these send, so the texts
// and their order are pinned here. Nothing is downloaded: the download hook
// refuses every URL, which stops a run right where its first download starts.

import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ZephyrSdkInstallation } from '../../models/ToolchainInstallations';
import { getManagedVenvWestPath } from '../../utils/installUtils';
import { refreshGlobalSdkDetection } from '../../utils/zephyr/globalSdkService';
import {
  addGnuToolchainsToSdk, globalSdkComponents, installSdkToLocation, installStandaloneRustToolchain, planGlobalSdkInstall,
  planRustLlvm, runGlobalSdkInstall, rustCToolchainLinkError, sdkLlvmUrl, ToolchainInstallContext,
} from '../../utils/zephyr/toolchainInstall';
import { WestSdkInstallError } from '../../utils/zephyr/westSdkRunner';
import { deleteArmGnuToolchainFiles, deleteRustToolchainFiles, deleteZephyrSdkFiles } from '../../utils/zephyr/toolchainRemoval';
import { getSdkHostTarget } from '../../utils/zephyr/sdkUtils';
import { buildLlvmDownloadUrl, getLlvmTopLevelDirName } from '../../utils/zephyr/rustToolchainUtils';

const vscodeStub = require('vscode') as Record<string, any>;

type Lists = Record<string, unknown[]>;

/** Settings held in memory: zephyr-workbench.listSDKs and friends. */
function useSettings(): { lists: Lists; writes: string[] } {
  const state = { lists: {} as Lists, writes: [] as string[] };
  let saved: unknown;
  beforeEach(() => {
    state.lists = {};
    state.writes = [];
    saved = vscodeStub.workspace.getConfiguration;
    vscodeStub.workspace.getConfiguration = () => ({
      get: (key: string, fallback?: unknown) => (key in state.lists ? JSON.parse(JSON.stringify(state.lists[key])) : fallback),
      update: async (key: string, value: unknown[]) => {
        state.lists[key] = JSON.parse(JSON.stringify(value));
        state.writes.push(key);
      },
    });
  });
  afterEach(() => {
    vscodeStub.workspace.getConfiguration = saved;
  });
  return state;
}

function tempDir(name: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `zw-${name}-`)));
}

/** An install context that records everything and refuses every download. */
function recordingContext(events: string[]): ToolchainInstallContext {
  return {
    context: {} as ToolchainInstallContext['context'],
    reporter: {
      report: value => events.push(`report ${value.message ?? ''}${value.increment !== undefined ? ` +${value.increment}` : ''}`),
      warn: message => events.push(`warn ${message}`),
    },
    token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
    hooks: {
      beforeDownload: url => {
        events.push(`download ${url}`);
        throw new Error('no network in unit tests');
      },
    },
    cleanupDownloads: async () => { events.push('cleanup'); },
    removeFolder: async dir => {
      events.push(`remove ${dir}`);
      fs.rmSync(dir, { recursive: true, force: true });
    },
    withRegistration: async work => {
      events.push('register');
      return work();
    },
  };
}

describe('utils/zephyr/toolchainInstall', () => {
  it('keeps the messages the wizard shows for a bad Rust C toolchain link', () => {
    assert.equal(rustCToolchainLinkError(undefined, '/x'), 'Missing linked C toolchain, please select a Zephyr SDK or ARM GNU toolchain.');
    assert.equal(rustCToolchainLinkError('zephyr-sdk', '/no/such/sdk'), 'The linked Zephyr SDK is not valid: /no/such/sdk');
    assert.equal(rustCToolchainLinkError('gnuarmemb', '/no/such/gnu'), 'The linked Arm GNU toolchain is not valid: /no/such/gnu');
    assert.equal(rustCToolchainLinkError('iar', '/x'), 'Unknown linked C toolchain type: iar');
    const sdk = tempDir('sdk');
    fs.writeFileSync(path.join(sdk, 'sdk_version'), '0.17.4\n');
    assert.equal(rustCToolchainLinkError('zephyr-sdk', sdk), undefined);
  });

  it('plans the host LLVM as the wizard did: the version is required, a copy already there is reused', () => {
    assert.deepEqual(planRustLlvm('/dest', undefined), { error: 'Missing LLVM version, please choose the LLVM release to download.' });
    const url = buildLlvmDownloadUrl('20.1.8');
    if (!url) {
      assert.deepEqual(planRustLlvm('/dest', '20.1.8'), { error: 'LLVM download is not supported on this platform; select a local LLVM instead.' });
      return;
    }
    const dest = tempDir('llvm');
    const plan = planRustLlvm(dest, '20.1.8');
    assert.deepEqual(plan, { kind: 'download', llvmRoot: path.join(dest, getLlvmTopLevelDirName('20.1.8')!), url, destDir: dest });
    // A libclang in the expected folder means an earlier import extracted it.
    const libDir = path.join(dest, getLlvmTopLevelDirName('20.1.8')!, process.platform === 'win32' ? 'bin' : 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(libDir, process.platform === 'win32' ? 'libclang.dll' : process.platform === 'darwin' ? 'libclang.dylib' : 'libclang.so'), '');
    assert.equal((planRustLlvm(dest, '20.1.8') as { kind: string }).kind, 'reuse');
  });

  it('maps global SDK components exactly as the global install command did', () => {
    assert.deepEqual(globalSdkComponents('full', ['arm']), { gnuToolchains: undefined, noGnuToolchains: false, setupGnuToolchains: ['all'] });
    assert.deepEqual(globalSdkComponents('minimal', ['arm', 'riscv64']), {
      gnuToolchains: ['arm-zephyr-eabi', 'riscv64-zephyr-elf'], noGnuToolchains: false, setupGnuToolchains: ['arm-zephyr-eabi', 'riscv64-zephyr-elf'],
    });
    assert.deepEqual(globalSdkComponents('minimal', []), { gnuToolchains: [], noGnuToolchains: true, setupGnuToolchains: [] });
  });

  it('offers SDK LLVM only from 1.0', () => {
    if (!getSdkHostTarget()) {
      return;
    }
    assert.match(sdkLlvmUrl('1.0.0') ?? '', /\/v1\.0\.0\/toolchain_llvm_/);
    assert.equal(sdkLlvmUrl('0.17.4'), undefined);
  });

  it('starts an SDK install with the progress the notification always showed', async () => {
    if (!getSdkHostTarget()) {
      return;
    }
    const events: string[] = [];
    const parent = tempDir('sdk-parent');
    await assert.rejects(installSdkToLocation(recordingContext(events), {
      sdkType: 'minimal', sdkVersion: '0.17.4', toolchains: ['arm'], parentPath: parent,
    }), /no network/);
    assert.match(events[0], /^report Download https:\/\/github\.com\/zephyrproject-rtos\/sdk-ng\/releases\/download\/v0\.17\.4\/zephyr-sdk-0\.17\.4_.*_minimal\..* \+0$/);
    assert.match(events[1], /^download /);
    // Nothing was registered, and the download folder is left to the caller.
    assert.ok(!events.includes('register') && !events.includes('cleanup'));
  });

  it('deletes a partial standalone Rust install, staging folder included, and names the archive that failed', async () => {
    const events: string[] = [];
    const parent = tempDir('rust');
    const installPath = path.join(parent, 'rust-1.87.0');
    fs.mkdirSync(installPath);
    const track = { currentUrl: '' };
    await assert.rejects(installStandaloneRustToolchain(recordingContext(events), {
      version: '1.87.0', targets: ['thumbv7em-none-eabi'], hostTriple: 'x86_64-unknown-linux-gnu', parentPath: parent,
      installPath, cToolchainType: 'zephyr-sdk', cToolchainPath: '/sdk', llvmRoot: '/llvm',
    }, track), /no network/);
    assert.equal(track.currentUrl, 'https://static.rust-lang.org/dist/rustc-1.87.0-x86_64-unknown-linux-gnu.tar.xz');
    assert.deepEqual(events.filter(event => event.startsWith('remove ')), [
      `remove ${installPath}`,
      `remove ${path.join(installPath, '.zw-rust-staging')}`,
    ]);
    assert.ok(!fs.existsSync(installPath));
    assert.ok(!events.includes('register'));
  });
});

describe('utils/zephyr/toolchainRemoval', () => {
  const settings = useSettings();

  // A deletion detects global SDKs again and cleans the CMake package
  // registry: both only ever see an empty temporary home here.
  let savedHome: string | undefined;
  let savedUri: unknown;
  before(() => {
    savedHome = process.env.HOME;
    process.env.HOME = tempDir('home');
    savedUri = vscodeStub.Uri;
    vscodeStub.Uri = class FakeUri {
      constructor(readonly fsPath: string) {}
      static file(fsPath: string) { return new FakeUri(fsPath); }
      static joinPath(base: FakeUri, ...parts: string[]) { return new FakeUri(path.join(base.fsPath, ...parts)); }
    };
  });
  after(() => {
    process.env.HOME = savedHome;
    vscodeStub.Uri = savedUri;
  });

  it('deletes a registered SDK as the view did: unregister, then the folder, then the registry', async () => {
    const sdk = tempDir('sdk-del');
    settings.lists.listSDKs = [sdk, '/other/sdk'];
    const order: string[] = [];
    const result = await deleteZephyrSdkFiles(sdk, {
      unregister: true,
      remove: dir => {
        order.push(`remove after ${settings.writes.join(',') || 'nothing'}`);
        fs.rmSync(dir, { recursive: true, force: true });
        return 'removed';
      },
    });
    assert.deepEqual(order, ['remove after listSDKs']);
    assert.deepEqual(settings.lists.listSDKs, ['/other/sdk']);
    assert.equal(result.removal, 'removed');
    assert.equal(typeof result.registryEntriesRemoved, 'number');
  });

  it('goes on with the registry cleanup after a failed folder deletion only when asked to', async () => {
    const reported: unknown[] = [];
    const failing = () => { throw new Error('in use'); };
    const result = await deleteZephyrSdkFiles('/no/such/sdk', { unregister: false, remove: failing, onRemoveError: error => reported.push(error) });
    assert.equal(reported.length, 1);
    assert.equal(result.removal, undefined);
    await assert.rejects(deleteZephyrSdkFiles('/no/such/sdk', { unregister: false, remove: failing }), /in use/);
  });

  it('unregisters an Arm GNU Toolchain before deleting its folder', async () => {
    const folder = tempDir('arm');
    settings.lists.listArmGnuToolchains = [{ toolchainPath: folder, targetTriple: 'arm-none-eabi' }];
    let listAtRemoval: unknown;
    await deleteArmGnuToolchainFiles(folder, { remove: dir => { listAtRemoval = settings.lists.listArmGnuToolchains; fs.rmSync(dir, { recursive: true }); } });
    assert.deepEqual(listAtRemoval, []);
    assert.ok(!fs.existsSync(folder));
  });

  it('deletes the folder of a standalone Rust toolchain, then unregisters it', async () => {
    const folder = tempDir('rust-del');
    settings.lists.listRustToolchains = [{ toolchainPath: folder, llvmPath: '/llvm' }];
    const result = await deleteRustToolchainFiles(folder, undefined, {
      remove: dir => { fs.rmSync(dir, { recursive: true }); return 'removed'; },
      warn: () => assert.fail('no warning expected'),
    });
    assert.deepEqual(result, { method: 'folder', removal: 'removed', unregistered: true });
    assert.deepEqual(settings.lists.listRustToolchains, []);
  });

  it('looks the registration up right when it unregisters, and skips that step when it is gone', async () => {
    const stored = (key: string, folder: string) =>
      (settings.lists[key] as Array<{ toolchainPath: string }> | undefined)?.find(entry => entry.toolchainPath === folder)?.toolchainPath;
    // The view removes a Rust registration while the folder is being deleted:
    // the lookup comes after the deletion, so it sees that.
    const rust = tempDir('rust-gone');
    settings.lists.listRustToolchains = [{ toolchainPath: rust }];
    const rustResult = await deleteRustToolchainFiles(rust, undefined, {
      remove: dir => { settings.lists.listRustToolchains = []; fs.rmSync(dir, { recursive: true }); return 'removed'; },
      warn: () => assert.fail('no warning expected'),
      unregister: () => stored('listRustToolchains', rust),
    });
    assert.deepEqual(rustResult, { method: 'folder', removal: 'removed', unregistered: false });
    assert.ok(!fs.existsSync(rust));

    const arm = tempDir('arm-gone');
    settings.lists.listArmGnuToolchains = [{ toolchainPath: '/other/arm' }];
    const armResult = await deleteArmGnuToolchainFiles(arm, {
      remove: dir => { fs.rmSync(dir, { recursive: true }); return 'removed'; },
      unregister: () => stored('listArmGnuToolchains', arm),
    });
    assert.deepEqual(armResult, { removal: 'removed', unregistered: false });
    assert.ok(!fs.existsSync(arm));
    assert.deepEqual(settings.lists.listArmGnuToolchains, [{ toolchainPath: '/other/arm' }]);

    const sdk = tempDir('sdk-gone');
    settings.lists.listSDKs = [];
    const sdkResult = await deleteZephyrSdkFiles(sdk, { unregister: () => undefined, remove: dir => fs.rmSync(dir, { recursive: true }) });
    assert.equal(sdkResult.unregistered, false);
    assert.ok(!fs.existsSync(sdk));
    assert.deepEqual(settings.writes, []);

    // The view passes no lookup: a registration already gone still fails the
    // deletion before anything is deleted, as it always did.
    const kept = tempDir('arm-view');
    await assert.rejects(deleteArmGnuToolchainFiles(kept, { remove: dir => fs.rmSync(dir, { recursive: true }) }), /is not found/);
    assert.ok(fs.existsSync(kept));
    fs.rmSync(kept, { recursive: true });
  });
});

// west and the setup script of the SDK are replaced by scripts that leave files the
// way they do: west unpacks the SDK in a temporary folder, the setup script unpacks a
// toolchain next to its archive, which it deletes last, and skips a folder that exists.
describe('an interrupted global SDK install', function () {
  this.timeout(25000);
  const ARM = 'arm-zephyr-eabi';
  const RISCV = 'riscv64-zephyr-elf';
  const VERSION = '98.0.0';
  const archiveOf = (toolchain: string) => `toolchain_gnu_linux-x86_64_${toolchain}.tar.xz`;
  const SETUP_SCRIPT = `#!/bin/sh
cd "$(dirname "$0")"
while [ $# -gt 0 ]; do
  case $1 in
    -c) mkdir -p "$HOME/.cmake/packages/Zephyr-sdk"; echo "$PWD/cmake" > "$HOME/.cmake/packages/Zephyr-sdk/test";;
    -t) shift
      if [ ! -d "gnu/$1" ]; then
        echo "Installing '$1'"
        echo archive > "gnu/toolchain_gnu_linux-x86_64_$1.tar.xz"
        mkdir "gnu/$1"
        [ "$FAIL_AT" = "$1" ] && exit 21
        [ "$STOP_AT" = "$1" ] && { echo "at $1"; sleep 30; }
        echo complete > "gnu/$1/content"
        rm "gnu/toolchain_gnu_linux-x86_64_$1.tar.xz"
      fi;;
  esac
  shift
done
`;
  // Called as: west sdk install --version <version> -b <base> -t <toolchain>... -H
  const WEST_SCRIPT = `#!/bin/sh
sdk="$6/zephyr-sdk-$4"
mkdir "$6/tmpnew12345"
echo archive > "$6/tmpnew12345/zephyr-sdk-$4_linux-x86_64_minimal.tar.xz"
[ "$STOP_AT" = download ] && { echo "at download"; sleep 30; }
cp -r "$HOME/template" "$sdk"
rm -r "$6/tmpnew12345"
"$sdk/setup.sh" -c
shift 7
for toolchain in "$@"; do
  [ "$toolchain" = -H ] || "$sdk/setup.sh" -t "$toolchain" || exit 1
done
`;

  const savedEnv = { HOME: process.env.HOME, ZEPHYR_SDK_INSTALL_DIR: process.env.ZEPHYR_SDK_INSTALL_DIR };
  let savedUri: any;
  let home: string;
  let sdkRoot: string;
  let output: string;

  before(function () {
    if (process.platform === 'win32') {
      this.skip();
    }
  });

  beforeEach(() => {
    home = tempDir('interrupted');
    process.env.HOME = home;
    delete process.env.ZEPHYR_SDK_INSTALL_DIR;
    savedUri = vscodeStub.Uri;
    vscodeStub.Uri = class FakeUri {
      constructor(readonly fsPath: string) {}
      static file(fsPath: string) { return new FakeUri(fsPath); }
      static joinPath(base: FakeUri, ...parts: string[]) { return new FakeUri(path.join(base.fsPath, ...parts)); }
    };
    sdkRoot = path.join(home, `zephyr-sdk-${VERSION}`);
    output = '';
    const template = path.join(home, 'template');
    fs.mkdirSync(path.join(template, 'gnu'), { recursive: true });
    fs.mkdirSync(path.join(template, 'cmake'));
    fs.writeFileSync(path.join(template, 'sdk_version'), `${VERSION}\n`);
    fs.writeFileSync(path.join(template, 'sdk_gnu_toolchains'), `${ARM}\n${RISCV}\n`);
    fs.writeFileSync(path.join(template, 'setup.sh'), SETUP_SCRIPT, { mode: 0o755 });
    const west = getManagedVenvWestPath(path.join(home, '.zephyr-workbench', '.venv'));
    fs.mkdirSync(path.dirname(west), { recursive: true });
    fs.writeFileSync(west, WEST_SCRIPT, { mode: 0o755 });
  });

  afterEach(async () => {
    fs.rmSync(home, { recursive: true, force: true });
    await refreshGlobalSdkDetection();
    vscodeStub.Uri = savedUri;
    delete process.env.FAIL_AT;
    delete process.env.STOP_AT;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  /** Run a global install of these toolchains, failing at one or cancelled at one ('download' for the SDK's own). */
  async function install(toolchains: string[], interrupt: { failAt?: string; cancelAt?: string } = {}): Promise<string> {
    process.env.FAIL_AT = interrupt.failAt ?? '';
    process.env.STOP_AT = interrupt.cancelAt ?? '';
    const listeners: Array<() => void> = [];
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: (listener: () => void) => { listeners.push(listener); return { dispose: () => undefined }; },
    };
    const extensionUri = vscodeStub.Uri.file(path.resolve(__dirname, '..', '..', '..'));
    const context = { extensionUri, globalStorageUri: vscodeStub.Uri.file(path.join(home, 'storage')) } as never;
    const plan = await planGlobalSdkInstall({ version: VERSION, installBase: home, sdkType: 'minimal', toolchains, llvm: false, hostTools: false });
    return runGlobalSdkInstall(context, plan, undefined, token as never, text => {
      output += text;
      if (interrupt.cancelAt && output.includes(`at ${interrupt.cancelAt}`) && !token.isCancellationRequested) {
        token.isCancellationRequested = true;
        listeners.forEach(listener => listener());
      }
    });
  }
  const isKind = (kind: string) => (error: WestSdkInstallError) => error.kind === kind;
  const gnuContent = () => fs.readdirSync(path.join(sdkRoot, 'gnu')).sort();
  const registrations = () => fs.readdirSync(path.join(home, '.cmake', 'packages', 'Zephyr-sdk'));
  const isComplete = (toolchain: string) => fs.existsSync(path.join(sdkRoot, 'gnu', toolchain, 'content'));

  it('deletes the failed toolchain from an SDK that was there, so that a retry installs it', async () => {
    await install([RISCV]);
    await assert.rejects(install([ARM], { failAt: ARM }), isKind('setup-failed'));
    assert.deepEqual(gnuContent(), [RISCV]);
    await install([ARM]);
    assert.deepEqual(gnuContent(), [ARM, RISCV]);
    assert.ok(isComplete(ARM));
  });

  it('deletes an SDK it added without a complete toolchain, and its CMake registration', async () => {
    await assert.rejects(install([ARM], { failAt: ARM }));
    assert.ok(!fs.existsSync(sdkRoot));
    assert.deepEqual(registrations(), []);
  });

  it('keeps an SDK that was there, even without any toolchain', async () => {
    await install([]);
    await assert.rejects(install([ARM], { failAt: ARM }));
    assert.deepEqual(gnuContent(), []);
    assert.deepEqual(registrations(), ['test']);
  });

  it('keeps an SDK it added with a complete toolchain, so that a retry only installs the others', async () => {
    await assert.rejects(install([ARM, RISCV], { failAt: RISCV }));
    assert.deepEqual(gnuContent(), [ARM]);
    assert.deepEqual(registrations(), ['test']);
    output = '';
    await install([ARM, RISCV]);
    assert.deepEqual(gnuContent(), [ARM, RISCV]);
    assert.equal(output.trim(), `Installing '${RISCV}'`);
  });

  it('leaves nothing of a cancelled install, whether it was downloading the SDK or unpacking a toolchain', async () => {
    // Left by an install this one knows nothing about.
    const older = path.join(home, 'tmpold12345');
    fs.mkdirSync(older);
    fs.writeFileSync(path.join(older, `zephyr-sdk-${VERSION}_linux-x86_64_minimal.tar.xz`), '');
    const before = fs.readdirSync(home).sort();
    await assert.rejects(install([ARM], { cancelAt: 'download' }), isKind('cancelled'));
    assert.deepEqual(fs.readdirSync(home).filter(entry => entry !== 'storage').sort(), before);
    await assert.rejects(install([ARM], { cancelAt: ARM }), isKind('cancelled'));
    assert.deepEqual(fs.readdirSync(home).filter(entry => !['storage', '.cmake'].includes(entry)).sort(), before);
    assert.deepEqual(registrations(), []);
  });

  /** What closing the computer while the setup script unpacks a toolchain leaves. */
  function leaveHalfUnpacked(toolchain: string, archive: 'whole' | 'damaged'): void {
    const gnu = path.join(sdkRoot, 'gnu');
    fs.mkdirSync(path.join(gnu, toolchain));
    fs.writeFileSync(path.join(gnu, toolchain, 'content'), 'complete');
    if (archive === 'whole') {
      execFileSync('tar', ['-cf', archiveOf(toolchain), toolchain], { cwd: gnu });
    } else {
      fs.writeFileSync(path.join(gnu, archiveOf(toolchain)), 'not an archive');
    }
    fs.rmSync(path.join(gnu, toolchain, 'content'));
  }

  it('completes a toolchain left half unpacked from its archive, and downloads it only if that fails', async () => {
    await install([RISCV]);
    output = '';
    leaveHalfUnpacked(ARM, 'whole');
    await install([ARM]);
    assert.ok(isComplete(ARM));
    assert.equal(output, '');

    fs.rmSync(path.join(sdkRoot, 'gnu', ARM), { recursive: true });
    leaveHalfUnpacked(ARM, 'damaged');
    await install([ARM]);
    assert.ok(isComplete(ARM));
    assert.equal(output.trim(), `Installing '${ARM}'`);
    assert.deepEqual(gnuContent(), [ARM, RISCV]);
  });

  it('lets the Toolchains view add a toolchain that was left half unpacked', async function () {
    if (!getSdkHostTarget()) {
      this.skip();
    }
    await install([RISCV]);
    leaveHalfUnpacked(ARM, 'whole');
    const archive = fs.readFileSync(path.join(sdkRoot, 'gnu', archiveOf(ARM)));
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(archive)) as typeof fetch;
    try {
      const sdk = new ZephyrSdkInstallation(vscodeStub.Uri.file(sdkRoot));
      const context = { globalStorageUri: vscodeStub.Uri.file(path.join(home, 'storage')) } as never;
      await addGnuToolchainsToSdk({ ...recordingContext([]), context, hooks: undefined }, sdk, ['arm']);
      assert.ok(isComplete(ARM));
      assert.deepEqual(sdk.getInstalledGnuToolchains().map(toolchain => toolchain.name), [ARM, RISCV]);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  it('does not touch an incomplete toolchain it was not asked for', async () => {
    await install([RISCV]);
    leaveHalfUnpacked(ARM, 'whole');
    await assert.rejects(install([RISCV, 'arc-zephyr-elf'], { failAt: 'arc-zephyr-elf' }));
    assert.deepEqual(gnuContent(), [ARM, RISCV, archiveOf(ARM)]);
  });
});
