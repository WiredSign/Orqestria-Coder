import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createInstallRunner, detectGit, ensureLocalBinOnPath, installCommandLineTools, installGitWithWinget, InstallJobs, openInTerminal,
  openSignIn, PROVIDER_SETUP, providerSetup, refreshUserPath, refreshSystemPath, SETUP_ORDER,
  type GitDeps, type InstallRunner,
} from '../src/setupInstall.ts';
import { withRequestLocale } from '../src/locale.ts';
import { cleanup, scratchDir } from './helpers.ts';

/** What PowerShell prints for a PATH: UTF-8 in base64, so no console code page can garble a name. */
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('ensureLocalBinOnPath', () => {
  it('appends ~/.local/bin once', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    expect(ensureLocalBinOnPath(env, '/h', 'darwin')).toBe(true);
    expect(env.PATH).toBe('/usr/bin:/h/.local/bin:/opt/homebrew/bin:/usr/local/bin');
    expect(ensureLocalBinOnPath(env, '/h', 'darwin')).toBe(false);
    expect(env.PATH).toBe('/usr/bin:/h/.local/bin:/opt/homebrew/bin:/usr/local/bin');
  });

  it('on a Mac also finds CLIs Homebrew installed when the login shell gave no PATH (an app started from the Dock)', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
    ensureLocalBinOnPath(env, '/h', 'darwin');
    expect(env.PATH?.split(':')).toEqual(expect.arrayContaining(['/h/.local/bin', '/opt/homebrew/bin', '/usr/local/bin']));
  });

  it('appends it before the folder exists, since the first installer creates it', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    expect(ensureLocalBinOnPath(env, '/no/such/fresh-home', 'linux')).toBe(true);
    expect(env.PATH).toBe('/usr/bin:/no/such/fresh-home/.local/bin');
  });

  it('adds the Windows install folders once, joined with ; and \\', () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'D:\\Local', APPDATA: 'D:\\Roaming' };
    expect(ensureLocalBinOnPath(env, 'C:\\Users\\me', 'win32')).toBe(true);
    expect(env.PATH).toBe('C:\\Windows\\System32;C:\\Users\\me\\.local\\bin;D:\\Local\\agy\\bin;D:\\Roaming\\npm');
    expect(ensureLocalBinOnPath(env, 'C:\\Users\\me', 'win32')).toBe(false);
    expect(env.PATH).toBe('C:\\Windows\\System32;C:\\Users\\me\\.local\\bin;D:\\Local\\agy\\bin;D:\\Roaming\\npm');
  });

  it('on Windows ignores case and a trailing backslash, and keeps the variable named Path', () => {
    const env: NodeJS.ProcessEnv = { Path: 'c:\\users\\ME\\.LOCAL\\bin\\;C:\\Tools' };
    expect(ensureLocalBinOnPath(env, 'C:\\Users\\me', 'win32')).toBe(true);
    expect(env.Path).toBe('c:\\users\\ME\\.LOCAL\\bin\\;C:\\Tools;C:\\Users\\me\\AppData\\Local\\agy\\bin;C:\\Users\\me\\AppData\\Roaming\\npm');
    expect(env).not.toHaveProperty('PATH');
  });
});

describe('detectGit', () => {
  const deps = (over: Partial<GitDeps> & { runs?: Array<[string, string[]]> }): GitDeps => ({
    platform: 'darwin',
    which: async () => '/opt/homebrew/bin/git',
    run: async (bin, args) => {
      over.runs?.push([bin, args]);
      return { exitCode: 0, stdout: 'git version 2.45.1\n' };
    },
    ...over,
  });

  it('never runs the macOS git stub', async () => {
    const runs: Array<[string, string[]]> = [];
    const status = await detectGit(deps({
      which: async () => '/usr/bin/git',
      run: async (bin, args) => {
        runs.push([bin, args]);
        return bin === 'xcode-select' ? { exitCode: 2, stdout: '' } : { exitCode: 0, stdout: 'git version 2.39.5\n' };
      },
    }));
    expect(status).toEqual({ found: false, version: null, ok: false });
    expect(runs.some(([bin]) => bin === '/usr/bin/git')).toBe(false);
    expect(runs).toContainEqual(['xcode-select', ['-p']]);
  });

  it('reads the git version', async () => {
    expect(await detectGit(deps({}))).toEqual({ found: true, version: '2.45.1', ok: true });
    const old = await detectGit(deps({ run: async () => ({ exitCode: 0, stdout: 'git version 2.30.0\n' }) }));
    expect(old).toEqual({ found: true, version: '2.30.0', ok: false });
  });

  it('reads the version of Git for Windows, which adds .windows.1', async () => {
    const runs: Array<[string, string[]]> = [];
    const status = await detectGit(deps({
      platform: 'win32',
      which: async () => 'C:\\Program Files\\Git\\cmd\\git.exe',
      run: async (bin, args) => { runs.push([bin, args]); return { exitCode: 0, stdout: 'git version 2.47.1.windows.1\r\n' }; },
    }));
    expect(status).toEqual({ found: true, version: '2.47.1', ok: true });
    expect(runs).toEqual([['C:\\Program Files\\Git\\cmd\\git.exe', ['--version']]]);
  });

  it('reports git as missing when it is not on PATH', async () => {
    expect(await detectGit(deps({ platform: 'linux', which: async () => null }))).toEqual({ found: false, version: null, ok: false });
  });
});

