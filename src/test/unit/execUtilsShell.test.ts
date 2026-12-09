import { strict as assert } from 'assert';
import * as vscode from 'vscode';

// The module's vscode import resolves to the stub under src/test/unit/stubs
// (NODE_PATH), like the other unit tests. Only pure exports are exercised.
import {
  CMD_LINE_LIMIT,
  ENV_SCRIPT_PATH_RESERVE,
  buildStartupSetupShellArgs,
  buildTerminalEnvCommands,
  classifyShell,
  commandPromptLineLength,
  concatCommands,
  createSetupTerminal,
  getResolvedShell,
  getShellEchoLiteralCommand,
  getShellSourceCommand,
  getSubstitutedShellName,
  isCshFamily,
  isCygwin,
  isOverCommandPromptLimit,
  isUnsupportedCshShell,
  isUnsupportedPosixShell,
  makeConfiguredVariableResolver,
  normalizeEnvRecordForShell,
  normalizeEnvValueForShell,
  normalizeEnvVarsForShell,
  normalizePathForShell,
  setCommandPromptLimitState,
} from '../../utils/execUtils';

describe('normalizePathForShell', () => {
  it('converts backslashes for POSIX kinds without quoting', () => {
    assert.equal(normalizePathForShell('bash', 'C:\\a b\\c'), 'C:/a b/c');
  });

  it('leaves cmd.exe paths untouched', () => {
    assert.equal(normalizePathForShell('cmd.exe', 'C:\\a b\\c'), 'C:\\a b\\c');
  });

  it('still rewrites env-script extensions per shell', () => {
    assert.equal(normalizePathForShell('bash', 'C:\\env.bat'), 'C:/env.sh');
    assert.equal(normalizePathForShell('powershell.exe', 'C:\\env.bat'), 'C:\\env.ps1');
  });
});

describe('getShellSourceCommand', () => {
  it('quotes spaced script paths itself', () => {
    assert.equal(getShellSourceCommand('bash', 'C:/a b/env.sh'), '. "C:/a b/env.sh"');
    assert.equal(getShellSourceCommand('cmd.exe', 'C:\\a b\\env.bat'), 'call "C:\\a b\\env.bat"');
  });

  it('leaves space-free paths unquoted and is idempotent on quoted input', () => {
    assert.equal(getShellSourceCommand('bash', 'C:/env.sh'), '. C:/env.sh');
    assert.equal(getShellSourceCommand('bash', '"C:/a b/env.sh"'), '. "C:/a b/env.sh"');
  });
});

describe('buildStartupSetupShellArgs', () => {
  it('bakes the setup into cmd.exe /k', () => {
    assert.deepEqual(
      buildStartupSetupShellArgs('cmd.exe', ['set X=1']),
      ['/k', '@echo off && set X=1'],
    );
    assert.deepEqual(
      buildStartupSetupShellArgs('cmd.exe', []),
      ['/k', '@echo off'],
    );
  });

  it('bakes the setup into PowerShell -NoExit -Command', () => {
    assert.deepEqual(
      buildStartupSetupShellArgs('powershell.exe', ['a', 'b']),
      ['-NoExit', '-Command', 'a; b'],
    );
  });

  it('returns undefined for POSIX shells', () => {
    for (const kind of ['bash', 'zsh', 'dash', 'fish']) {
      assert.equal(buildStartupSetupShellArgs(kind, ['echo ok']), undefined, kind);
    }
  });
});

