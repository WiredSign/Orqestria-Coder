import { linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { layout } from '../src/layout.ts';
import { prepareAntigravityRunConfig, prepareSshAntigravityRunHome, READ_ONLY_COMMAND_RULES } from '../src/publish/ssh/agy.ts';

const dirs: string[] = [];
const temporary = () => { const path = mkdtempSync(join(tmpdir(), 'ssh-agy-run-home-')); dirs.push(path); return path; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
it('prepares a token-free exact bridge and four exact grants in a disposable home only', async () => {
  const home = temporary(); await prepareSshAntigravityRunHome(home); await prepareSshAntigravityRunHome(home);
  const path = join(home, '.gemini/config/mcp_config.json'); const text = readFileSync(path, 'utf8');
  expect(JSON.parse(text)).toEqual({ mcpServers: { orqestria_ssh: { command: process.execPath, args: [layout.sshAgyBridge], disabled: false } } });
  expect(text).not.toMatch(/TOKEN|Bearer|owner/); expect(statSync(path).mode & 0o777).toBe(0o600);
  const rules = JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow;
  expect(rules).toHaveLength(4); expect(rules.every((rule: string) => /^mcp\(orqestria_ssh\/[^*]+\)$/.test(rule))).toBe(true);
});
it('preserves existing per-run configuration without reading the original profile', async () => {
  const home = temporary(); mkdirSync(join(home, '.gemini/config'), { recursive: true }); mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { fixture: { command: 'fixture-command' } } }));
  writeFileSync(join(home, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ permissions: { allow: ['mcp(fixture/read)'] } }));
  await prepareSshAntigravityRunHome(home);
  expect(JSON.parse(readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8')).mcpServers.fixture.command).toBe('fixture-command');
  expect(JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow).toContain('mcp(fixture/read)');
});
it('builds only fixed built-ins and exact read grants while preserving the auth billing selector', async () => {
  const home = temporary(); mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ modelProvider: 'gemini', permissions: { allow: ['terminal(*)'] }, hooks: ['never copy'] }));
  await prepareAntigravityRunConfig(home, { images: true, context7: true }, 'read_only');
  await prepareSshAntigravityRunHome(home);
  const settings = JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8'));
  expect(settings.modelProvider).toBe('gemini'); expect(settings.hooks).toBeUndefined(); expect(settings.permissions.allow).not.toContain('terminal(*)');
  expect(settings.permissions.allow).toContain('mcp(orqestria_images/generate_image)');
  expect(settings.permissions.allow).not.toContain('mcp(orqestria_images/save_image)');
  expect(settings.permissions.allow).toContain('mcp(context7/query-docs)'); expect(settings.permissions.allow.filter((rule: string) => rule.startsWith('mcp('))).toHaveLength(7);
  const config = JSON.parse(readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8'));
  expect(config.mcpServers.orqestria_images).toEqual({ command: process.execPath, args: [layout.agyBridge] });
  expect(config.mcpServers.context7).toEqual({ serverUrl: 'https://mcp.context7.com/mcp' });
  expect(JSON.stringify(config)).not.toMatch(/env|headers|Bearer|TOKEN/);
});
it('lets a read-only run run the commands a reviewer or planner needs, and nothing that writes', async () => {
  const home = temporary(); await prepareAntigravityRunConfig(home, undefined, 'read_only');
  const allow = JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow as string[];
  for (const rule of ['command(git log)', 'command(git diff)', 'command(git status)', 'command(git show)', 'command(ls)', 'command(cat)', 'command(grep)', 'command(rg)', 'command(find)']) expect(allow).toContain(rule);
  // Coffee run 13: agy checks each part of a chain (git log && echo --- && git diff), and the speaker's recovery stopped on echo.
  for (const rule of ['command(echo)', 'command(printf)', 'command(sort)', 'command(uniq)', 'command(cut)', 'command(cd)', 'command(test)', 'command(which)', 'command(git rev-list)', 'command(git merge-base)']) expect(allow).toContain(rule);
  expect(allow.filter((rule) => rule.startsWith('command('))).toEqual(READ_ONLY_COMMAND_RULES);
  for (const rule of allow) expect(rule).not.toMatch(/command\((?:git (?:push|commit|add|reset|checkout|clean)|rm|mv|cp|npm|composer|php|sed -i|chmod|curl|wget|xargs|awk|tee|sh|bash|env)\b/);
});
it('lets a writing run run its shell commands, as a writing run on Claude or Codex does', async () => {
  // Coffee run 17: with no command rule headless agy auto-denied every command, so a lead on Gemini could install
  // nothing and run no test, and wrote its own imitation of Laravel instead. The run's isolation keeps the shell to
  // its working directory and off Orqestria's files (execution/backend.ts), as for the other CLIs.
  const written = temporary(); await prepareAntigravityRunConfig(written, undefined, 'workspace_write');
  expect(JSON.parse(readFileSync(join(written, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow).toEqual(['command(*)']);
});
it('grants image saving only to a selected writable image run, and no tools without selection', async () => {
  const home = temporary(); await prepareAntigravityRunConfig(home, { images: true }, 'workspace_write');
  expect(JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow).toEqual(['mcp(orqestria_images/generate_image)', 'mcp(orqestria_images/save_image)', 'command(*)']);
  await prepareAntigravityRunConfig(home);
  expect(JSON.parse(readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8'))).toEqual({ mcpServers: {} });
  // Without selected MCP tools, only native file reads and read-only shell commands are granted.
  expect(JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow).toEqual([...READ_ONLY_COMMAND_RULES, 'read_file(*)']);
});
it('refuses arbitrary definitions, environment, headers, grants and nonboolean selections', async () => {
  for (const input of [{ definitions: { chosen: { command: 'fixture' } } }, { env: { TOKEN: 'synthetic' } }, { headers: {} }, { allow: ['mcp(*/*)'] }, { images: 'true' }, { context7: {} }]) {
    await expect(prepareAntigravityRunConfig(temporary(), input as never)).rejects.toMatchObject({ code: 'conflict' });
  }
});
it('refuses the real home, symlinked paths, hardlinked files and malformed config without editing targets', async () => {
  await expect(prepareSshAntigravityRunHome(homedir())).rejects.toMatchObject({ code: 'conflict' });
  const home = temporary(); const outside = temporary(); symlinkSync(outside, join(home, '.gemini'));
  await expect(prepareSshAntigravityRunHome(home)).rejects.toMatchObject({ code: 'conflict' }); expect(readdirSync(outside)).toEqual([]);
  const malformed = temporary(); mkdirSync(join(malformed, '.gemini/config'), { recursive: true });
  const file = join(malformed, '.gemini/config/mcp_config.json'); writeFileSync(file, '{invalid');
  await expect(prepareSshAntigravityRunHome(malformed)).rejects.toMatchObject({ code: 'conflict' }); expect(readFileSync(file, 'utf8')).toBe('{invalid');
  writeFileSync(file, '{}'); linkSync(file, join(malformed, 'linked'));
  await expect(prepareSshAntigravityRunHome(malformed)).rejects.toMatchObject({ code: 'conflict' });
});

it('copies only selected external transports and keeps their credentials in the private config file', async () => {
  const home = temporary();
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini/config/mcp_config.json'), JSON.stringify({ mcpServers: { unrelated: { env: { TOKEN: 'unrelated-secret' } } } }));
  writeFileSync(join(home, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ modelProvider: 'gemini', hooks: ['unrelated'], permissions: { allow: ['terminal(*)'] } }));
  const originalEnvironment = process.env.MCP_SELECTED_SECRET;
  await prepareAntigravityRunConfig(home, { servers: {
    selected_stdio: { definition: { command: '/fixture/mcp', args: ['--token', 'synthetic-argument-secret'], env: { MCP_SELECTED_SECRET: 'synthetic-env-secret', API_KEY: 'synthetic-api-key' } }, tools: ['read_item'] },
    selected_http: { definition: { serverUrl: 'https://fixture.invalid/mcp?key=synthetic-url-secret', headers: { Authorization: 'Bearer synthetic-header-secret' } }, tools: ['lookup.v2'] },
  } }, 'read_only');
  const configPath = join(home, '.gemini/config/mcp_config.json');
  const settingsPath = join(home, '.gemini/antigravity-cli/settings.json');
  const configText = readFileSync(configPath, 'utf8'); const config = JSON.parse(configText);
  expect(Object.keys(config.mcpServers)).toEqual(['selected_stdio', 'selected_http']);
  expect(config.mcpServers.selected_stdio.env.MCP_SELECTED_SECRET).toBe('synthetic-env-secret');
  expect(config.mcpServers.selected_http.headers.Authorization).toBe('Bearer synthetic-header-secret');
  expect(configText).not.toContain('unrelated-secret');
  expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ modelProvider: 'gemini', permissions: { allow: ['mcp(selected_stdio/read_item)', 'mcp(selected_http/lookup.v2)', ...READ_ONLY_COMMAND_RULES, 'read_file(*)'] } });
  expect(readFileSync(settingsPath, 'utf8')).not.toContain('synthetic-');
  expect(statSync(configPath).mode & 0o777).toBe(0o600);
  expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
  expect(process.env.MCP_SELECTED_SECRET).toBe(originalEnvironment);
  await prepareAntigravityRunConfig(home);
  expect(readFileSync(configPath, 'utf8')).not.toContain('synthetic-');
});

it('deduplicates exact readonly grants and allows a wildcard only for explicitly writable all-tools access', async () => {
  const home = temporary(); const definition = { command: '/fixture/mcp', args: [], env: {} };
  await prepareAntigravityRunConfig(home, { servers: { selected: { definition, tools: ['read_item', 'read_item', 'search-docs'] } } }, 'read_only');
  const settingsPath = join(home, '.gemini/antigravity-cli/settings.json');
  expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.allow).toEqual(['mcp(selected/read_item)', 'mcp(selected/search-docs)', ...READ_ONLY_COMMAND_RULES, 'read_file(*)']);
  const before = readFileSync(settingsPath, 'utf8');
  await expect(prepareAntigravityRunConfig(home, { servers: { selected: { definition, tools: 'all' } } }, 'read_only')).rejects.toMatchObject({ code: 'conflict' });
  expect(readFileSync(settingsPath, 'utf8')).toBe(before);
  await prepareAntigravityRunConfig(home, { servers: { selected: { definition, tools: 'all' } } }, 'workspace_write');
  expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.allow).toEqual(['mcp(selected/*)', 'command(*)']);
});

it('keeps an owner-selected Context7 policy and credentials alongside fixed images and SSH', async () => {
  const home = temporary();
  await prepareAntigravityRunConfig(home, { images: true, context7: true, servers: {
    context7: { definition: { serverUrl: 'http://127.0.0.1:45678/mcp', headers: { 'X-Api-Key': 'synthetic-context7-key' } }, tools: ['query-docs'] },
    selected: { definition: { command: '/fixture/mcp', args: [], env: {} }, tools: ['read'] },
  } }, 'read_only');
  await prepareSshAntigravityRunHome(home);
  const config = JSON.parse(readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8'));
  expect(Object.keys(config.mcpServers).sort()).toEqual(['context7', 'orqestria_images', 'orqestria_ssh', 'selected']);
  expect(config.mcpServers.context7).toEqual({ serverUrl: 'http://127.0.0.1:45678/mcp', headers: { 'X-Api-Key': 'synthetic-context7-key' } });
  const allow = JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow;
  expect(allow).toContain('mcp(context7/query-docs)');
  expect(allow).not.toContain('mcp(context7/resolve-library-id)');
  expect(allow).toContain('mcp(orqestria_images/generate_image)');
  expect(allow).not.toContain('mcp(orqestria_images/save_image)');
  expect(allow.filter((rule: string) => rule.startsWith('mcp(orqestria_ssh/'))).toHaveLength(4);
});

it('rejects malformed transports, permission injection and reserved bridge names without changing private files', async () => {
  const home = temporary(); await prepareAntigravityRunConfig(home, { context7: true });
  const path = join(home, '.gemini/config/mcp_config.json'); const before = readFileSync(path, 'utf8');
  const definition = { command: '/fixture/mcp', args: [], env: {} };
  const malformed = [
    { 'bad/name': { definition, tools: ['read'] } },
    { 'bad)terminal(*)': { definition, tools: ['read'] } },
    { orqestria_ssh: { definition, tools: ['read'] } },
    { orqestria_images: { definition, tools: ['read'] } },
    { selected: { definition, tools: ['*'] } },
    { selected: { definition, tools: ['read)terminal(*)'] } },
    { selected: { definition, tools: [] } },
    { selected: { definition, tools: ['read'], allow: ['terminal(*)'] } },
    { selected: { definition: { ...definition, serverUrl: 'https://fixture.invalid' }, tools: ['read'] } },
    { selected: { definition: { ...definition, args: [1] }, tools: ['read'] } },
    { selected: { definition: { ...definition, env: { TOKEN: 7 } }, tools: ['read'] } },
    { selected: { definition: { ...definition, env: { TOKEN: 'synthetic\0secret' } }, tools: ['read'] } },
    { selected: { definition: { ...definition, cwd: '/original-home' }, tools: ['read'] } },
    { selected: { definition: { serverUrl: 'file:///etc/passwd', headers: {} }, tools: ['read'] } },
    { selected: { definition: { serverUrl: 'https://user:synthetic-secret@fixture.invalid', headers: {} }, tools: ['read'] } },
    { selected: { definition: { serverUrl: 'https://fixture.invalid', headers: { Authorization: 'Bearer synthetic-secret\r\nX-Other: injection' } }, tools: ['read'] } },
  ];
  for (const servers of malformed) {
    const error = await prepareAntigravityRunConfig(home, { servers } as never, 'workspace_write').catch((value: unknown) => value);
    expect(error).toMatchObject({ code: 'conflict' }); expect((error as Error).message).not.toContain('synthetic');
    expect(readFileSync(path, 'utf8')).toBe(before);
  }
});

it('rejects reserved environment controls while retaining ordinary selected credential variables', async () => {
  const home = temporary();
  for (const key of ['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'XDG_CONFIG_HOME', 'xdg_cache_home', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_PRIVATE_KEY', 'ssh_password', 'ORQESTRIA_TOKEN', 'ORQESTRIA_SSH_RUN_TOKEN', 'orqestria_images_run_token']) {
    await expect(prepareAntigravityRunConfig(home, { servers: { selected: {
      definition: { command: '/fixture/mcp', args: [], env: { [key]: 'synthetic-control' } }, tools: ['read'],
    } } }, 'read_only')).rejects.toMatchObject({ code: 'conflict' });
  }
  await prepareAntigravityRunConfig(home, { servers: { selected: {
    definition: { command: '/fixture/mcp', args: [], env: { TOKEN: 'synthetic-token', API_KEY: 'synthetic-api', CLIENT_SECRET: 'synthetic-client' } }, tools: ['read'],
  } } }, 'read_only');
  expect(JSON.parse(readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8')).mcpServers.selected.env.TOKEN).toBe('synthetic-token');
});

it('refuses oversized credential files instead of partially preparing the run', async () => {
  const home = temporary(); const env = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`CREDENTIAL_${i}`, 'x'.repeat(65_536)]));
  await expect(prepareAntigravityRunConfig(home, { servers: { selected: { definition: { command: '/fixture/mcp', args: [], env }, tools: ['read'] } } })).rejects.toMatchObject({ code: 'conflict' });
  expect(readdirSync(home)).toEqual([]);
});


it('treats prototype-shaped names as literal selected servers and never inherits definitions', async () => {
  const home = temporary();
  const servers = JSON.parse('{"__proto__":{"definition":{"command":"/fixture/proto","args":[],"env":{}},"tools":["read"]},"constructor":{"definition":{"command":"/fixture/constructor","args":[],"env":{}},"tools":["inspect"]}}');
  await prepareAntigravityRunConfig(home, { servers }, 'read_only');
  const config = JSON.parse(readFileSync(join(home, '.gemini/config/mcp_config.json'), 'utf8'));
  expect(Object.keys(config.mcpServers)).toEqual(['__proto__', 'constructor']);
  expect(Object.hasOwn(config.mcpServers, '__proto__')).toBe(true);
  expect(config.mcpServers.__proto__.command).toBe('/fixture/proto');
  expect(JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow).toEqual(['mcp(__proto__/read)', 'mcp(constructor/inspect)', ...READ_ONLY_COMMAND_RULES, 'read_file(*)']);
  const inherited = Object.create({ unexpected: servers.constructor });
  await expect(prepareAntigravityRunConfig(home, { servers: inherited }, 'read_only')).rejects.toMatchObject({ code: 'conflict' });
});

it('rejects an oversized permission file before replacing existing per-run definitions', async () => {
  const home = temporary(); await prepareAntigravityRunConfig(home, { context7: true });
  const path = join(home, '.gemini/config/mcp_config.json'); const before = readFileSync(path, 'utf8');
  const tools = Array.from({ length: 1024 }, (_, i) => `tool_${i}_${'x'.repeat(115)}`);
  const servers = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`selected_${i}`, {
    definition: { command: '/fixture/mcp', args: [], env: {} }, tools,
  }]));
  await expect(prepareAntigravityRunConfig(home, { servers }, 'read_only')).rejects.toMatchObject({ code: 'conflict' });
  expect(readFileSync(path, 'utf8')).toBe(before);
});