describe('PROVIDER_SETUP', () => {
  it('the installer table matches the spec', () => {
    expect(SETUP_ORDER).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(PROVIDER_SETUP['claude-code'].installCommand).toBe('curl -fsSL https://claude.ai/install.sh | bash');
    expect(PROVIDER_SETUP.codex.installCommand).toBe('curl -fsSL https://chatgpt.com/codex/install.sh | sh');
    expect(PROVIDER_SETUP.antigravity.installCommand).toBe('curl -fsSL https://antigravity.google/cli/install.sh | bash');
    expect(PROVIDER_SETUP['claude-code'].signInArgs).toEqual(['auth', 'login']);
    expect(PROVIDER_SETUP['claude-code'].signInCommand).toBe('claude auth login');
    expect(PROVIDER_SETUP.codex.signInCommand).toBe('codex login');
    expect(PROVIDER_SETUP.antigravity.signInArgs).toEqual([]);
    expect(PROVIDER_SETUP.antigravity.signInCommand).toBe('agy');
    expect(PROVIDER_SETUP['claude-code'].signInHost).toBe('claude.ai');
    expect(PROVIDER_SETUP.codex.signInHost).toBe('chatgpt.com');
    expect(PROVIDER_SETUP.antigravity.signInHost).toBe('accounts.google.com');
    expect(PROVIDER_SETUP.codex.subscription).toBe('ChatGPT');
    expect(PROVIDER_SETUP.antigravity.tool).toBe('Antigravity');
  });
});