describe('createSetupTerminal', () => {
  const originalCreateTerminal = (vscode.window as any).createTerminal;
  let created: { options: any; sent: string[] }[];

  beforeEach(() => {
    created = [];
    (vscode.window as any).createTerminal = (options: any) => {
      const record = { options, sent: [] as string[] };
      created.push(record);
      return { sendText: (text: string) => record.sent.push(text) };
    };
  });
  afterEach(() => { (vscode.window as any).createTerminal = originalCreateTerminal; });

  const groups = [{ label: 'Helpers', env: { PYTHON_VENV_PATH: '/ws/.venv' } }];
  const banner = [
    '======= Zephyr Workbench Environment =======',
    '----- Helpers -----',
    'PYTHON_VENV_PATH=/ws/.venv',
    '============================================',
  ].join('\n');

  it('starts POSIX shells with the user args and types a short setup after startup', () => {
    createSetupTerminal(
      { name: 't', shellPath: '/bin/bash', shellArgs: ['--login', '-i'], env: { A: '1' } },
      'bash',
      '/home/u/env.sh',
      groups,
    );
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].options.shellArgs, ['--login', '-i']);
    // The banner rides in the env, so the typed line stays short whatever the groups hold.
    assert.deepEqual(created[0].options.env, { A: '1', ZEPHYR_WORKBENCH_BANNER: banner });
    assert.deepEqual(created[0].sent, [
      ` clear && . /home/u/env.sh && printf '%s\\n' "$ZEPHYR_WORKBENCH_BANNER"; unset ZEPHYR_WORKBENCH_BANNER`,
    ]);
  });

  it('keeps the silent launch-args startup for cmd and PowerShell', () => {
    createSetupTerminal({ name: 't', shellPath: 'cmd.exe', shellArgs: ['/d'] }, 'cmd.exe', 'C:\\env.bat', []);
    createSetupTerminal({ name: 't', shellPath: 'pwsh.exe' }, 'pwsh.exe', 'C:\\env.bat', groups);
    assert.deepEqual(created[0].options.shellArgs, [
      '/k',
      '@echo off && call C:\\env.bat && echo "======= Zephyr Workbench Environment =======" '
      + '&& echo "============================================"',
    ]);
    assert.deepEqual(created[1].options.shellArgs, [
      '-NoExit',
      '-Command',
      '. C:\\env.ps1; Write-Output "======= Zephyr Workbench Environment ======="; '
      + 'Write-Output "----- Helpers -----"; Write-Output PYTHON_VENV_PATH="/ws/.venv"; '
      + 'Write-Output "============================================"',
    ]);
    assert.equal('ZEPHYR_WORKBENCH_BANNER' in (created[1].options.env ?? {}), false);
    assert.deepEqual(created.map(c => c.sent), [[], []]);
  });
});

describe('normalizeEnvVarsForShell', () => {
  it('slash-converts POSIX values without embedding quotes', () => {
    const out = normalizeEnvVarsForShell(
      { EXTRA_CONF_FILE: 'C:\\Users\\Roy Jamil\\app\\extra.conf' },
      'bash',
    );
    assert.equal(out.EXTRA_CONF_FILE, 'C:/Users/Roy Jamil/app/extra.conf');
  });

  it("joins arrays with ';' after per-entry conversion and drops empties", () => {
    const out = normalizeEnvVarsForShell(
      { EXTRA_CONF_FILE: ['a b\\c.conf', '', 'd.conf'], EMPTY: '', NONE: [] },
      'bash',
    );
    assert.equal(out.EXTRA_CONF_FILE, 'a b/c.conf;d.conf');
    assert.equal('EMPTY' in out, false);
    assert.equal('NONE' in out, false);
  });

  it('returns cmd.exe / PowerShell values unchanged', () => {
    const raw = { P: 'C:\\a b\\c' };
    assert.equal(normalizeEnvVarsForShell(raw, 'cmd.exe').P, 'C:\\a b\\c');
    assert.equal(normalizeEnvVarsForShell(raw, 'powershell.exe').P, 'C:\\a b\\c');
  });

  it('no longer rewrites %VAR% references or script extensions in values', () => {
    const out = normalizeEnvVarsForShell(
      { A: '%USERPROFILE%\\x', B: 'C:\\run.bat' },
      'bash',
    );
    assert.equal(out.A, '%USERPROFILE%/x');
    assert.equal(out.B, 'C:/run.bat');
  });
});

