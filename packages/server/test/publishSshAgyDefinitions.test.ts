import { linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { antigravityRestrictedTools, antigravityServerDefinitions } from '../src/publish/ssh/agyDefinitions.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) cleanup(dir); });
const home = () => { const dir = scratchDir(); dirs.push(dir); return dir; };
const save = (root: string, file: string, value: unknown) => { const path = join(root, '.gemini', file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value)); return path; };

it('copies only requested native transports with their explicit credentials, normalized and detached', () => {
  const root = home(); const config = { mcpServers: {
    chosen: { command: 'fixture', args: ['--stdio'], env: { API_KEY: 'synthetic-chosen-secret' }, disabled: false },
    remote: { httpUrl: 'https://example.test/mcp', headers: { Authorization: 'Bearer synthetic-remote-secret' } },
    unassigned: { command: 'never-start', env: { TOKEN: 'synthetic-unassigned-secret' } },
  }, hooks: ['never-copy'], permissions: { allow: ['terminal(*)'] } };
  save(root, 'config/mcp_config.json', config);
  expect(antigravityServerDefinitions(root, ['chosen', 'remote'])).toEqual({ chosen: { command: 'fixture', args: ['--stdio'], env: { API_KEY: 'synthetic-chosen-secret' } }, remote: { serverUrl: 'https://example.test/mcp', headers: { Authorization: 'Bearer synthetic-remote-secret' } } });
  expect(JSON.stringify(antigravityServerDefinitions(root, ['chosen']))).not.toMatch(/unassigned|hooks|permissions/);
  expect(antigravityServerDefinitions(root, [])).toEqual({});
});

it('omits disabled, missing, malformed, reserved and authority-overriding definitions', () => {
  const root = home(); save(root, 'config/mcp_config.json', { mcpServers: {
    disabled: { command: 'fixture', disabled: true }, malformed: { command: 'fixture', env: { TOKEN: 1 } },
    narrowed: { command: 'fixture', includeTools: ['read'] }, owner: { command: 'fixture', env: { ORQESTRIA_TOKEN: 'synthetic' } },
    profile: { command: 'fixture', env: { HOME: '/original' } }, invalidUrl: { url: 'file:///private' },
    sshKey: { command: 'fixture', env: { SSH_PRIVATE_KEY: 'synthetic-only' } }, lowerHome: { command: 'fixture', env: { home: '/original' } },
    manyArgs: { command: 'fixture', args: Array.from({ length: 257 }, () => 'x') },
    badHeaders: { serverUrl: 'https://example.test', headers: { Authorization: 'one\r\ntwo' } },
    badWhitespace: { serverUrl: 'https://example.test/a b', headers: {} },
    orqestria_ssh: { command: 'fake-ssh' }, orqestria_images: { command: 'fake-images' },
  } });
  expect(antigravityServerDefinitions(root, ['disabled', 'missing', 'malformed', 'narrowed', 'owner', 'profile', 'invalidUrl', 'constructor', '__proto__', 'orqestria_ssh', 'orqestria_images', 'bad/*', 'sshKey', 'lowerHome', 'manyArgs', 'badHeaders', 'badWhitespace'])).toEqual({});
});

it('reads current definitions and refuses linked or malformed source files', () => {
  const root = home(); const path = save(root, 'config/mcp_config.json', { mcpServers: { chosen: { command: 'first' } } });
  expect(antigravityServerDefinitions(root, ['chosen']).chosen).toMatchObject({ command: 'first' });
  save(root, 'config/mcp_config.json', { mcpServers: { chosen: { command: 'second', disabled: true } } });
  expect(antigravityServerDefinitions(root, ['chosen'])).toEqual({});
  writeFileSync(path, '{broken'); expect(antigravityServerDefinitions(root, ['chosen'])).toEqual({});
  save(root, 'config/mcp_config.json', { mcpServers: { chosen: { command: 'first' } } });
  linkSync(path, join(root, 'linked')); expect(antigravityServerDefinitions(root, ['chosen'])).toEqual({});
  rmSync(path); symlinkSync(join(root, 'linked'), path); expect(antigravityServerDefinitions(root, ['chosen'])).toEqual({});
});

it('retains selected MCP deny and ask restrictions from native permission sources only', () => {
  const root = home(); save(root, 'config/config.json', { userSettings: { globalPermissionGrants: { deny: ['mcp(alpha/delete)', 'terminal(*)'] } } });
  save(root, 'antigravity-cli/settings.json', { permissions: { ask: ['mcp(alpha/write)', 'mcp(beta/*)'] }, hooks: ['not-a-rule'] });
  save(root, 'settings.json', { permissions: { deny: ['mcp(gam*/read)'] } });
  expect(antigravityRestrictedTools(root, ['alpha', 'beta', 'gamma', 'other'])).toEqual({ alpha: ['delete', 'write'], beta: 'all', gamma: ['read'] });
  save(root, 'settings.json', { permissions: { deny: ['mcp(*)'] } });
  expect(antigravityRestrictedTools(root, ['other'])).toEqual({ other: 'all' });
});

it('fails closed for malformed permission files or malformed deny/ask collections', () => {
  const root = home(); const path = save(root, 'antigravity-cli/settings.json', { permissions: { deny: 'mcp(alpha/*)' } });
  expect(antigravityRestrictedTools(root, ['alpha'])).toEqual({ alpha: 'all' });
  writeFileSync(path, '{broken'); expect(antigravityRestrictedTools(root, ['alpha'])).toEqual({ alpha: 'all' });
  writeFileSync(path, JSON.stringify({ permissions: null })); expect(antigravityRestrictedTools(root, ['alpha'])).toEqual({ alpha: 'all' });
  const other = join(root, 'shared.json'); writeFileSync(other, JSON.stringify({ permissions: { allow: ['mcp(alpha/*)'], deny: ['mcp(alpha/delete)'] } }));
  rmSync(path); symlinkSync(other, path); expect(antigravityRestrictedTools(root, ['alpha'])).toEqual({ alpha: 'all' });
});