describe('Windows installers', () => {
  it('uses the PowerShell installers on Windows', () => {
    expect(providerSetup('claude-code', 'win32').installCommand).toBe('irm https://claude.ai/install.ps1 | iex');
    expect(providerSetup('codex', 'win32').installCommand).toBe('irm https://chatgpt.com/codex/install.ps1 | iex');
    expect(providerSetup('antigravity', 'win32').installCommand).toBe('irm https://antigravity.google/cli/install.ps1 | iex');
    for (const platform of ['darwin', 'linux'] as const) {
      for (const id of SETUP_ORDER) expect(providerSetup(id, platform)).toEqual(PROVIDER_SETUP[id]);
    }
    // Only the installer differs: the sign-in and the names are the same everywhere.
    expect({ ...providerSetup('codex', 'win32'), installCommand: '' }).toEqual({ ...PROVIDER_SETUP.codex, installCommand: '' });
  });

  it('runs the installer under powershell.exe, with stdin closed and stderr folded in', async () => {
    const calls: Array<{ binary: string; args: string[]; options: Record<string, unknown> }> = [];
    const runner = createInstallRunner('win32', async (binary, args, options) => {
      calls.push({ binary, args, options: { ...options } });
      options.onStdoutLine?.('Downloading…');
      return { exitCode: 0, timedOut: false, stdout: '', stderr: '' } as never;
    });
    const seen: string[] = [];
    expect(await runner('irm https://claude.ai/install.ps1 | iex', (line) => seen.push(line))).toEqual({ exitCode: 0, timedOut: false });
    expect(seen).toEqual(['Downloading…']);
    expect(calls).toHaveLength(1);
    // By its full path, so a program of that name in some other folder is never started instead.
    expect(calls[0]!.binary).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    // The installer script is the vendor's, verbatim; a UTF-8 console is set before it so accents arrive intact.
    expect(calls[0]!.args).toEqual([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '& { try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}; irm https://claude.ai/install.ps1 | iex } 2>&1',
    ]);
    // No `input`: runProcess leaves stdin unconnected, so a question takes its default. A limit of five minutes.
    expect(calls[0]!.options).toMatchObject({ timeoutMs: 5 * 60_000, platform: 'win32' });
    expect(calls[0]!.options).not.toHaveProperty('input');
  });

  it('starts the installer without PowerShell 7\'s module path in any casing, and with the rest of the environment', async () => {
    const env: NodeJS.ProcessEnv = {
      PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules', PSMODULEPATH: 'C:\\a', psModulePath: 'C:\\b',
      Path: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\me', SystemRoot: 'D:\\Win',
    };
    const calls: Array<{ binary: string; options: { env?: NodeJS.ProcessEnv } }> = [];
    const runner = createInstallRunner('win32', async (binary, _args, options) => {
      calls.push({ binary, options });
      return { exitCode: 0, timedOut: false, stdout: '', stderr: '' } as never;
    }, env);
    await runner('irm https://claude.ai/install.ps1 | iex', () => undefined);
    const passed = calls[0]!.options.env!;
    expect(Object.keys(passed).filter((key) => key.toUpperCase() === 'PSMODULEPATH')).toEqual([]);
    expect(passed).toStrictEqual({ Path: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\me', SystemRoot: 'D:\\Win' });
    expect(calls[0]!.binary).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    // The server's own environment is left as it was.
    expect(env).toHaveProperty('PSModulePath', 'C:\\Program Files\\PowerShell\\7\\Modules');
  });

  it('keeps bash for the installers elsewhere', async () => {
    const calls: Array<{ binary: string; args: string[] }> = [];
    const runner = createInstallRunner('darwin', async (binary, args) => { calls.push({ binary, args }); return { exitCode: 0, timedOut: false } as never; });
    await runner('curl -fsSL https://claude.ai/install.sh | bash', () => undefined);
    expect(calls).toEqual([{ binary: '/bin/bash', args: ['-c', 'exec 2>&1; curl -fsSL https://claude.ai/install.sh | bash'] }]);
  });

  it('hands the PowerShell installer of the chosen CLI to the runner, without the carriage returns', async () => {
    const commands: string[] = [];
    const jobs = new InstallJobs({
      platform: 'win32',
      runner: async (command, onLine) => { commands.push(command); onLine('Installing Codex...\r'); onLine('Done\r'); return { exitCode: 0, timedOut: false }; },
      verify: async () => true,
      refreshPath: async () => false,
    });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('succeeded'));
    expect(commands).toEqual(['irm https://chatgpt.com/codex/install.ps1 | iex']);
    expect(jobs.get('codex')?.lines).toEqual(['Installing Codex...', 'Done']);
  });
});

describe('InstallJobs', () => {
  const lines = (...out: string[]): InstallRunner => async (_command, onLine) => {
    for (const l of out) onLine(l);
    return { exitCode: 0, timedOut: false };
  };

  it('streams lines and succeeds when the binary is found', async () => {
    const commands: string[] = [];
    const jobs = new InstallJobs({
      platform: 'darwin',
      runner: async (command, onLine) => { commands.push(command); return lines('a', 'b')(command, onLine); },
      verify: async () => true,
    });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('succeeded'));
    expect(jobs.get('codex')).toMatchObject({ provider: 'codex', lines: ['a', 'b'], exitCode: 0, error: null });
    expect(jobs.get('codex')?.finishedAt).toBeTruthy();
    expect(commands).toEqual([PROVIDER_SETUP.codex.installCommand]);
  });

  it('exit 0 without the binary is a failure', async () => {
    const jobs = new InstallJobs({ platform: 'darwin', runner: lines('done'), verify: async () => false });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('failed'));
    expect(jobs.get('codex')?.error).toBe('The installer finished, but codex was not found. Open a new terminal and run codex --version to check.');
  });

  it('a failing installer keeps its last line as the reason', async () => {
    const jobs = new InstallJobs({
      platform: 'darwin',
      runner: async (_c, onLine) => { onLine('Downloading…'); onLine('curl: (6) Could not resolve host'); onLine(''); return { exitCode: 1, timedOut: false }; },
      verify: async () => true,
    });
    jobs.start('antigravity');
    await vi.waitFor(() => expect(jobs.get('antigravity')?.state).toBe('failed'));
    expect(jobs.get('antigravity')).toMatchObject({ exitCode: 1, error: 'curl: (6) Could not resolve host' });
  });

  it('a failing installer on Windows gives the error message, not the end of PowerShell\'s error view', async () => {
    const offline = [
      'Downloading Claude Code…',
      '',
      "irm : The remote name could not be resolved: 'claude.ai'",
      'At line:1 char:60',
      '+ & { try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } …',
      '+                                                          ~~~',
      '    + CategoryInfo          : InvalidOperation: (System.Net.HttpWebRequest:HttpWebRequest) [Invoke-RestMethod], WebException',
      '    + FullyQualifiedErrorId : WebCmdletWebResponseException,Microsoft.PowerShell.Commands.InvokeRestMethodCommand',
      '',
    ];
    const jobs = new InstallJobs({
      platform: 'win32',
      runner: async (_c, onLine) => { for (const l of offline) onLine(`${l}\r`); return { exitCode: 1, timedOut: false }; },
      verify: async () => true,
      refreshPath: async () => false,
    });
    jobs.start('claude-code');
    await vi.waitFor(() => expect(jobs.get('claude-code')?.state).toBe('failed'));
    expect(jobs.get('claude-code')?.error).toBe("irm : The remote name could not be resolved: 'claude.ai'");
  });

  it('a failing installer whose error is only on stderr shows it in the log and as the reason (Windows)', async () => {
    // Run 39288383621 on windows-latest: the Claude Code installer stops the script ($ErrorActionPreference = 'Stop'),
    // so PowerShell writes the error itself, on stderr, past the 2>&1 inside the command.
    const stderr = [
      "iex : The term 'Get-FileHash' is not recognized as the name of a cmdlet, function, script file, or operable program. ",
      'Check the spelling of the name, or if a path was included, verify that the path is correct and try again.',
      'At line:1 char:120',
      '+ ... ew($false) } catch {}; irm https://claude.ai/install.ps1 | iex } 2>&1',
      '+                                                                ~~~',
      '    + CategoryInfo          : ObjectNotFound: (Get-FileHash:String) [Invoke-Expression], CommandNotFoundException',
      '    + FullyQualifiedErrorId : CommandNotFoundException,Microsoft.PowerShell.Commands.InvokeExpressionCommand',
      '',
    ].join('\r\n');
    const runner = createInstallRunner('win32', async () => ({ exitCode: 1, timedOut: false, stdout: '', stderr }) as never, {});
    const jobs = new InstallJobs({ platform: 'win32', runner, verify: async () => true, refreshPath: async () => false });
    jobs.start('claude-code');
    await vi.waitFor(() => expect(jobs.get('claude-code')?.state).toBe('failed'));
    expect(jobs.get('claude-code')?.error).toBe(
      "iex : The term 'Get-FileHash' is not recognized as the name of a cmdlet, function, script file, or operable program. "
      + 'Check the spelling of the name, or if a path was included, verify that the path is correct and try again.',
    );
    expect(jobs.get('claude-code')?.lines).toEqual(stderr.split('\r\n').slice(0, -1));
  });

  it('a failing installer whose error is only on stderr shows it on macOS too, after its output', async () => {
    const runner = createInstallRunner('darwin', async (_binary, _args, options) => {
      options.onStdoutLine?.('Downloading Claude Code…');
      return { exitCode: 6, timedOut: false, stdout: 'Downloading Claude Code…\n', stderr: 'curl: (6) Could not resolve host: claude.ai\n' } as never;
    });
    const jobs = new InstallJobs({ platform: 'darwin', runner, verify: async () => true });
    jobs.start('claude-code');
    await vi.waitFor(() => expect(jobs.get('claude-code')?.state).toBe('failed'));
    expect(jobs.get('claude-code')).toMatchObject({ error: 'curl: (6) Could not resolve host: claude.ai', lines: ['Downloading Claude Code…', 'curl: (6) Could not resolve host: claude.ai'] });
  });

  describe('the reason a PowerShell installer failed', () => {
    // Windows PowerShell 5.1 breaks a line of its error view at the console width (120) and continues it on a line
    // indented by three spaces.
    const wrap = (line: string, width = 118) => (line.length <= width ? [line] : [line.slice(0, width), `   ${line.slice(width)}`]);
    const SOURCE = '& { try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}; irm https://claude.ai/install.ps1 | iex } 2>&1';
    const view = (...message: string[]) => [
      ...message,
      'At line:1 char:84',
      ...wrap(`+ ${SOURCE}`),
      `+${' '.repeat(83)}~~~`,
      ...wrap('    + CategoryInfo          : InvalidOperation: (System.Net.HttpWebRequest:HttpWebRequest) [Invoke-RestMethod], WebException'),
      '    + FullyQualifiedErrorId : WebCmdletWebResponseException,Microsoft.PowerShell.Commands.InvokeRestMethodCommand',
    ];
    const reason = async (output: string[]) => {
      const jobs = new InstallJobs({
        platform: 'win32',
        runner: async (_c, onLine) => { for (const l of output) onLine(l); return { exitCode: 1, timedOut: false }; },
        verify: async () => true,
        refreshPath: async () => false,
      });
      jobs.start('codex');
      await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('failed'));
      return jobs.get('codex')?.error;
    };

    it('the fixture is the view PowerShell prints, with the category line broken inside the word', () => {
      const lines = view('irm : Unable to connect to the remote server');
      expect(lines).toContain('    + CategoryInfo          : InvalidOperation: (System.Net.HttpWebRequest:HttpWebRequest) [Invoke-RestMethod], WebExc');
      expect(lines).toContain('   eption');
      // The long source line of our own command breaks too, on an indented line.
      const source = lines.findIndex((l) => l.startsWith('+ & { try'));
      expect(lines[source]).toHaveLength(118);
      expect(lines[source + 1]!.startsWith('   ')).toBe(true);
    });

    it('is the message of an offline error view, with or without a line printed before it', async () => {
      expect(await reason(view('irm : Unable to connect to the remote server'))).toBe('irm : Unable to connect to the remote server');
      expect(await reason(['Downloading Claude Code…', ...view('irm : Unable to connect to the remote server'), ''])).toBe('irm : Unable to connect to the remote server');
      expect(await reason(['', 'Downloading Claude Code…', '', ...view('irm : Unable to connect to the remote server'), ''])).toBe('irm : Unable to connect to the remote server');
    });

    it('is the message when only the category line is broken, as the failing case was found', async () => {
      const output = [
        'Downloading Claude Code…',
        'irm : Unable to connect to the remote server',
        'At line:1 char:5',
        '+ irm https://claude.ai/install.ps1 | iex',
        '+     ~~~',
        '    + CategoryInfo          : InvalidOperation: (System.Net.HttpWebRequest:HttpWebRequest) [Invoke-RestMethod], WebExc',
        '   eption',
        '    + FullyQualifiedErrorId : WebCmdletWebResponseException,Microsoft.PowerShell.Commands.InvokeRestMethodCommand',
      ];
      expect(await reason(output)).toBe('irm : Unable to connect to the remote server');
      // The break may also come last, or twice in a row.
      expect(await reason([...output.slice(0, -1), '    + FullyQualifiedErrorId : WebCmdletWebResponseException,Microsoft.PowerShell.Commands.InvokeRest', '   MethodCommand']))
        .toBe('irm : Unable to connect to the remote server');
      expect(await reason([...output.slice(0, 5), '    + CategoryInfo          : A very long category text that is', '   broken once', '   and again', output[7]!]))
        .toBe('irm : Unable to connect to the remote server');
    });

    it('joins a message the console wrapped over two lines, and leaves the line before it out', async () => {
      expect(await reason(['Downloading Claude Code…', ...view('Invoke-RestMethod : The underlying connection was closed: An unexpected error occurred on a', 'receive.')]))
        .toBe('Invoke-RestMethod : The underlying connection was closed: An unexpected error occurred on a receive.');
    });

    it('does not join a short line that only looks like the start of a message', async () => {
      // A wrapped message is broken only where its line is full, so every part but the last is long.
      expect(await reason(['Name : value', ...view('Not enough space on the disk')])).toBe('Not enough space on the disk');
      expect(await reason(['Extracting…', ...view('Not enough space on the disk')])).toBe('Not enough space on the disk');
      // A long line of ordinary output above the message is not a part of it either.
      expect(await reason(['Extracting the archive to C:\\Users\\Someone\\AppData\\Local\\Programs\\Claude Code, please wait', ...view('Not enough space on the disk')]))
        .toBe('Not enough space on the disk');
    });

    it('is a plain last line as it is, whether or not an error view came before it', async () => {
      expect(await reason(['Installing…', 'Access to the path is denied.'])).toBe('Access to the path is denied.');
      expect(await reason(['Downloading…', ...view('irm : old problem'), 'Giving up.'])).toBe('Giving up.');
      expect(await reason(['one : two', 'three'])).toBe('three');
    });

    it('is the message of the last of several error views', async () => {
      expect(await reason(['Step one…', ...view('first : old problem'), 'Step two…', ...view('second : the real problem')])).toBe('second : the real problem');
      expect(await reason([...view('first : old problem'), '', ...view('second : the real problem')])).toBe('second : the real problem');
      expect(await reason([...view('first : old problem'), ...view('second : the real problem')])).toBe('second : the real problem');
    });

    it('is the last line when the output holds nothing but the detail lines', async () => {
      expect(await reason(['At line:1 char:1', '+ FullyQualifiedErrorId : Y'])).toBe('+ FullyQualifiedErrorId : Y');
    });
  });

  it('keeps the last line as the reason on macOS even when it looks like PowerShell noise', async () => {
    const jobs = new InstallJobs({
      platform: 'darwin',
      runner: async (_c, onLine) => { onLine('oops : bad'); onLine('+ CategoryInfo : X'); return { exitCode: 1, timedOut: false }; },
      verify: async () => true,
    });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('failed'));
    expect(jobs.get('codex')?.error).toBe('+ CategoryInfo : X');
  });

  it('says the exit code when the installer printed nothing, and why it could not start', async () => {
    const silent = new InstallJobs({ platform: 'darwin', runner: async () => ({ exitCode: 3, timedOut: false }), verify: async () => true });
    silent.start('codex');
    await vi.waitFor(() => expect(silent.get('codex')?.state).toBe('failed'));
    expect(silent.get('codex')?.error).toBe('The installer stopped with exit code 3.');
    const broken = new InstallJobs({ platform: 'darwin', runner: async () => { throw new Error('spawn EACCES'); }, verify: async () => true });
    broken.start('codex');
    await vi.waitFor(() => expect(broken.get('codex')?.state).toBe('failed'));
    expect(broken.get('codex')?.error).toBe('The installer could not start: spawn EACCES');
  });

  it('words the failure in the language of the request that started the install, but not the installer\'s own line', async () => {
    const run = async (locale: string, runner: InstallRunner) => {
      const jobs = new InstallJobs({ platform: 'darwin', runner, verify: async () => false });
      withRequestLocale(locale, () => jobs.start('codex'));
      await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('failed'));
      return jobs.get('codex')?.error;
    };
    const ok: InstallRunner = async () => ({ exitCode: 0, timedOut: false });
    expect(await run('hu', async () => ({ exitCode: null, timedOut: true }))).toBe('A telepítő 5 percnél tovább tartott, ezért az Orqestria leállította.');
    expect(await run('de', async () => ({ exitCode: 7, timedOut: false }))).toBe('Der Installer wurde mit dem Exit-Code 7 beendet.');
    expect(await run('hu', ok)).toContain('A telepítő lefutott, de ez nem található: codex.');
    expect(await run('de', async () => { throw new Error('spawn EACCES'); })).toBe('Der Installer konnte nicht gestartet werden: spawn EACCES');
    // What the installer itself printed is shown as it is.
    expect(await run('hu', async (_c, onLine) => { onLine('curl: (6) Could not resolve host'); return { exitCode: 6, timedOut: false }; })).toBe('curl: (6) Could not resolve host');
  });

  it('a stopped installer says it took too long', async () => {
    const jobs = new InstallJobs({ platform: 'darwin', runner: async () => ({ exitCode: null, timedOut: true }), verify: async () => true });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('failed'));
    expect(jobs.get('codex')?.error).toBe('The installer took longer than 5 minutes and was stopped.');
  });

  it('a second start returns the running job, and a job outlives the request that started it', async () => {
    let finish!: () => void;
    let calls = 0;
    const jobs = new InstallJobs({
      platform: 'darwin',
      runner: (_c, onLine) => { calls++; onLine('first'); return new Promise((resolve) => { finish = () => resolve({ exitCode: 0, timedOut: false }); }); },
      verify: async () => true,
    });
    const a = jobs.start('codex');
    const b = jobs.start('codex');
    expect(b.startedAt).toBe(a.startedAt);
    expect(calls).toBe(1);
    expect(jobs.get('codex')).toMatchObject({ state: 'running', lines: ['first'] });
    finish();
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('succeeded'));
  });

  it('starts again after a failure', async () => {
    let calls = 0;
    const jobs = new InstallJobs({ platform: 'darwin', runner: async () => ({ exitCode: calls++ === 0 ? 1 : 0, timedOut: false }), verify: async () => true });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('failed'));
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('succeeded'));
    expect(calls).toBe(2);
  });

  it('keeps the last 500 lines', async () => {
    const many = Array.from({ length: 600 }, (_, i) => `line ${i + 1}`);
    const jobs = new InstallJobs({ platform: 'darwin', runner: lines(...many), verify: async () => true });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('succeeded'));
    expect(jobs.get('codex')?.lines).toHaveLength(500);
    expect(jobs.get('codex')?.lines[0]).toBe('line 101');
  });

  it('has no job for a provider never started', () => {
    expect(new InstallJobs({ platform: 'darwin', verify: async () => true }).get('codex')).toBeNull();
  });
});