describe('normalizeEnvValueForShell / normalizeEnvRecordForShell', () => {
  it('slash-converts only for POSIX kinds', () => {
    assert.equal(normalizeEnvValueForShell('bash', 'C:\\ws\\zephyr'), 'C:/ws/zephyr');
    assert.equal(normalizeEnvValueForShell('cmd.exe', 'C:\\ws\\zephyr'), 'C:\\ws\\zephyr');
    assert.equal(normalizeEnvValueForShell('pwsh.exe', 'C:\\ws\\zephyr'), 'C:\\ws\\zephyr');
  });

  it('skips PATH-like keys case-insensitively', () => {
    const out = normalizeEnvRecordForShell('bash', {
      Path: 'C:\\bin;C:\\tools',
      ZEPHYR_BASE: 'C:\\ws\\zephyr',
    });
    assert.equal(out.Path, 'C:\\bin;C:\\tools');
    assert.equal(out.ZEPHYR_BASE, 'C:/ws/zephyr');
  });
});

describe('isCygwin', () => {
  it('matches Cygwin shells in either slash direction and any case', () => {
    for (const p of [
      'C:\\cygwin64\\bin\\bash.exe',
      'C:/cygwin64/bin/bash.exe',
      'D:\\Cygwin\\bin\\bash.exe',
      'C:\\cygwin-portable\\bin\\zsh.exe',
      'C:\\cygwin64\\bin\\bash',
    ]) {
      assert.equal(isCygwin(p), true, p);
    }
  });

  it('does not match Git Bash, MSYS2 or non-bash shells', () => {
    for (const p of [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\msys64\\usr\\bin\\bash.exe',
      '/usr/bin/bash',
      'C:\\Windows\\System32\\cmd.exe',
    ]) {
      assert.equal(isCygwin(p), false, p);
    }
  });
});

describe('isCshFamily', () => {
  it('matches csh and tcsh in any directory, case, with optional .exe', () => {
    for (const p of [
      '/bin/tcsh',
      '/bin/csh',
      '/usr/bin/csh',
      '/usr/local/bin/tcsh',
      'C:\\cygwin64\\bin\\tcsh.exe',
      '/opt/TCSH',
    ]) {
      assert.equal(isCshFamily(p), true, p);
    }
  });

  it('does not match Bourne-family or other supported shells', () => {
    for (const p of [
      '/bin/bash',
      '/bin/zsh',
      '/usr/bin/dash',
      '/usr/bin/fish',
      '/bin/sh',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      'C:\\Windows\\System32\\cmd.exe',
    ]) {
      assert.equal(isCshFamily(p), false, p);
    }
  });
});

describe('getResolvedShell csh fallback', () => {
  const originalShell = vscode.env.shell;
  afterEach(() => { (vscode.env as any).shell = originalShell; });

  it('substitutes a Bourne shell when the resolved shell is csh/tcsh', () => {
    (vscode.env as any).shell = '/bin/tcsh';
    const resolved = getResolvedShell();
    assert.equal(isCshFamily(resolved.path), false, resolved.path);
    assert.ok(['/bin/bash', '/bin/zsh'].includes(resolved.path), resolved.path);
    // csh-meant args must not leak onto the Bourne fallback.
    assert.equal(resolved.args, undefined);
  });

  it('leaves a Bourne shell untouched', () => {
    (vscode.env as any).shell = '/bin/bash';
    assert.deepEqual(getResolvedShell(), { path: '/bin/bash' });
  });

  it('isUnsupportedCshShell reflects the pre-substitution shell', () => {
    (vscode.env as any).shell = '/bin/tcsh';
    assert.equal(isUnsupportedCshShell(), true);
    (vscode.env as any).shell = '/bin/zsh';
    assert.equal(isUnsupportedCshShell(), false);
  });

  it('classifyShell still maps tcsh to bash (union intentionally unchanged)', () => {
    assert.equal(classifyShell('/bin/tcsh'), 'bash');
  });
});

