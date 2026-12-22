/**
 * The `orqestria` command (bin/orqestria.mjs checks the Node version, then loads this file).
 *
 *   orqestria start [--port N] [--home DIR] [--scripted]   run the runtime on 127.0.0.1
 *   orqestria doctor [--skip-providers]                    check this machine and the data folder
 *   orqestria backup                                       consistent database backup now
 *   orqestria token [--rotate]                             where the API token is; make a new one
 *   orqestria version
 */
// entry-point: bin/orqestria.mjs loads this file as the `orqestria` command
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { m } from '@orqestria/i18n';
import { git } from './git.ts';
import { forgetRunVariables } from './images/tools.ts';
import { layout } from './layout.ts';
import { modeCheck } from './maintenance.ts';
import { assertAllowedLocation } from './paths.ts';
import { runtimeVersion } from './version.ts';
import { resolveConfig } from './config.ts';
import { loadOrCreateToken, rotateOwnerToken } from './auth.ts';

// Started from an agy run's shell, Orqestria would hand that run's image token to every CLI it runs.
forgetRunVariables();

const args = process.argv.slice(2);
const command = args[0] ?? 'help';

function flag(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const has = (name: string) => args.includes(`--${name}`);

if (flag('home')) process.env.ORQESTRIA_HOME = resolve(flag('home')!);
if (flag('port')) process.env.ORQESTRIA_PORT = flag('port');
if (has('scripted')) process.env.ORQESTRIA_BACKEND = 'scripted';

type Result = { ok: boolean; warn?: boolean; label: string; detail: string };

async function doctor(): Promise<number> {
  const results: Result[] = [];
  const push = (ok: boolean, label: string, detail: string, warn = false) => results.push({ ok, warn, label, detail });
  const major = Number(process.versions.node.split('.')[0]);
  push(major >= 24, 'Node.js', `${process.version}${major >= 24 ? '' : ' — Orqestria needs Node 24 or newer (built-in SQLite and TypeScript type stripping)'}`);

  try {
    const db = new DatabaseSync(':memory:');
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize = 'unicode61 remove_diacritics 2')");
    db.close();
    push(true, 'SQLite', 'node:sqlite with FTS5');
  } catch (error) {
    push(false, 'SQLite', `node:sqlite or FTS5 is not available: ${(error as Error).message}`);
  }

  const gitVersion = await git(process.cwd(), ['--version'], { allowFailure: true, timeoutMs: 10_000 }).catch(() => null);
  const gitText = gitVersion?.stdout.trim() ?? '';
  const [gMajor, gMinor] = (/(\d+)\.(\d+)/.exec(gitText) ?? []).slice(1).map(Number);
  const gitOk = gitVersion?.exitCode === 0 && (gMajor! > 2 || (gMajor === 2 && gMinor! >= 38));
  push(gitOk, 'Git', gitText ? `${gitText}${gitOk ? '' : ' — worktree support needs Git 2.38 or newer'}` : 'git is not installed');

  const config = resolveConfig();
  try {
    assertAllowedLocation(config.home, config.forbiddenRoots, m.srv_core_location_data_directory());
    push(true, 'Data directory', config.home);
  } catch (error) {
    push(false, 'Data directory', (error as Error).message);
  }
  for (const [label, path, want] of [['Data folder mode', config.home, 0o700], ['Database mode', config.dbPath, 0o600], ['API token mode', config.tokenPath, 0o600]] as const) {
    const check = modeCheck(path, want);
    push(check.ok, label, check.detail, check.warn);
  }
  if (existsSync(config.dbPath)) {
    try {
      const db = new DatabaseSync(config.dbPath, { readOnly: true });
      const rows = db.prepare('PRAGMA quick_check').all() as Array<Record<string, string>>;
      db.close();
      const text = rows.map((r) => Object.values(r)[0]).join('; ');
      push(text === 'ok', 'Database integrity', text === 'ok' ? 'ok' : `${text} — restore a backup from ${join(config.home, 'backups')}`);
    } catch (error) {
      push(false, 'Database integrity', (error as Error).message);
    }
  }

  const ui = join(layout.uiDir, 'app', 'index.html');
  push(true, 'Web UI', existsSync(ui) ? 'built' : 'not built — run: npm run build -w @orqestria/ui (the API works without it)', !existsSync(ui));

  const free = await new Promise<boolean>((done) => {
    const probe = createServer().once('error', () => done(false)).once('listening', () => probe.close(() => done(true)));
    probe.listen(config.port, '127.0.0.1');
  });
  push(true, `Port ${config.port}`, free ? 'free' : 'in use (a Orqestria runtime may already be running)', !free);

  if (!has('skip-providers')) {
    const { ProviderHealthService } = await import('./providerHealth.ts');
    const { ProviderProbeRunner } = await import('./execution/providerProbe.ts');
    const { probe } = await import('@orqestria/providers');
    const probes = new ProviderProbeRunner({ home: config.home, tokenPath: config.tokenPath, dbPath: config.dbPath, runtimePort: config.port });
    const health = await new ProviderHealthService({ cwd: process.cwd(),
      probeFn: (adapter, cwd) => probe(adapter, cwd, { run: probes.forProvider(adapter.id) }),
    }).get(true);
    for (const h of health) {
      const ready = h.installed && h.auth.state === 'logged_in';
      push(true, h.provider, h.installed ? `${h.version ?? 'installed'} · ${h.auth.state.replace('_', ' ')}` : 'not installed (agents on this CLI cannot run)', !ready);
    }
  }

  const width = Math.max(...results.map((r) => r.label.length));
  for (const r of results) {
    const mark = !r.ok ? '✗' : r.warn ? '!' : '✓';
    console.log(`${mark} ${r.label.padEnd(width)}  ${r.detail}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} problem(s) found.` : '\nReady.');
  return failed ? 1 : 0;
}

async function main(): Promise<number> {
  switch (command) {
    case 'ui': {
      const config = resolveConfig();
      const base = `http://127.0.0.1:${config.port}`;
      try {
        const response = await fetch(`${base}/api/owner-session`, { method: 'POST', headers: {
          Authorization: `Bearer ${loadOrCreateToken(config.tokenPath)}`, 'Content-Type': 'application/json',
        }, body: '{}', signal: AbortSignal.timeout(5000) });
        const result: unknown = await response.json();
        if (!response.ok || !result || typeof result !== 'object' || !('path' in result) || typeof result.path !== 'string' || !/^\/owner-session\?ticket=[a-f0-9]{64}$/.test(result.path)) throw new Error('invalid session'); // i18n-ignore
        console.log(m.srv_ssh_open_ui({ url: `${base}${result.path}` }));
        return 0;
      } catch { console.error(m.srv_ssh_open_ui_failed()); return 1; }
    }
    case 'start':
      await import('./main.ts');
      return -1; // keeps running
    case 'doctor':
      return doctor();
    case 'backup': {
      const { createRuntime } = await import('./runtime.ts');
      const { ScriptedBackend } = await import('./execution/backend.ts');
      // No run is started here; the backend only has to exist. Safe while a runtime runs (WAL).
      const rt = createRuntime({}, { backend: new ScriptedBackend() });
      try {
        const made = rt.maintenance.backup('cli');
        console.log(`Backup written: ${join(rt.maintenance.backupDir, made.file)} (${Math.round(made.bytes / 1024)} KB)`);
      } finally {
        rt.close();
      }
      return 0;
    }
    case 'token': {
      const config = resolveConfig();
      if (has('rotate')) {
        rotateOwnerToken(config.tokenPath);
        console.log(`New API token written to ${config.tokenPath}. Restart the runtime; open the app again to pick it up.`);
      } else {
        console.log(`API token: ${config.tokenPath} (mode 0600). Use it as "Authorization: Bearer <token>"; it is never accepted in URLs.`);
      }
      return 0;
    }
    case 'agent': {
      const { runAgentCli } = await import('./agentCli.ts');
      return runAgentCli(args.slice(1));
    }
    case 'mcp': {
      const { createRuntime } = await import('./runtime.ts');
      const { ScriptedBackend } = await import('./execution/backend.ts');
      const { runStdioInternalMcp } = await import('./internalMcp.ts');
      const rt = createRuntime({}, { backend: new ScriptedBackend() });
      try {
        await runStdioInternalMcp(rt);
      } finally {
        rt.close();
      }
      return 0;
    }
    case 'version':
    case '--version':
      console.log(`Orqestria ${runtimeVersion().label} (Node ${process.version})`);
      return 0;
    default:
      console.log([
        `Orqestria ${runtimeVersion().label} — local multi-agent development workspace`,
        '',
        'Usage: orqestria <command>',
        '  start [--port N] [--home DIR] [--scripted]  run the runtime on 127.0.0.1 (--scripted: demo agents, no model calls)',
        '  doctor [--skip-providers]                   check Node, SQLite, Git, the data folder and the agent CLIs',
        '  backup                                      write a consistent database backup',
        '  token [--rotate]                            show where the API token is, or replace it',
        '  mcp [--home DIR]                            run the internal Orqestria MCP server over stdio',
        m.srv_external_cli_usage(),
        '  version',
      ].join('\n'));
      return command === 'help' || command === '--help' ? 0 : 1;
  }
}

const code = await main();
if (code >= 0) process.exit(code);