describe('the user PATH after an install on Windows', () => {
  const POWERSHELL_USER_PATH = ['-NoProfile', '-NonInteractive', '-Command'];
  const fakePowerShell = (stdout: string, runs: Array<[string, string[]]> = []) => async (binary: string, args: string[]) => {
    runs.push([binary, args]);
    return { exitCode: 0, stdout };
  };

  it('merges the user PATH after an install on Windows', async () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\System32;C:\\Tools' };
    const runs: Array<[string, string[]]> = [];
    const seenByVerify: string[] = [];
    const jobs = new InstallJobs({
      platform: 'win32',
      runner: async () => ({ exitCode: 0, timedOut: false }),
      refreshPath: () => refreshUserPath({ platform: 'win32', env, run: fakePowerShell(b64('c:\\tools\;C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\bin;C:\\Users\\me\\.local\\bin\r\n'), runs) }),
      verify: async () => { seenByVerify.push(env.PATH ?? ''); return true; },
    });
    jobs.start('codex');
    await vi.waitFor(() => expect(jobs.get('codex')?.state).toBe('succeeded'));
    // What was already there stays, in its order; the new folders follow; a folder known under another case is not added twice.
    expect(env.PATH).toBe('C:\\Windows\\System32;C:\\Tools;C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\bin;C:\\Users\\me\\.local\\bin');
    // The probe that checks the install runs after the merge, so the new folder is already on PATH.
    expect(seenByVerify).toEqual([env.PATH]);
    expect(runs).toHaveLength(1);
    expect(runs[0]![0]).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    expect(runs[0]![1].slice(0, 3)).toEqual(POWERSHELL_USER_PATH);
    expect(runs[0]![1]).toHaveLength(4);
    expect(runs[0]![1][3]).toContain("[Environment]::GetEnvironmentVariable('Path','User')");
  });

  it('reads folders with accents and other non-ASCII letters intact', async () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows' };
    expect(await refreshUserPath({ platform: 'win32', env, run: fakePowerShell(b64('C:\\Users\\Gábor\\AppData\\Local\\Programs\\Müller;C:\\Users\\Gábor\\.local\\bin')) })).toBe(true);
    expect(env.PATH).toBe('C:\\Windows;C:\\Users\\Gábor\\AppData\\Local\\Programs\\Müller;C:\\Users\\Gábor\\.local\\bin');
  });

  it('drops registry entries that are not absolute, so no search ever reaches the working folder', async () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows' };
    const entries = ['bin', '.\\tools', '..\\up', 'C:tools', '%USERPROFILE%\\bin', '"relative dir"', '"D:\\Quoted Dir"', '\\\\server\\share\\bin', 'C:\\Ok\\bin'];
    expect(await refreshUserPath({ platform: 'win32', env, run: fakePowerShell(b64(entries.join(';'))) })).toBe(true);
    expect(env.PATH).toBe('C:\\Windows;D:\\Quoted Dir;\\\\server\\share\\bin;C:\\Ok\\bin');
    // Nothing absolute: nothing changes.
    expect(await refreshUserPath({ platform: 'win32', env, run: fakePowerShell(b64('bin;tools')) })).toBe(false);
  });

  it('ignores line breaks and spaces PowerShell puts into the base64 text', async () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows' };
    const text = b64('C:\\Users\\me\\.local\\bin;C:\\Tools');
    const wrapped = `${text.slice(0, 10)}\r\n ${text.slice(10, 20)}\t\r\n${text.slice(20)}\r\n`;
    expect(await refreshUserPath({ platform: 'win32', env, run: fakePowerShell(wrapped) })).toBe(true);
    expect(env.PATH).toBe('C:\\Windows;C:\\Users\\me\\.local\\bin;C:\\Tools');
  });

  it('leaves PATH alone when PowerShell fails, times out or prints nothing', async () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows' };
    expect(await refreshUserPath({ platform: 'win32', env, run: async () => ({ exitCode: 1, stdout: b64('C:\\Never') }) })).toBe(false);
    expect(await refreshUserPath({ platform: 'win32', env, run: async () => ({ exitCode: null, stdout: '' }) })).toBe(false);
    expect(await refreshUserPath({ platform: 'win32', env, run: async () => { throw new Error('no PowerShell'); } })).toBe(false);
    expect(await refreshUserPath({ platform: 'win32', env, run: fakePowerShell('') })).toBe(false);
    expect(await refreshUserPath({ platform: 'win32', env, run: fakePowerShell('not base64 at all !!') })).toBe(false);
    expect(env.PATH).toBe('C:\\Windows');
  });

  it('reports a change only when a folder was added', async () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\Windows;C:\\Users\\me\\bin' };
    expect(await refreshUserPath({ platform: 'win32', env, run: fakePowerShell(b64('C:\\USERS\\ME\\BIN\\')) })).toBe(false);
    expect(env.Path).toBe('C:\\Windows;C:\\Users\\me\\bin');
  });

  it('also reads the machine PATH when asked, machine folders first', async () => {
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows' };
    const runs: Array<[string, string[]]> = [];
    // Git for Windows is installed for all users: its folder is on the machine PATH, not the user PATH.
    expect(await refreshSystemPath({ platform: 'win32', env, run: fakePowerShell(b64('C:\\Windows;C:\\Program Files\\Git\\cmd;C:\\Users\\me\\.local\\bin'), runs) })).toBe(true);
    expect(env.PATH).toBe('C:\\Windows;C:\\Program Files\\Git\\cmd;C:\\Users\\me\\.local\\bin');
    expect(runs[0]![1][3]).toContain("GetEnvironmentVariable('Path','Machine')");
    expect(runs[0]![1][3]).toContain("GetEnvironmentVariable('Path','User')");
  });

  it('reads the registry in Windows PowerShell without PowerShell 7\'s module path, from the given environment', async () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\Windows', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules', PSMODULEPATH: 'C:\\a', SystemRoot: 'C:\\Windows' };
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    const run = async (_binary: string, _args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      seen.push(options?.env);
      return { exitCode: 0, stdout: b64('C:\\Users\\me\\.local\\bin') };
    };
    expect(await refreshUserPath({ platform: 'win32', env, run })).toBe(true);
    expect(await refreshSystemPath({ platform: 'win32', env, run })).toBe(false);
    expect(seen).toHaveLength(2);
    for (const passed of seen) {
      expect(Object.keys(passed!).filter((key) => key.toUpperCase() === 'PSMODULEPATH')).toEqual([]);
      expect(passed).toMatchObject({ SystemRoot: 'C:\\Windows' });
    }
    // The environment whose PATH grows keeps its own variables.
    expect(env).toMatchObject({ Path: 'C:\\Windows;C:\\Users\\me\\.local\\bin', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules' });
  });

  it('does not touch PATH or start PowerShell outside Windows', async () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const runs: Array<[string, string[]]> = [];
    expect(await refreshUserPath({ platform: 'darwin', env, run: fakePowerShell(b64('/x'), runs) })).toBe(false);
    expect(await refreshSystemPath({ platform: 'linux', env, run: fakePowerShell(b64('/x'), runs) })).toBe(false);
    expect(runs).toEqual([]);
    expect(env.PATH).toBe('/usr/bin');
  });

  it('does not refresh after an install that failed, or on macOS', async () => {
    let refreshed = 0;
    const refreshPath = async () => { refreshed++; return true; };
    const failing = new InstallJobs({ platform: 'win32', runner: async () => ({ exitCode: 1, timedOut: false }), verify: async () => true, refreshPath });
    failing.start('codex');
    await vi.waitFor(() => expect(failing.get('codex')?.state).toBe('failed'));
    const mac = new InstallJobs({ platform: 'darwin', runner: async () => ({ exitCode: 0, timedOut: false }), verify: async () => true, refreshPath });
    mac.start('codex');
    await vi.waitFor(() => expect(mac.get('codex')?.state).toBe('succeeded'));
    expect(refreshed).toBe(0);
  });

  it('an install still succeeds when the refresh itself throws', async () => {
    const jobs = new InstallJobs({ platform: 'win32', runner: async () => ({ exitCode: 0, timedOut: false }), verify: async () => true, refreshPath: async () => { throw new Error('boom'); } });
    jobs.start('claude-code');
    await vi.waitFor(() => expect(jobs.get('claude-code')?.state).toBe('succeeded'));
  });
});