describe('isUnsupportedPosixShell', () => {
  it('flags every non-bash/zsh shell on POSIX platforms', () => {
    for (const platform of ['linux', 'darwin'] as NodeJS.Platform[]) {
      for (const p of [
        '/usr/bin/fish',
        '/bin/dash',
        '/bin/sh',
        '/bin/csh',
        '/bin/tcsh',
        '/usr/bin/ksh',
        '/usr/bin/nu',
      ]) {
        assert.equal(isUnsupportedPosixShell(p, platform), true, `${platform} ${p}`);
      }
    }
  });

  it('allows bash and zsh, including versioned names', () => {
    for (const p of ['/bin/bash', '/usr/bin/zsh', '/usr/local/bin/bash-5.2']) {
      assert.equal(isUnsupportedPosixShell(p, 'linux'), false, p);
      assert.equal(isUnsupportedPosixShell(p, 'darwin'), false, p);
    }
  });

  it('is never true on win32 (shells resolve via terminal profiles there)', () => {
    for (const p of [
      'C:\\msys64\\usr\\bin\\fish.exe',
      'C:\\Windows\\System32\\cmd.exe',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      '/usr/bin/fish',
    ]) {
      assert.equal(isUnsupportedPosixShell(p, 'win32'), false, p);
    }
  });
});

// getResolvedShell/getSubstitutedShellName consult the real process.platform
// for the non-csh substitution, so assert per platform: substitution on POSIX
// (CI runs Linux), pass-through on win32 by design.
describe('getResolvedShell unsupported POSIX shell fallback', () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;
  const itWin = process.platform === 'win32' ? it : it.skip;
  const originalShell = vscode.env.shell;
  afterEach(() => { (vscode.env as any).shell = originalShell; });

  itPosix('substitutes a Bourne shell for fish and dash', () => {
    for (const shell of ['/usr/bin/fish', '/bin/dash']) {
      (vscode.env as any).shell = shell;
      const resolved = getResolvedShell();
      assert.ok(['/bin/bash', '/bin/zsh'].includes(resolved.path), `${shell} -> ${resolved.path}`);
      assert.equal(resolved.args, undefined);
    }
  });

  itPosix('getSubstitutedShellName names the replaced shell, undefined for bash/zsh', () => {
    (vscode.env as any).shell = '/usr/bin/fish';
    assert.equal(getSubstitutedShellName(), 'fish');
    (vscode.env as any).shell = '/bin/bash';
    assert.equal(getSubstitutedShellName(), undefined);
    (vscode.env as any).shell = '/usr/bin/zsh';
    assert.equal(getSubstitutedShellName(), undefined);
  });

  itWin('leaves non-csh shells untouched on win32', () => {
    (vscode.env as any).shell = '/usr/bin/fish';
    assert.deepEqual(getResolvedShell(), { path: '/usr/bin/fish' });
    assert.equal(getSubstitutedShellName(), undefined);
  });

  it('still substitutes and reports csh on every platform', () => {
    (vscode.env as any).shell = '/bin/tcsh';
    assert.ok(['/bin/bash', '/bin/zsh'].includes(getResolvedShell().path));
    assert.equal(getSubstitutedShellName(), 'tcsh');
  });
});

