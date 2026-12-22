/**
 * The config fields read from the CLIs' own files, against a fixture home in a temp dir. The
 * definitions carry `SECRET-TOKEN` where a real file would carry a token: only
 * `claudeServerDefinitions` may return it, and only for the servers it was asked for.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { antigravityGrants, claudeOwnServerScopes, claudeServerDefinitions, claudeSettingsModel, codexPluginServers } from '../src/index.ts';

let root: string;
let home: string;
let repo: string;
/** A repo path with no `.mcp.json` (the directory does not even exist). */
let bareRepo: string;
let emptyHome: string;
let brokenJsonHome: string;

const localSharedDefinition = { type: 'stdio', command: 'local-shared', env: { TOKEN: 'SECRET-TOKEN' } };

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'orq-mcpconfig-'));
  home = join(root, 'home');
  repo = join(root, 'work', 'repo');
  bareRepo = join(root, 'work', 'bare');
  emptyHome = join(root, 'empty-home');
  brokenJsonHome = join(root, 'broken-home');
  mkdirSync(emptyHome, { recursive: true });

  writeJson(join(home, '.claude.json'), {
    mcpServers: { a: { type: 'stdio', command: 'a' }, shared: { type: 'stdio', command: 'user-shared' } },
    projects: {
      [repo]: {
        mcpServers: { shared: localSharedDefinition, b: { type: 'http', url: 'https://b.example/mcp' } },
        disabledMcpjsonServers: ['c'],
        enabledMcpjsonServers: ['d'],
      },
      [join(root, 'work', 'other')]: { mcpServers: { elsewhere: { type: 'stdio', command: 'elsewhere' } } },
    },
  });
  writeJson(join(repo, '.mcp.json'), { mcpServers: { c: { type: 'stdio', command: 'c' }, d: { type: 'stdio', command: 'd' } } });
  writeJson(join(home, '.claude', 'settings.json'), { model: 'opus', theme: 'dark' });
  writeJson(join(home, '.gemini', 'config', 'config.json'), {
    userSettings: {
      globalPermissionGrants: {
        allow: ['command(ls)', 'read_file(~/x/.env)', 'mcp(blender/get_scene_info)', 'mcp(blender/execute_blender_code)', 'mcp(context7/*)'],
      },
    },
  });

  writeJson(join(brokenJsonHome, '.claude.json'), '{ "mcpServers": ');
  writeJson(join(brokenJsonHome, '.claude', 'settings.json'), '{ "model": ');
  writeJson(join(brokenJsonHome, '.gemini', 'config', 'config.json'), '{ "userSettings": ');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('claude own servers', () => {
  it('scopes them: user, local for this repo, .mcp.json, and off here', () => {
    expect(claudeOwnServerScopes(home, repo)).toEqual({
      a: { scope: 'user', offHere: false },
      shared: { scope: 'local', offHere: false },
      b: { scope: 'local', offHere: false },
      c: { scope: 'project', offHere: true, approvedHere: false },
      d: { scope: 'project', offHere: false, approvedHere: true },
    });
  });

  it('takes local servers of the asked repo only, and looks the path up exactly as passed', () => {
    const other = claudeOwnServerScopes(home, join(root, 'work', 'other'));
    expect(other).toEqual({ a: { scope: 'user', offHere: false }, shared: { scope: 'user', offHere: false }, elsewhere: { scope: 'local', offHere: false } });
    // A path spelled differently finds no local entry (nothing is resolved or normalised), but .mcp.json is still read from it.
    expect(claudeOwnServerScopes(home, `${repo}/`)).toEqual({
      a: { scope: 'user', offHere: false },
      shared: { scope: 'user', offHere: false },
      c: { scope: 'project', offHere: false, approvedHere: false },
      d: { scope: 'project', offHere: false, approvedHere: false },
    });
  });

  it('lets local win over project and project over user, and only a project server is off here', () => {
    const tied = join(root, 'tied-home');
    const tiedRepo = join(root, 'tied-repo');
    writeJson(join(tied, '.claude.json'), {
      mcpServers: { x: { command: 'user' }, y: { command: 'user' }, z: { command: 'user' } },
      projects: { [tiedRepo]: { mcpServers: { x: { command: 'local' } }, disabledMcpjsonServers: ['x', 'y', 'z'] } },
    });
    writeJson(join(tiedRepo, '.mcp.json'), { mcpServers: { x: { command: 'project' }, y: { command: 'project' } } });
    expect(claudeOwnServerScopes(tied, tiedRepo)).toEqual({
      x: { scope: 'local', offHere: false },
      y: { scope: 'project', offHere: true, approvedHere: false },
      z: { scope: 'user', offHere: false },
    });
    expect(claudeServerDefinitions(tied, tiedRepo, ['x', 'y', 'z'])).toEqual({ x: { command: 'local' }, y: { command: 'project' }, z: { command: 'user' } });
  });

  it('says which .mcp.json servers the person approved for this repo, one by one or all at once', () => {
    const approving = join(root, 'approving-home');
    const approvedRepo = join(root, 'approved-repo');
    writeJson(join(approvedRepo, '.mcp.json'), { mcpServers: { p: { command: 'p' }, q: { command: 'q' } } });
    const scopes = (entry: unknown) => {
      writeJson(join(approving, '.claude.json'), { projects: { [approvedRepo]: entry } });
      return claudeOwnServerScopes(approving, approvedRepo);
    };
    expect(scopes({ enableAllProjectMcpServers: true, disabledMcpjsonServers: ['q'] })).toEqual({
      p: { scope: 'project', offHere: false, approvedHere: true },
      // Approved by "all", and still off here: the caller needs both answers.
      q: { scope: 'project', offHere: true, approvedHere: true },
    });
    expect(scopes({ enabledMcpjsonServers: ['q', 7] })).toEqual({ p: { scope: 'project', offHere: false, approvedHere: false }, q: { scope: 'project', offHere: false, approvedHere: true } });
    // Only a real `true` approves them all; a list that is no list approves none.
    for (const entry of [{ enableAllProjectMcpServers: 'true' }, { enabledMcpjsonServers: 'p' }, {}, null]) {
      expect(Object.values(scopes(entry)).map((s) => s.approvedHere), JSON.stringify(entry)).toEqual([false, false]);
    }
  });

  // Claude Code 2.1.289 keeps these answers in its settings files and moves the ~/.claude.json ones there.
  it('reads the approvals from the settings files, and an approval in the repository only as the person\'s own file', () => {
    const settingsHome = join(root, 'settings-home');
    const settingsRepo = join(root, 'settings-repo');
    writeJson(join(settingsRepo, '.mcp.json'), { mcpServers: { p: { command: 'p' }, q: { command: 'q' }, r: { command: 'r' } } });
    writeJson(join(settingsHome, '.claude.json'), { projects: { [settingsRepo]: { enabledMcpjsonServers: [], disabledMcpjsonServers: [] } } });
    // The person's own: ~/.claude/settings.json approves p.
    writeJson(join(settingsHome, '.claude', 'settings.json'), { enabledMcpjsonServers: ['p'] });
    // The repository's shared settings cannot approve anything, but they can turn a server off.
    writeJson(join(settingsRepo, '.claude', 'settings.json'), { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['r'] });
    // .claude/settings.local.json approves q, which counts only while git does not track the file: the caller checks.
    writeJson(join(settingsRepo, '.claude', 'settings.local.json'), { enabledMcpjsonServers: ['q'] });
    expect(claudeOwnServerScopes(settingsHome, settingsRepo)).toEqual({
      p: { scope: 'project', offHere: false, approvedHere: true },
      q: { scope: 'project', offHere: false, approvedHere: false, approvedInLocalSettings: true },
      r: { scope: 'project', offHere: true, approvedHere: false },
    });
    writeJson(join(settingsRepo, '.claude', 'settings.local.json'), { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['p'] });
    writeJson(join(settingsHome, '.claude', 'settings.json'), { enableAllProjectMcpServers: true });
    expect(claudeOwnServerScopes(settingsHome, settingsRepo)).toEqual({
      p: { scope: 'project', offHere: true, approvedHere: true, approvedInLocalSettings: true },
      q: { scope: 'project', offHere: false, approvedHere: true, approvedInLocalSettings: true },
      r: { scope: 'project', offHere: true, approvedHere: true, approvedInLocalSettings: true },
    });
  });

  it('copies only the asked definitions, local first', () => {
    expect(Object.keys(claudeServerDefinitions(home, repo, ['shared', 'd', 'missing']))).toEqual(['shared', 'd']);
    expect(claudeServerDefinitions(home, repo, ['shared']).shared).toEqual(localSharedDefinition);
    expect(claudeServerDefinitions(home, repo, ['b'])).toEqual({ b: { type: 'http', url: 'https://b.example/mcp' } });
    expect(claudeServerDefinitions(home, repo, [])).toEqual({});
  });

  it('never mistakes an object built-in for a server name', () => {
    expect(claudeServerDefinitions(home, repo, ['constructor', 'toString', '__proto__'])).toEqual({});
  });

  it('skips entries that are not server objects', () => {
    const odd = join(root, 'odd-home');
    writeJson(join(odd, '.claude.json'), { mcpServers: { ok: { command: 'ok' }, nothing: null, text: 'node', list: [] } });
    expect(claudeOwnServerScopes(odd, bareRepo)).toEqual({ ok: { scope: 'user', offHere: false } });
  });

  it('returns empty results for missing or broken files', () => {
    expect(claudeOwnServerScopes(emptyHome, bareRepo)).toEqual({});
    expect(claudeOwnServerScopes(brokenJsonHome, bareRepo)).toEqual({});
    expect(claudeServerDefinitions(emptyHome, bareRepo, ['a'])).toEqual({});
    expect(claudeServerDefinitions(brokenJsonHome, bareRepo, ['a'])).toEqual({});
  });

  it('reads the repo .mcp.json without the home file, and a broken .mcp.json as empty', () => {
    expect(claudeOwnServerScopes(emptyHome, repo)).toEqual({ c: { scope: 'project', offHere: false, approvedHere: false }, d: { scope: 'project', offHere: false, approvedHere: false } });
    expect(claudeServerDefinitions(brokenJsonHome, repo, ['d'])).toEqual({ d: { type: 'stdio', command: 'd' } });
    const brokenRepo = join(root, 'work', 'broken-repo');
    writeJson(join(brokenRepo, '.mcp.json'), '{ "mcpServers": ');
    expect(claudeOwnServerScopes(home, brokenRepo)).toEqual({ a: { scope: 'user', offHere: false }, shared: { scope: 'user', offHere: false } });
  });
});