describe('openSignIn', () => {
  let dir: string;
  beforeEach(() => { dir = scratchDir(); });
  afterEach(() => cleanup(dir));

  it('writes a .command file and opens Terminal on macOS', async () => {
    const opened: string[] = [];
    const result = await openSignIn('claude-code', {
      platform: 'darwin', dataDir: dir, which: async () => '/h/.local/bin/claude', open: async (file) => { opened.push(file); },
    });
    const file = join(dir, 'setup', 'claude-code-sign-in.command');
    expect(result).toEqual({ opened: true, command: 'claude auth login', host: 'claude.ai' });
    expect(opened).toEqual([file]);
    expect(readFileSync(file, 'utf8')).toContain("'/h/.local/bin/claude' 'auth' 'login'");
    expect(readFileSync(file, 'utf8').startsWith('#!/bin/zsh -l\n')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('makes the .command file executable (Windows has no file modes to check)', async () => {
    await openSignIn('claude-code', { platform: 'darwin', dataDir: dir, which: async () => '/h/.local/bin/claude', open: async () => undefined });
    expect(statSync(join(dir, 'setup', 'claude-code-sign-in.command')).mode & 0o111).not.toBe(0);
  });

  it('does not open anything on Linux', async () => {
    const opened: string[] = [];
    const result = await openSignIn('codex', { platform: 'linux', dataDir: dir, which: async () => '/usr/bin/codex', open: async (f) => { opened.push(f); } });
    expect(result).toEqual({ opened: false, command: 'codex login', host: 'chatgpt.com' });
    expect(opened).toEqual([]);
  });

  it('reports a Terminal that would not open', async () => {
    const result = await openSignIn('antigravity', { platform: 'darwin', dataDir: dir, which: async () => null, open: async () => { throw new Error('no Terminal'); } });
    expect(result).toEqual({ opened: false, command: 'agy', host: 'accounts.google.com' });
  });
});

describe('openSignIn on Windows', () => {
  let dir: string;
  beforeEach(() => { dir = scratchDir(); });
  afterEach(() => cleanup(dir));

  const signIn = (provider: Parameters<typeof openSignIn>[0], path: string | null, opened: string[] = []) =>
    openSignIn(provider, { platform: 'win32', dataDir: dir, which: async () => path, open: async (file) => { opened.push(file); } });

  it('writes a .cmd sign-in file and starts it in a new window', async () => {
    const opened: string[] = [];
    const result = await signIn('claude-code', 'C:\\Users\\me\\.local\\bin\\claude.exe', opened);
    const file = join(dir, 'setup', 'claude-code-sign-in.cmd');
    expect(result).toEqual({ opened: true, command: 'claude auth login', host: 'claude.ai' });
    expect(opened).toEqual([file]);
    expect(readFileSync(file, 'utf8')).toBe('@echo off\r\ncall "C:\\Users\\me\\.local\\bin\\claude.exe" auth login\r\npause\r\n');
  });

  it('gives each CLI its own file and sign-in arguments', async () => {
    await signIn('codex', 'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd');
    await signIn('antigravity', 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe');
    expect(readFileSync(join(dir, 'setup', 'codex-sign-in.cmd'), 'utf8')).toBe('@echo off\r\ncall "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd" login\r\npause\r\n');
    expect(readFileSync(join(dir, 'setup', 'antigravity-sign-in.cmd'), 'utf8')).toBe('@echo off\r\ncall "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe"\r\npause\r\n');
  });

  it('keeps a path with spaces, & and parentheses inside the quotes', async () => {
    const path = 'C:\\Users\\Tom & Jerry (work)\\.local\\bin\\claude.exe';
    expect((await signIn('claude-code', path)).opened).toBe(true);
    expect(readFileSync(join(dir, 'setup', 'claude-code-sign-in.cmd'), 'utf8')).toBe(`@echo off\r\ncall "${path}" auth login\r\npause\r\n`);
  });

  it('writes a path with accents as UTF-8 and tells cmd.exe so', async () => {
    const path = 'C:\\Users\\Gábor\\.local\\bin\\claude.exe';
    expect((await signIn('claude-code', path)).opened).toBe(true);
    expect(readFileSync(join(dir, 'setup', 'claude-code-sign-in.cmd'), 'utf8')).toBe(`@echo off\r\nchcp 65001 >nul\r\ncall "${path}" auth login\r\npause\r\n`);
  });

  it.each([
    ['a percent sign, which cmd.exe expands', 'C:\\Users\\100%\\bin\\claude.exe'],
    ['a caret, which call doubles', 'C:\\Users\\a^b\\bin\\claude.exe'],
    ['an exclamation mark, which delayed expansion reads', 'C:\\Users\\hi!\\bin\\claude.exe'],
    ['a quote that would end the quoted path', 'C:\\Users\\a" & calc & "\\claude.exe'],
    ['a line break', 'C:\\Users\\a\r\nrd /s /q C:\\\\claude.exe'],
  ])('writes nothing and opens nothing for a path with %s', async (_why, path) => {
    const opened: string[] = [];
    expect(await signIn('claude-code', path, opened)).toEqual({ opened: false, command: 'claude auth login', host: 'claude.ai' });
    expect(opened).toEqual([]);
    expect(existsSync(join(dir, 'setup', 'claude-code-sign-in.cmd'))).toBe(false);
  });

  it('falls back to the bare name when the CLI is not on PATH', async () => {
    await signIn('antigravity', null);
    expect(readFileSync(join(dir, 'setup', 'antigravity-sign-in.cmd'), 'utf8')).toBe('@echo off\r\ncall "agy"\r\npause\r\n');
  });

  it('reports a window that would not open', async () => {
    const result = await openSignIn('codex', { platform: 'win32', dataDir: dir, which: async () => 'C:\\codex.exe', open: async () => { throw new Error('no cmd'); } });
    expect(result).toEqual({ opened: false, command: 'codex login', host: 'chatgpt.com' });
  });
});

describe('openInTerminal', () => {
  it('opens a visible console window through cmd.exe start on Windows, naming the file relative to its folder', async () => {
    const calls: Array<{ binary: string; args: string[]; options: Record<string, unknown> }> = [];
    const start = async (binary: string, args: string[], options: { cwd: string }) => {
      calls.push({ binary, args, options });
      return { exitCode: 0, stderr: '' };
    };
    // The folder has & in it and no space: libuv would not quote it, and cmd.exe would run the rest as a command.
    await openInTerminal('C:\\Users\\Tom&Jerry\\.orqestria\\setup\\claude-code-sign-in.cmd', 'win32', { start });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.binary).toMatch(/\\System32\\cmd\.exe$/);
    // `.\\` so cmd.exe never goes looking for the name anywhere else than in the working folder.
    expect(calls[0]!.args).toEqual(['/d', '/c', 'start', '', '.\\claude-code-sign-in.cmd']);
    expect(calls[0]!.options).toEqual({ cwd: 'C:\\Users\\Tom&Jerry\\.orqestria\\setup' });
  });

  it('throws when cmd.exe could not start the file', async () => {
    await expect(openInTerminal('C:\\x\\setup\\a.cmd', 'win32', { start: async () => ({ exitCode: 1, stderr: 'The system cannot find the file' }) })).rejects.toThrow('The system cannot find the file');
  });

  it('keeps open -a Terminal on macOS', async () => {
    const calls: Array<{ binary: string; args: string[] }> = [];
    await openInTerminal('/d/setup/a.command', 'darwin', { run: async (binary, args) => { calls.push({ binary, args }); return { exitCode: 0, stderr: '' } as never; } });
    expect(calls).toEqual([{ binary: 'open', args: ['-a', 'Terminal', '/d/setup/a.command'] }]);
  });
});

describe('installGitWithWinget', () => {
  let dir: string;
  beforeEach(() => { dir = scratchDir(); });
  afterEach(() => cleanup(dir));

  it('offers winget for Git on Windows', async () => {
    const opened: string[] = [];
    expect(await installGitWithWinget({ dataDir: dir, open: async (file) => { opened.push(file); } })).toEqual({ started: true });
    const file = join(dir, 'setup', 'install-git.cmd');
    expect(opened).toEqual([file]);
    expect(readFileSync(file, 'utf8')).toBe('@echo off\r\nwinget install --id Git.Git -e --source winget\r\npause\r\n');
  });

  it('is not started when the window would not open', async () => {
    expect(await installGitWithWinget({ dataDir: dir, open: async () => { throw new Error('no window'); } })).toEqual({ started: false });
  });
});

describe('installCommandLineTools', () => {
  it('only runs on macOS', async () => {
    const runs: Array<[string, string[]]> = [];
    const run = async (bin: string, args: string[]) => { runs.push([bin, args]); };
    expect(await installCommandLineTools('linux', run)).toEqual({ started: false });
    expect(runs).toEqual([]);
    expect(await installCommandLineTools('darwin', run)).toEqual({ started: true });
    expect(runs).toEqual([['xcode-select', ['--install']]]);
  });
});