describe('buildTerminalEnvCommands', () => {
  it('echoes the exact injected value for POSIX shells (no /cygdrive rewrite)', () => {
    const { setCommands, echoCommands } = buildTerminalEnvCommands('bash', [
      { label: 'Zephyr build system', env: { ZEPHYR_BASE: 'C:/ws/zephyr' } },
    ]);
    assert.equal(setCommands[0], 'export ZEPHYR_BASE="C:/ws/zephyr"');
    assert.ok(echoCommands.some(c => c.includes('ZEPHYR_BASE="C:/ws/zephyr"')));
    assert.ok(echoCommands.every(c => !c.includes('/cygdrive/')));
  });

  it('uses Write-Output and $env: for PowerShell', () => {
    const { setCommands, echoCommands } = buildTerminalEnvCommands('powershell.exe', [
      { label: 'Helpers', env: { PYTHON_VENV_PATH: 'C:\\ws\\.venv' } },
    ]);
    assert.equal(setCommands[0], `$env:PYTHON_VENV_PATH = 'C:\\ws\\.venv'`);
    assert.ok(echoCommands.some(c => c.startsWith('Write-Output PYTHON_VENV_PATH=')));
  });

  it('returns the banner as plain text, one line per echo command', () => {
    const { echoCommands, bannerLines } = buildTerminalEnvCommands('bash', [
      { label: 'Zephyr build system', env: { ZEPHYR_BASE: '/ws/zephyr' } },
      { label: 'Empty', env: {} },
    ]);
    assert.deepEqual(bannerLines, [
      '======= Zephyr Workbench Environment =======',
      '----- Zephyr build system -----',
      'ZEPHYR_BASE=/ws/zephyr',
      '============================================',
    ]);
    assert.equal(bannerLines.length, echoCommands.length);
  });

  it('shows the info groups after the others without setting them', () => {
    const command = 'west build --build-dir "/ws/app/build/primary" -- -C "/ws/app/build/.zephyr-workbench/primary.cmake"';
    const { setCommands, echoCommands, bannerLines } = buildTerminalEnvCommands('bash',
      [{ label: 'Zephyr build system', env: { ZEPHYR_BASE: '/ws/zephyr' } }],
      [{ label: 'Build settings', env: { EXTRA_CONF_FILE: '/ws/a.conf', PRISTINE_BUILD_COMMAND: command } }]);
    assert.deepEqual(setCommands, ['export ZEPHYR_BASE="/ws/zephyr"']);
    assert.deepEqual(bannerLines.slice(2, 6), [
      'ZEPHYR_BASE=/ws/zephyr', '----- Build settings -----', 'EXTRA_CONF_FILE=/ws/a.conf', `PRISTINE_BUILD_COMMAND=${command}`,
    ]);
    assert.equal(echoCommands[5], `echo 'PRISTINE_BUILD_COMMAND=${command}'`);
  });
});

describe('getShellEchoLiteralCommand', () => {
  const text = 'X=west build --build-dir "C:\\a & b" -- -C \'q\' & more';

  it('single-quotes the text for POSIX shells and PowerShell', () => {
    assert.equal(getShellEchoLiteralCommand('bash', "a 'b' \"c\""), `echo 'a '\\''b'\\'' "c"'`);
    assert.equal(getShellEchoLiteralCommand('pwsh.exe', "a 'b'"), `Write-Output 'a ''b'''`);
  });

  it('escapes the cmd.exe operators outside double quotes only', () => {
    assert.equal(getShellEchoLiteralCommand('cmd.exe', text), 'echo X=west build --build-dir "C:\\a & b" -- -C \'q\' ^& more');
  });

  it('falls back to double quotes for text the shell cannot single-quote', () => {
    assert.equal(getShellEchoLiteralCommand('bash', 'X=/ws/é'), 'echo "X=/ws/é"');
  });
});

describe('makeConfiguredVariableResolver', () => {
  it('returns undefined for unknown variable names', () => {
    const resolve = makeConfiguredVariableResolver(undefined);
    assert.equal(resolve('input:west.runner'), undefined);
    assert.equal(resolve('BUILD_DIR'), undefined);
  });

  it('resolves env:... names to their raw values (no path.normalize)', () => {
    process.env.ZW_TEST_RESOLVER_VAR = 'https://example.com/pack';
    try {
      const resolve = makeConfiguredVariableResolver(undefined);
      assert.equal(resolve('env:ZW_TEST_RESOLVER_VAR'), 'https://example.com/pack');
    } finally {
      delete process.env.ZW_TEST_RESOLVER_VAR;
    }
  });

  it('resolves an unset env:... name to the empty string', () => {
    const resolve = makeConfiguredVariableResolver(undefined);
    assert.equal(resolve('env:ZW_TEST_RESOLVER_UNSET'), '');
  });
});

