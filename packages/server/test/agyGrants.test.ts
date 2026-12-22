import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { listMcp, McpServerSpec, ProviderId } from '@orqestria/providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyGrantWriter } from '../src/agyGrants.ts';
import { DomainError } from '../src/errors.ts';
import type { CliRunner } from '../src/mcpInstall.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

/** A fixture home: the writer and the runtime only ever see this folder, never the real ~/.gemini. */
function fixtureHome(): { home: string; file: string; backup: string; read: () => any; write: (text: string) => void } {
  dir = scratchDir();
  const home = join(dir, 'home');
  const file = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  return {
    home,
    file,
    backup: `${file}.orqestria-backup`,
    read: () => JSON.parse(readFileSync(file, 'utf8')),
    write: (text) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    },
  };
}

describe('AgyGrantWriter', () => {
  it('adds and removes only its own rules, keeping the person\'s', () => {
    const { home, file, read, write } = fixtureHome();
    write(JSON.stringify({ permissions: { allow: ['command(ls)', 'mcp(blender/x)'] }, theme: 'dark' }));
    const w = new AgyGrantWriter(home);

    // A rule that is already there belongs to the person: it is not "ours".
    expect(w.add(['mcp(c7/*)', 'mcp(blender/x)'])).toEqual(['mcp(c7/*)']);
    expect(read().permissions.allow).toEqual(['command(ls)', 'mcp(blender/x)', 'mcp(c7/*)']);
    w.remove(['mcp(c7/*)']);
    expect(read()).toEqual({ permissions: { allow: ['command(ls)', 'mcp(blender/x)'] }, theme: 'dark' });
    expect(existsSync(file)).toBe(true);
  });

  it('adds a rule once, removes every occurrence, and keeps an emptied list as []', () => {
    const { home, read, write } = fixtureHome();
    write(JSON.stringify({ permissions: { allow: ['mcp(a/*)', 'x', 'mcp(a/*)'], deny: ['y'] }, other: { nested: [1, 2] } }));
    const w = new AgyGrantWriter(home);
    expect(w.add(['mcp(b/*)', 'mcp(b/*)'])).toEqual(['mcp(b/*)']);
    expect(w.add(['mcp(b/*)'])).toEqual([]);
    w.remove(['mcp(a/*)', 'mcp(b/*)', 'mcp(never-there/*)']);
    expect(read()).toEqual({ permissions: { allow: ['x'], deny: ['y'] }, other: { nested: [1, 2] } });
    w.remove(['x']);
    expect(read().permissions).toEqual({ allow: [], deny: ['y'] });
  });

  it('creates a missing file and its folder, and starts a missing permissions or allow', () => {
    const { home, file, backup, read, write } = fixtureHome();
    const w = new AgyGrantWriter(home);
    expect(w.add(['mcp(c7/*)'])).toEqual(['mcp(c7/*)']);
    // Two-space indentation and a trailing newline; owner-only.
    expect(readFileSync(file, 'utf8')).toBe('{\n  "permissions": {\n    "allow": [\n      "mcp(c7/*)"\n    ]\n  }\n}\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // There was no original, so there is nothing to back up.
    expect(existsSync(backup)).toBe(false);

    write('{"theme":"dark","permissions":{"deny":["z"]}}');
    expect(w.add(['mcp(d/*)'])).toEqual(['mcp(d/*)']);
    expect(read()).toEqual({ theme: 'dark', permissions: { deny: ['z'], allow: ['mcp(d/*)'] } });
    write('{"theme":"dark"}');
    expect(w.add(['mcp(e/*)'])).toEqual(['mcp(e/*)']);
    expect(read()).toEqual({ theme: 'dark', permissions: { allow: ['mcp(e/*)'] } });
  });

  it('refuses a malformed or misshapen file, with a translated message, and writes nothing', () => {
    const { home, file, backup, write } = fixtureHome();
    const w = new AgyGrantWriter(home);
    const bad = [
      '{not json',
      '',
      '[]',
      'null',
      '"text"',
      '{"permissions": []}',
      '{"permissions": "all"}',
      '{"permissions": null}',
      '{"permissions": {"allow": "mcp(x/*)"}}',
      '{"permissions": {"allow": null}}',
      '{"permissions": {"allow": ["ok", 1]}}',
      '{"permissions": {"allow": {"a": "b"}}}',
    ];
    for (const text of bad) {
      write(text);
      for (const act of [() => w.add(['mcp(c7/*)']), () => w.remove(['mcp(c7/*)'])]) {
        let thrown: unknown;
        try {
          act();
        } catch (error) {
          thrown = error;
        }
        expect(thrown, text).toBeInstanceOf(DomainError);
        expect((thrown as DomainError).message, text).toContain('settings.json');
        expect((thrown as DomainError).message, text).not.toContain('srv_mcp');
      }
      expect(readFileSync(file, 'utf8'), text).toBe(text);
      expect(existsSync(backup), text).toBe(false);
    }
    expect(readdirSync(dirname(file))).toEqual(['settings.json']);
  });

  it('does not touch the file when there is nothing to change', () => {
    const { home, file, backup, write } = fixtureHome();
    const original = '{ "permissions": { "allow": ["a"] },\n "x": 1 }';
    write(original);
    const w = new AgyGrantWriter(home);
    expect(w.add(['a'])).toEqual([]);
    expect(w.add([])).toEqual([]);
    w.remove(['not-there']);
    w.remove([]);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(existsSync(backup)).toBe(false);

    // Removing from a file that is not there creates nothing; with no rules a broken file is not even read.
    const empty = new AgyGrantWriter(join(dir!, 'elsewhere'));
    empty.remove(['a']);
    expect(existsSync(join(dir!, 'elsewhere'))).toBe(false);
    write('{broken');
    expect(() => w.remove([])).not.toThrow();
  });

  it('backs the file up once before the first change, and never overwrites that backup', () => {
    const { home, file, backup, read, write } = fixtureHome();
    const original = '{\n    "permissions": { "allow": ["command(ls)"] },\n    "theme": "dark"\n}\n';
    write(original);
    chmodSync(file, 0o640);
    const w = new AgyGrantWriter(home);

    w.add(['mcp(c7/*)']);
    expect(readFileSync(backup, 'utf8')).toBe(original);
    expect(statSync(backup).mode & 0o777).toBe(0o640);

    w.add(['mcp(d/*)']);
    w.remove(['mcp(c7/*)']);
    expect(readFileSync(backup, 'utf8')).toBe(original);
    expect(read().permissions.allow).toEqual(['command(ls)', 'mcp(d/*)']);
  });

  it('keeps the mode of an existing file, leaves no temporary file, and keeps a symlink a symlink', () => {
    const { home, file, read, write } = fixtureHome();
    write('{"permissions":{"allow":[]}}');
    chmodSync(file, 0o644);
    const w = new AgyGrantWriter(home);
    w.add(['mcp(a/*)']);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(readdirSync(dirname(file)).sort()).toEqual(['settings.json', 'settings.json.orqestria-backup']);

    // A settings file kept in a dotfiles folder and linked into place stays linked: the target is rewritten.
    const real = join(dir!, 'dotfiles', 'settings.json');
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(real, '{"permissions":{"allow":["keep"]}}');
    const linkedHome = join(dir!, 'linked-home');
    const link = join(linkedHome, '.gemini', 'antigravity-cli', 'settings.json');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(real, link);
    new AgyGrantWriter(linkedHome).add(['mcp(b/*)']);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).permissions.allow).toEqual(['keep', 'mcp(b/*)']);
    expect(read().permissions.allow).toEqual(['mcp(a/*)']);
  });

  it('says so, and changes nothing, when the settings path is not a file', () => {
    const { home, file } = fixtureHome();
    mkdirSync(file, { recursive: true });
    const w = new AgyGrantWriter(home);
    for (const act of [() => w.add(['mcp(c7/*)']), () => w.remove(['mcp(c7/*)'])]) {
      expect(act).toThrow(DomainError);
      expect(act).toThrow(/settings\.json/);
    }
    expect(readdirSync(file)).toEqual([]);
    expect(readdirSync(dirname(file))).toEqual(['settings.json']);
  });
});