describe('claude settings model', () => {
  it('reads the settings model, or null', () => {
    expect(claudeSettingsModel(home)).toBe('opus');
    expect(claudeSettingsModel(emptyHome)).toBeNull();
    expect(claudeSettingsModel(brokenJsonHome)).toBeNull();
  });

  it('reads null when the model is unset, empty or not text', () => {
    for (const [name, settings] of [['unset', { theme: 'dark' }], ['empty', { model: '' }], ['number', { model: 4 }], ['list', ['opus']]] as const) {
      const h = join(root, `model-${name}`);
      writeJson(join(h, '.claude', 'settings.json'), settings);
      expect(claudeSettingsModel(h), name).toBeNull();
    }
  });
});

describe('antigravity grants', () => {
  it('reads grants per server and ignores every other entry', () => {
    expect(antigravityGrants(home)).toEqual({ blender: ['get_scene_info', 'execute_blender_code'], context7: 'all' });
  });

  it('counts mcp(<server>/*) as all tools, and it beats per-tool entries in any order', () => {
    const h = join(root, 'grants-home');
    writeJson(join(h, '.gemini', 'config', 'config.json'), {
      userSettings: {
        globalPermissionGrants: {
          allow: ['mcp(first/a)', 'mcp(first/*)', 'mcp(second/b)', 'mcp(second/*)', 'mcp(third/x)', 'mcp(third/y)', 'mcp(third/x)', 'mcp(fourth/z)'],
        },
      },
    });
    expect(antigravityGrants(h)).toEqual({ first: 'all', second: 'all', third: ['x', 'y'], fourth: ['z'] });
  });

  // agy 1.4.2 matches a rule against `<server>/<tool>` (its denial reads `user denied permission for
  // mcp(context7/resolve-library-id)`, the matcher is a glob) and every rule it documents has that shape:
  // mcp(<server>/<tool>), mcp(<server>/*), mcp(*). A bare server name was never seen to grant anything, and a
  // grant that is not one makes the run end at its first call, so it does not count.
  it('does not count mcp(<server>) or mcp(*) as a grant', () => {
    const h = join(root, 'grants-bare-home');
    writeJson(join(h, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(bare)', 'mcp(*)', 'mcp(bare2)', 'mcp(bare2/t)', 'mcp(ok/*)'] } } });
    expect(antigravityGrants(h)).toEqual({ bare2: ['t'], ok: 'all' });
  });

  // agy 1.4.2 loads two files and names the second in its headless denial ("under permissions.allow in
  // settings.json"): its log says `shared config permissions … from ~/.gemini/config/config.json` and
  // `CLI settings initialized: permissions=&{Allow:[…] Deny:[…] Ask:[]}` for ~/.gemini/antigravity-cli/settings.json.
  it('also reads permissions.allow of the CLI settings, and merges it with the shared config', () => {
    const h = join(root, 'grants-cli-home');
    writeJson(join(h, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(blender/get_scene_info)', 'mcp(alpha/a)', 'command(ls)'] } } });
    writeJson(join(h, '.gemini', 'antigravity-cli', 'settings.json'), {
      permissions: { allow: ['mcp(blender/execute_blender_code)', 'mcp(alpha/*)', 'read_file(~/x/.env)', 'mcp(solo/t)'], deny: ['mcp(denied/*)'], ask: ['mcp(asked/*)'] },
      toolPermission: 'request-review',
    });
    expect(antigravityGrants(h)).toEqual({ blender: ['get_scene_info', 'execute_blender_code'], alpha: 'all', solo: ['t'] });
  });

  it('reads the CLI settings when there is no shared config, and keeps the shared grants when the settings are broken or misshapen', () => {
    const only = join(root, 'grants-cli-only-home');
    writeJson(join(only, '.gemini', 'antigravity-cli', 'settings.json'), { permissions: { allow: ['mcp(solo/*)'] } });
    expect(antigravityGrants(only)).toEqual({ solo: 'all' });

    const shared = { userSettings: { globalPermissionGrants: { allow: ['mcp(kept/t)'] } } };
    for (const [name, settings] of [['broken', '{ "permissions": '], ['no-permissions', { theme: 'dark' }], ['allow-not-a-list', { permissions: { allow: 'mcp(a/b)' } }], ['permissions-not-an-object', { permissions: ['mcp(a/b)'] }]] as const) {
      const h = join(root, `grants-cli-${name}-home`);
      writeJson(join(h, '.gemini', 'config', 'config.json'), shared);
      writeJson(join(h, '.gemini', 'antigravity-cli', 'settings.json'), settings);
      expect(antigravityGrants(h), name).toEqual({ kept: ['t'] });
    }
  });

  // Orqestria's own rules (the ones it recorded writing) are taken out once each, so what is left are the person's.
  it('leaves out the given rules, one occurrence each', () => {
    const h = join(root, 'grants-except-home');
    writeJson(join(h, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: ['mcp(a/x)', 'mcp(b/*)'] } } });
    writeJson(join(h, '.gemini', 'antigravity-cli', 'settings.json'), { permissions: { allow: ['mcp(a/x)', 'mcp(a/y)', 'mcp(c/*)'] } });
    expect(antigravityGrants(h, ['mcp(a/x)', 'mcp(c/*)', 'mcp(z/*)'])).toEqual({ a: ['x', 'y'], b: 'all' });
    expect(antigravityGrants(h, ['mcp(a/x)', 'mcp(a/x)', 'mcp(a/y)'])).toEqual({ b: 'all', c: 'all' });
    expect(antigravityGrants(h)).toEqual({ a: ['x', 'y'], b: 'all', c: 'all' });
  });

  it('ignores entries that are not mcp grants or have no server or tool', () => {
    const h = join(root, 'grants-odd-home');
    writeJson(join(h, '.gemini', 'config', 'config.json'), {
      userSettings: { globalPermissionGrants: { allow: ['mcp()', 'mcp(/tool)', 'mcp(server/)', 'mcp(ok/t', 'xmcp(no/t)', 'mcp(no/t)x', 7, null, { a: 1 }, 'mcp(ok/t)'] } },
    });
    expect(antigravityGrants(h)).toEqual({ ok: ['t'] });
  });

  it('returns empty results for missing or broken files', () => {
    expect(antigravityGrants(emptyHome)).toEqual({});
    expect(antigravityGrants(brokenJsonHome)).toEqual({});
    const h = join(root, 'grants-shape-home');
    writeJson(join(h, '.gemini', 'config', 'config.json'), { userSettings: { globalPermissionGrants: { allow: 'mcp(a/b)' } } });
    expect(antigravityGrants(h)).toEqual({});
  });
});

describe('codex plugin servers', () => {
  /** A copy of a plugin in Codex's cache, `.codex/plugins/cache/<marketplace>/<plugin>/<version>/`, with these files. */
  function plugin(h: string, id: string, version: string, files: Record<string, unknown>): void {
    const [name, marketplace] = id.split('@') as [string, string];
    for (const [file, value] of Object.entries(files)) writeJson(join(h, '.codex', 'plugins', 'cache', marketplace, name, version, file), value);
  }
  const secret = { command: 'node', env: { TOKEN: 'SECRET-TOKEN' } };

  it('reads the servers of the plugins config.toml has on, from every way a manifest names them', () => {
    const h = join(root, 'codex-home');
    writeJson(join(h, '.codex', 'config.toml'), [
      'model = "gpt-6-sol"',
      '[mcp_servers.freshdesk]',
      'enabled = false',
      '[plugins."adobe@official"]',
      'enabled = true',
      '[plugins."split@market"]',
      'enabled = true',
      '[plugins."split@market".extra]',
      'enabled = false',
      "[plugins.'inline@market']",
      '[plugins."wrapped@market"] # a comment',
      'enabled = true',
      '[plugins."off@market"]',
      'enabled = false',
      '[plugins."escape@market"]',
      '[plugins."skills@market"]',
      '[plugins."missing@market"]',
      '[plugins."a/b@market"]',
      '[plugins."noat"]',
      '[[plugins."array@market"]]',
      '',
    ].join('\n'));
    // A Claude plugin with no mcpServers in its manifest: Codex reads its .mcp.json.
    plugin(h, 'adobe@official', '3.2.0', { '.claude-plugin/plugin.json': { name: 'adobe', skills: './skills' }, '.mcp.json': { mcpServers: { Adobe: { type: 'http', url: 'https://adobe.example/mcp' } } } });
    // Two copies: a manifest naming a file, and one with no manifest at all; both count.
    plugin(h, 'split@market', '1.0.0', { '.codex-plugin/plugin.json': { name: 'split', mcpServers: './config/servers.json' }, 'config/servers.json': { mcpServers: { one: secret, two: secret, junk: 'text' } } });
    plugin(h, 'split@market', 'latest', { '.mcp.json': { mcpServers: { three: secret } } });
    plugin(h, 'inline@market', '1', { '.codex-plugin/plugin.json': { mcpServers: { inline: secret, notAServer: 'x' } } });
    plugin(h, 'wrapped@market', '1', { '.codex-plugin/plugin.json': { mcpServers: { mcpServers: { wrapped: secret } } } });
    plugin(h, 'off@market', '1', { '.mcp.json': { mcpServers: { off: secret } } });
    plugin(h, 'escape@market', '1', { '.codex-plugin/plugin.json': { mcpServers: '../../outside.json' } });
    writeJson(join(h, '.codex', 'plugins', 'cache', 'market', 'outside.json'), { mcpServers: { outside: secret } });
    plugin(h, 'skills@market', '1', { '.codex-plugin/plugin.json': { name: 'skills', skills: './skills' } });
    plugin(h, 'array@market', '1', { '.mcp.json': { mcpServers: { array: secret } } });

    const servers = codexPluginServers(h);
    expect(servers).toEqual({
      'adobe@official': ['Adobe'],
      'split@market': ['one', 'three', 'two'],
      'inline@market': ['inline'],
      'wrapped@market': ['wrapped'],
    });
    expect(JSON.stringify(servers)).not.toContain('SECRET-TOKEN');
  });

  it('returns no plugins for a missing or broken config.toml, and skips broken manifests', () => {
    expect(codexPluginServers(emptyHome)).toEqual({});
    const h = join(root, 'codex-broken-home');
    writeJson(join(h, '.codex', 'config.toml'), '[plugins."broken@market"]\n[plugins."list@market"]\n');
    plugin(h, 'broken@market', '1', { '.codex-plugin/plugin.json': '{ "mcpServers": ', '.mcp.json': '{ "mcpServers": ' });
    plugin(h, 'list@market', '1', { '.codex-plugin/plugin.json': { mcpServers: ['./a.json', 7, '/etc/b.json'] }, 'a.json': { mcpServers: { a: secret } } });
    expect(codexPluginServers(h)).toEqual({ 'list@market': ['a'] });
  });
});