describe('Command Prompt line limit warning', () => {
  const window = vscode.window as any;
  const originalShowWarningMessage = window.showWarningMessage;
  const originalPath = process.env.PATH;
  const dismissedKey = 'zephyr-workbench.commandPromptLimitWarningDismissed';
  let shown: string[];
  let stored: Map<string, unknown>;
  let answer: string | undefined;

  const memento = () => ({
    get: (key: string) => stored.get(key),
    update: async (key: string, value: unknown) => { stored.set(key, value); },
    keys: () => [...stored.keys()],
  }) as unknown as vscode.Memento;

  // A cmd.exe line of exactly `length` characters.
  const prefix = 'call env.bat && ';
  const cmdLineOf = (length: number) => concatCommands('cmd.exe', 'call env.bat', 'x'.repeat(length - prefix.length));

  beforeEach(() => {
    shown = [];
    stored = new Map();
    answer = undefined;
    process.env.PATH = '/usr/bin';
    window.showWarningMessage = (message: string) => {
      shown.push(message);
      return Promise.resolve(answer);
    };
    setCommandPromptLimitState(memento());
  });
  afterEach(() => {
    window.showWarningMessage = originalShowWarningMessage;
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    setCommandPromptLimitState(undefined);
  });

  it('accepts a line at the limit and warns once past it, returning the line unchanged', () => {
    assert.equal(cmdLineOf(CMD_LINE_LIMIT).length, CMD_LINE_LIMIT);
    assert.deepEqual(shown, []);
    assert.equal(cmdLineOf(CMD_LINE_LIMIT + 1), `${prefix}${'x'.repeat(CMD_LINE_LIMIT + 1 - prefix.length)}`);
    cmdLineOf(CMD_LINE_LIMIT + 50);
    assert.equal(shown.length, 1);
    assert.match(shown[0], /a command is 8192 characters long/);
  });

  it('measures %NAME% references the way cmd.exe expands them', () => {
    process.env.ZW_TEST_LONG_VALUE = 'y'.repeat(CMD_LINE_LIMIT);
    try {
      assert.equal(commandPromptLineLength('a %ZW_TEST_LONG_VALUE% b'), CMD_LINE_LIMIT + 4);
      assert.equal(commandPromptLineLength('a %ZW_TEST_UNSET_VALUE% b'), 'a %ZW_TEST_UNSET_VALUE% b'.length);
      assert.equal(isOverCommandPromptLimit('cmd.exe', 'west %ZW_TEST_LONG_VALUE%'), true);
      assert.equal(isOverCommandPromptLimit('powershell.exe', 'west %ZW_TEST_LONG_VALUE%'), false);
    } finally {
      delete process.env.ZW_TEST_LONG_VALUE;
    }
  });

  it('warns once when PATH leaves the env script no room', () => {
    process.env.PATH = 'p'.repeat(CMD_LINE_LIMIT - ENV_SCRIPT_PATH_RESERVE);
    concatCommands('cmd.exe', 'call env.bat', 'west build');
    assert.deepEqual(shown, []);
    process.env.PATH += 'p';
    concatCommands('cmd.exe', 'call env.bat', 'west build');
    concatCommands('cmd.exe', 'call env.bat', 'west flash');
    assert.equal(shown.length, 1);
    assert.match(shown[0], /your PATH is 6992 characters long/);
  });

  it('covers the cmd.exe terminal startup line', () => {
    buildStartupSetupShellArgs('cmd.exe', ['x'.repeat(CMD_LINE_LIMIT)]);
    assert.equal(shown.length, 1);
  });

  it('never warns for other shells', () => {
    process.env.PATH = 'p'.repeat(CMD_LINE_LIMIT);
    for (const kind of ['bash', 'zsh', 'powershell.exe', 'pwsh.exe']) {
      concatCommands(kind, 'x'.repeat(CMD_LINE_LIMIT + 1));
    }
    buildStartupSetupShellArgs('pwsh.exe', ['x'.repeat(CMD_LINE_LIMIT + 1)]);
    assert.deepEqual(shown, []);
  });

  it("stays silent after Don't show again, and only logs before activation", async () => {
    answer = "Don't show again";
    cmdLineOf(CMD_LINE_LIMIT + 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stored.get(dismissedKey), true);
    // A new session with the same storage, then no storage at all.
    setCommandPromptLimitState(memento());
    cmdLineOf(CMD_LINE_LIMIT + 1);
    setCommandPromptLimitState(undefined);
    cmdLineOf(CMD_LINE_LIMIT + 1);
    assert.equal(shown.length, 1);
  });
});