describe('the Antigravity grants of an installed MCP server', () => {
  const remote: McpServerSpec = { name: 'context7', description: 'Library docs', kind: 'remote', url: 'https://mcp.example.test/mcp' };

  /**
   * The CLIs are fakes that list what their `mcp add` added (as a CLI does) and nothing else; `listed`
   * is that list, which a test can change as the person would in the CLI itself.
   */
  async function setup() {
    const fixture = fixtureHome();
    const listed: Partial<Record<ProviderId, string[]>> = {};
    let adding = '';
    const lister = vi.fn<typeof listMcp>(async (adapter) => ({
      provider: adapter.id,
      servers: (listed[adapter.id] ?? []).map((name) => ({ name, kind: 'own' as const, transport: 'http' as const, host: null, status: 'on' as const })),
      skipped: 0,
      checkedAt: new Date().toISOString(),
    }));
    const providerOf = (binary: string) => (({ claude: 'claude-code', codex: 'codex', agy: 'antigravity' }) as Record<string, ProviderId>)[binary]!;
    const runner = vi.fn<CliRunner>(async (binary, args) => {
      const provider = providerOf(binary);
      if (args[1] === 'add') listed[provider] = [...(listed[provider] ?? []), adding];
      if (args[1] === 'remove') listed[provider] = (listed[provider] ?? []).filter((name) => name !== args.at(-1));
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    });
    const rt = makeRuntime(dir!, {}, { mcpList: lister, mcpHome: fixture.home, mcpRun: runner });
    runtimes.push(rt);
    const project = await rt.projects.register({ repoPath: await makeRepo(dir!) }, 'test');
    const install = (spec: McpServerSpec, chosen: ProviderId[]) => {
      adding = spec.name;
      return rt.mcpInstall.install(project.id, { spec, providers: chosen, source: 'form' }, 'test');
    };
    const policyRows = (name = remote.name) => rt.db.prepare("SELECT provider, server_name, project_id, mode, allowed, tools, grants_written FROM mcp_tool_policies WHERE server_name = ? ORDER BY provider").all(name) as unknown as Array<{ provider: string; server_name: string; project_id: string | null; mode: string; allowed: string; tools: string; grants_written: string }>;
    return { ...fixture, rt, project, runner, listed, install, policyRows };
  }

  it('an Antigravity install writes mcp(<name>/*) and its removal takes it away', async () => {
    const { rt, project, file, backup, read, write, install, policyRows } = await setup();
    write(JSON.stringify({ permissions: { allow: ['command(ls)'] }, theme: 'dark' }));

    expect(await install(remote, ['antigravity'])).toEqual([{ provider: 'antigravity', outcome: 'installed' }]);
    expect(read()).toEqual({ permissions: { allow: ['command(ls)', 'mcp(context7/*)'] }, theme: 'dark' });
    expect(existsSync(backup)).toBe(true);
    // The policy row is created with mode "all" and remembers what was written; it is shared (no project).
    expect(policyRows()).toEqual([{ provider: 'antigravity', server_name: 'context7', project_id: null, mode: 'all', allowed: '[]', tools: '[]', grants_written: '["mcp(context7/*)"]' }]);

    const [installed] = rt.mcpInstall.installs();
    expect(await rt.mcpInstall.remove(project.id, installed!.id, 'test')).toEqual({ provider: 'antigravity', outcome: 'removed' });
    expect(read()).toEqual({ permissions: { allow: ['command(ls)'] }, theme: 'dark' });
    expect(policyRows()).toEqual([]);
    expect(rt.mcpInstall.installs()).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });

  it('creates the settings file when there is none, and writes nothing for the other CLIs', async () => {
    const { rt, project, home, file, read, install, policyRows } = await setup();
    // Claude Code and Codex never touch the Antigravity file or its policy rows.
    expect(await install(remote, ['claude-code', 'codex'])).toEqual([{ provider: 'claude-code', outcome: 'installed' }, { provider: 'codex', outcome: 'installed' }]);
    expect(existsSync(file)).toBe(false);
    expect(policyRows()).toEqual([]);
    for (const installed of rt.mcpInstall.installs()) await rt.mcpInstall.remove(project.id, installed.id, 'test');
    expect(existsSync(file)).toBe(false);

    expect(await install(remote, ['antigravity'])).toEqual([{ provider: 'antigravity', outcome: 'installed' }]);
    expect(read()).toEqual({ permissions: { allow: ['mcp(context7/*)'] } });
    expect(existsSync(join(home, '.gemini', 'antigravity-cli', 'settings.json.orqestria-backup'))).toBe(false);
  });

  it('does not record, and never removes, a rule the person already had', async () => {
    const { rt, project, read, write, install, policyRows } = await setup();
    write(JSON.stringify({ permissions: { allow: ['mcp(context7/*)', 'command(ls)'] } }));

    expect(await install(remote, ['antigravity'])).toEqual([{ provider: 'antigravity', outcome: 'installed' }]);
    expect(read().permissions.allow).toEqual(['mcp(context7/*)', 'command(ls)']);
    expect(policyRows()).toEqual([]);

    const [installed] = rt.mcpInstall.installs();
    expect(await rt.mcpInstall.remove(project.id, installed!.id, 'test')).toEqual({ provider: 'antigravity', outcome: 'removed' });
    expect(read().permissions.allow).toEqual(['mcp(context7/*)', 'command(ls)']);
  });

  it('starts a server it installs again at All tools: the rules recorded for the old one go, and only mcp(<name>/*) is written', async () => {
    const { rt, project, read, write, install, policyRows } = await setup();
    // A policy of an earlier context7, narrowed to one tool, whose rule Orqestria wrote; the person removed the server by hand.
    write(JSON.stringify({ permissions: { allow: ['command(ls)', 'mcp(context7/old)'] } }));
    rt.db.prepare("INSERT INTO mcp_tool_policies (provider, server_name, project_id, mode, allowed, tools, grants_written, updated_at) VALUES ('antigravity', 'context7', NULL, 'choose', '[\"old\"]', '[{\"name\":\"old\",\"description\":\"\",\"readOnly\":true}]', '[\"mcp(context7/old)\"]', ?)").run(new Date().toISOString());

    expect(await install(remote, ['antigravity'])).toEqual([{ provider: 'antigravity', outcome: 'installed' }]);
    expect(read().permissions.allow).toEqual(['command(ls)', 'mcp(context7/*)']);
    expect(policyRows()).toEqual([{ provider: 'antigravity', server_name: 'context7', project_id: null, mode: 'all', allowed: '[]', tools: '[]', grants_written: '["mcp(context7/*)"]' }]);
    // What the Tools dialog shows and a run gets agree with the file: all tools.
    expect(rt.mcpTools.allowedTools(rt.mcpTools.get('antigravity', 'context7', null))).toBe('all');

    // Everything it recorded goes back on remove.
    const [installed] = rt.mcpInstall.installs();
    await rt.mcpInstall.remove(project.id, installed!.id, 'test');
    expect(read().permissions.allow).toEqual(['command(ls)']);
    expect(policyRows()).toEqual([]);
  });

  it('keeps recording the old rules it could not take out, so a later change can still take them back', async () => {
    const { rt, write, install, policyRows } = await setup();
    write('{not json');
    rt.db.prepare("INSERT INTO mcp_tool_policies (provider, server_name, project_id, mode, allowed, grants_written, updated_at) VALUES ('antigravity', 'context7', NULL, 'choose', '[\"old\"]', '[\"mcp(context7/old)\"]', ?)").run(new Date().toISOString());

    const [result] = await install(remote, ['antigravity']);
    expect(result).toMatchObject({ provider: 'antigravity', outcome: 'failed' });
    expect(result!.reason).toContain('Antigravity installed the server');
    // At All tools, as a new server is, and the rule still in the file stays Orqestria's.
    expect(policyRows()).toEqual([{ provider: 'antigravity', server_name: 'context7', project_id: null, mode: 'all', allowed: '[]', tools: '[]', grants_written: '["mcp(context7/old)"]' }]);
    expect(rt.mcpInstall.installs().map((i) => i.provider)).toEqual(['antigravity']);
  });

  it('takes back the recorded rules of a server the person removed in Antigravity, once a listing shows it gone', async () => {
    const { rt, project, read, write, listed, install, policyRows } = await setup();
    write(JSON.stringify({ permissions: { allow: ['command(ls)'] } }));
    await install(remote, ['antigravity']);
    expect(read().permissions.allow).toEqual(['command(ls)', 'mcp(context7/*)']);

    // A file that cannot be changed keeps the install (and its record) for the next listing.
    listed.antigravity = ['hand-made'];
    write('{broken by hand');
    await rt.mcp.refresh(project.id, 'antigravity', 'test');
    expect(rt.mcpInstall.installs()).toHaveLength(1);
    expect(policyRows()).toHaveLength(1);

    write(JSON.stringify({ permissions: { allow: ['command(ls)', 'mcp(context7/*)', 'mcp(context7/mine)'] } }));
    await rt.mcp.refresh(project.id, 'antigravity', 'test');
    expect(rt.mcpInstall.installs()).toEqual([]);
    expect(policyRows()).toEqual([]);
    // Only the rule Orqestria wrote: the person's own one for that server stays.
    expect(read().permissions.allow).toEqual(['command(ls)', 'mcp(context7/mine)']);
  });

  it('keeps the rules of every install when Antigravity lists no server at all: an empty list proves nothing', async () => {
    const { rt, project, read, write, listed, install, policyRows } = await setup();
    write(JSON.stringify({ permissions: { allow: ['command(ls)'] } }));
    await install(remote, ['antigravity']);
    listed.antigravity = [];

    await rt.mcp.refresh(project.id, 'antigravity', 'test');

    expect(rt.mcpInstall.installs()).toHaveLength(1);
    expect(policyRows()).toHaveLength(1);
    expect(read().permissions.allow).toEqual(['command(ls)', 'mcp(context7/*)']);
  });

  it('removes a server the person removed in Antigravity without running agy, and says which rule is left when the file cannot be changed', async () => {
    const { rt, project, file, runner, listed, write, install, policyRows } = await setup();
    await install(remote, ['antigravity']);
    listed.antigravity = ['hand-made'];
    write('{broken by hand');
    runner.mockClear();

    const result = await rt.mcpInstall.remove(project.id, rt.mcpInstall.installs()[0]!.id, 'test');

    expect(result).toMatchObject({ provider: 'antigravity', outcome: 'removed' });
    expect(result.reason).toContain('context7 was no longer in Antigravity; Orqestria forgot it.');
    expect(result.reason).toContain('mcp(context7/*)');
    expect(result.reason).toContain('settings.json');
    expect(runner).not.toHaveBeenCalled();
    expect(rt.mcpInstall.installs()).toEqual([]);
    expect(policyRows()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{broken by hand');
  });

  it('reports a grant that could not be written as that CLI failing, and keeps the install and the other CLIs', async () => {
    const { rt, project, file, backup, write, read, install, policyRows } = await setup();
    write('{not json');

    const results = await install(remote, ['codex', 'antigravity', 'claude-code']);

    expect(results.map((r) => [r.provider, r.outcome])).toEqual([['codex', 'installed'], ['antigravity', 'failed'], ['claude-code', 'installed']]);
    expect(results[1]!.reason).toContain('Antigravity installed the server');
    expect(results[1]!.reason).toContain('settings.json');
    expect(results[1]!.reason).not.toContain('srv_mcp');
    // The server IS installed: the row stays so it can be removed once the file is fixed. Nothing was recorded or written.
    expect(rt.mcpInstall.installs().map((i) => i.provider)).toEqual(['codex', 'antigravity', 'claude-code']);
    expect(readFileSync(file, 'utf8')).toBe('{not json');
    expect(existsSync(backup)).toBe(false);
    expect(policyRows()).toEqual([]);

    // Fixed by hand, the server can be removed; there is nothing of Orqestria's to take out of the file.
    write('{"permissions":{"allow":["command(ls)"]}}');
    const agy = rt.mcpInstall.installs().find((i) => i.provider === 'antigravity')!;
    expect(await rt.mcpInstall.remove(project.id, agy.id, 'test')).toEqual({ provider: 'antigravity', outcome: 'removed' });
    expect(read().permissions.allow).toEqual(['command(ls)']);
    expect(rt.mcpInstall.installs().map((i) => i.provider)).toEqual(['codex', 'claude-code']);
  });

  it('removes the server even when its grant can no longer be taken out, and says which rule is left', async () => {
    const { rt, project, file, write, install, policyRows } = await setup();
    await install(remote, ['antigravity']);
    expect(policyRows()).toHaveLength(1);
    write('{broken by hand');

    const [installed] = rt.mcpInstall.installs();
    const result = await rt.mcpInstall.remove(project.id, installed!.id, 'test');

    expect(result).toMatchObject({ provider: 'antigravity', outcome: 'removed' });
    expect(result.reason).toContain('mcp(context7/*)');
    expect(result.reason).toContain('settings.json');
    // The CLI no longer has the server, so Orqestria forgets it too; the file is left exactly as the person has it.
    expect(rt.mcpInstall.installs()).toEqual([]);
    expect(policyRows()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{broken by hand');
  });

  it('does not write a grant when the CLI install itself fails', async () => {
    const { rt, runner, file, install, policyRows } = await setup();
    runner.mockImplementationOnce(async () => ({ exitCode: 1, stdout: '', stderr: 'boom', timedOut: false }));
    expect(await install(remote, ['antigravity'])).toEqual([{ provider: 'antigravity', outcome: 'failed', reason: 'boom' }]);
    expect(existsSync(file)).toBe(false);
    expect(policyRows()).toEqual([]);
    expect(rt.mcpInstall.installs()).toEqual([]);
  });
});