it('allows native file reads and explicitly enabled web reads without approving commands or writes', async () => {
  const home = temporary();
  const grants = () => JSON.parse(readFileSync(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')).permissions.allow;
  await prepareAntigravityRunConfig(home, undefined, 'read_only');
  expect(grants()).toContain('read_file(*)');
  expect(grants()).not.toContain('read_url(*)');
  await prepareAntigravityRunConfig(home, undefined, 'read_only', { webSearch: true });
  expect(grants()).toContain('read_file(*)');
  expect(grants()).toContain('read_url(*)');
  for (const rule of ['command(*)', 'write_file(*)', 'execute_url(*)', 'mcp(*/*)']) expect(grants()).not.toContain(rule);
  await prepareAntigravityRunConfig(home, undefined, 'read_only', { webSearch: false });
  expect(grants()).not.toContain('read_url(*)');
  // Every agent may read the pages it finds, also while writing code (2026-11-03).
  await prepareAntigravityRunConfig(home, undefined, 'workspace_write', { webSearch: true });
  expect(grants()).toEqual(expect.arrayContaining(['command(*)', 'read_url(*)']));
  await prepareAntigravityRunConfig(home, undefined, 'workspace_write', { webSearch: false });
  expect(grants()).not.toContain('read_url(*)');
});
