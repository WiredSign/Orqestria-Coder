/**
 * MCP server listings against synthetic samples of what each CLI prints (test/fixtures/mcp). The
 * samples keep the hard cases of the real output (names with spaces and accents, `plugin:` names,
 * commands that hold URLs, failure text with a URL and a token) but none of its paths, hosts or
 * tokens: `SECRET-TOKEN` stands for a token, and the parsers must never return it.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  antigravity,
  claudeCode,
  claudeToolId,
  codex,
  hostOf,
  listMcp,
  MCP_LIST_TIMEOUT_MS,
  parseAntigravityMcpList,
  parseClaudeMcpList,
  parseCodexMcpList,
} from '../src/index.ts';
import type { ProviderAdapter, ProviderId } from '../src/types.ts';
import { writeFakeCli } from './fakeCli.ts';

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mcp');
const fixture = (name: string) => readFileSync(join(fixtureDir, name), 'utf8');

describe('claudeToolId', () => {
  it('names a whole server, or one tool of it, the way Claude Code names its MCP tools', () => {
    expect(claudeToolId('c7')).toBe('mcp__c7');
    expect(claudeToolId('higgs/generate_video')).toBe('mcp__higgs__generate_video');
    // Claude Code turns anything but letters, digits, '_' and '-' into '_', in the server and in the tool.
    expect(claudeToolId('odd name/list.models')).toBe('mcp__odd_name__list_models');
    expect(claudeToolId('odd name')).toBe('mcp__odd_name');
  });
});

describe('claude mcp list', () => {
  it('reads kind from the name, the status words and the host only', () => {
    const { servers, skipped } = parseClaudeMcpList(fixture('claude-list.txt'));
    expect(servers.find((s) => s.name === 'claude.ai Gmail')).toMatchObject({ kind: 'connector', status: 'connected', transport: 'http' });
    expect(servers.find((s) => s.name === 'claude.ai Canva')!.status).toBe('needs_sign_in');
    expect(servers.find((s) => s.name === 'plugin:data:snowflake')).toMatchObject({ kind: 'plugin', status: 'not_configured' });
    expect(servers.find((s) => s.name === 'aws-mcp')).toMatchObject({ kind: 'own', status: 'failed', transport: 'stdio', host: null });
    expect(servers.some((s) => s.name === 'claude.ai Csapat CT munkatér')).toBe(true);
    expect(skipped).toBe(0);
  });

  it('lists every server of the sample, in order, with its host', () => {
    const { servers } = parseClaudeMcpList(fixture('claude-list.txt'));
    expect(servers.map((s) => [s.name, s.kind, s.transport, s.host, s.status])).toEqual([
      ['claude.ai Gmail', 'connector', 'http', 'gmail.mcp.example.test', 'connected'],
      ['claude.ai Csapat CT munkatér', 'connector', 'http', 'ct.example.test', 'connected'],
      ['claude.ai Canva', 'connector', 'http', 'mcp.canva.example.test', 'needs_sign_in'],
      ['plugin:data:snowflake', 'plugin', 'http', null, 'not_configured'],
      ['plugin:data:amplitude-eu', 'plugin', 'http', 'mcp.eu.amplitude.example.test', 'needs_sign_in'],
      ['plugin:data:definite', 'plugin', 'http', 'api.definite.example.test', 'failed'],
      ['google-ads-mcp', 'own', 'stdio', null, 'connected'],
      ['ae-mcp', 'own', 'stdio', null, 'connected'],
      ['aws-mcp', 'own', 'stdio', null, 'failed'],
    ]);
  });

  it('takes a stdio command that holds a URL for stdio, with no host', () => {
    const { servers } = parseClaudeMcpList('proxy: uvx mcp-proxy https://a.example.test/mcp - ✔ Connected\n');
    expect(servers).toEqual([{ name: 'proxy', kind: 'own', transport: 'stdio', host: null, status: 'connected' }]);
  });

  it('ends the name at the first ": " and the target at the first " - " that is followed by a status mark', () => {
    const { servers } = parseClaudeMcpList('plugin:a:b: node run.js - verbose - ✔ Connected\nplugin:a:b2: node run.js --x - -y - ✘ Failed to connect — a - b\n');
    expect(servers).toEqual([
      { name: 'plugin:a:b', kind: 'plugin', transport: 'stdio', host: null, status: 'connected' },
      { name: 'plugin:a:b2', kind: 'plugin', transport: 'stdio', host: null, status: 'failed' },
    ]);
  });

  it('shows a status it does not know as unknown', () => {
    const { servers, skipped } = parseClaudeMcpList('x: https://x.example.test - ✔ Something new\ny: node y.js - ! Paused\n');
    expect(servers.map((s) => s.status)).toEqual(['unknown', 'unknown']);
    expect(skipped).toBe(0);
  });

  it('keeps a server whose target is empty', () => {
    const { servers } = parseClaudeMcpList('odd:  - ✔ Connected\n');
    expect(servers).toEqual([{ name: 'odd', kind: 'own', transport: null, host: null, status: 'connected' }]);
  });

  it('counts the lines it cannot read instead of failing', () => {
    expect(parseClaudeMcpList('Checking MCP server health…\n\n???\n').skipped).toBe(1);
    expect(parseClaudeMcpList('no colon here\nname: no status here\n')).toEqual({ servers: [], skipped: 2 });
    expect(parseClaudeMcpList('')).toEqual({ servers: [], skipped: 0 });
  });

  it('does not count the "no servers" message as unreadable', () => {
    expect(parseClaudeMcpList('No MCP servers configured. Use `claude mcp add` to add a server.\n')).toEqual({ servers: [], skipped: 0 });
  });
});

describe('codex mcp list --json', () => {
  it('reads on, off, signed in and needs sign-in', () => {
    const { servers } = parseCodexMcpList(fixture('codex-list.json'));
    expect(servers.find((s) => s.name === 'computer-use')!.status).toBe('off');
    expect(servers.find((s) => s.name === 'Adobe')).toMatchObject({ status: 'needs_sign_in', oauth: true, transport: 'http' });
    expect(servers.find((s) => s.name === 'contenttrail')).toMatchObject({ status: 'on_signed_in', oauth: true });
    expect(servers.find((s) => s.name === 'freshdesk')).toMatchObject({ status: 'on', transport: 'stdio' });
  });

  it('keeps only the name, the transport, the host and the status', () => {
    const { servers, skipped } = parseCodexMcpList(fixture('codex-list.json'));
    expect(servers).toEqual([
      { name: 'Adobe', kind: 'own', transport: 'http', host: 'adobe.example.test', status: 'needs_sign_in', oauth: true },
      { name: 'contenttrail', kind: 'own', transport: 'http', host: 'ct.example.test', status: 'on_signed_in', oauth: true },
      { name: 'freshdesk', kind: 'own', transport: 'stdio', host: null, status: 'on' },
      { name: 'computer-use', kind: 'own', transport: 'stdio', host: null, status: 'off' },
      { name: 'google-ads-mcp', kind: 'own', transport: 'stdio', host: null, status: 'on' },
    ]);
    expect(skipped).toBe(0);
  });

  it('counts what it cannot read instead of failing', () => {
    expect(parseCodexMcpList('not json')).toEqual({ servers: [], skipped: 1 });
    expect(parseCodexMcpList('{"name":"x"}')).toEqual({ servers: [], skipped: 1 });
    expect(parseCodexMcpList('')).toEqual({ servers: [], skipped: 1 });
    expect(parseCodexMcpList('[]')).toEqual({ servers: [], skipped: 0 });
    const mixed = parseCodexMcpList('[{"enabled":true},7,{"name":"ok","enabled":true,"transport":{"type":"stdio"},"auth_status":"bearer_token"}]');
    expect(mixed.skipped).toBe(2);
    expect(mixed.servers).toEqual([{ name: 'ok', kind: 'own', transport: 'stdio', host: null, status: 'on' }]);
  });

  it('shows a server with no enabled flag as unknown, and a transport it does not know as null', () => {
    const { servers } = parseCodexMcpList('[{"name":"x","transport":{"type":"carrier-pigeon"},"auth_status":"unsupported"}]');
    expect(servers).toEqual([{ name: 'x', kind: 'own', transport: null, host: null, status: 'unknown' }]);
  });
});

describe('agy mcp list', () => {
  it('reads the NAME TYPE STATUS COMMAND/URL table', () => {
    const { servers } = parseAntigravityMcpList(fixture('agy-list.txt'));
    expect(servers.find((s) => s.name === 'context7')).toMatchObject({ transport: 'http', status: 'on', host: 'mcp.context7.com' });
    expect(servers.find((s) => s.name === 'Roblox_Studio')).toMatchObject({ transport: 'stdio', status: 'on' });
  });

  it('keeps only the name, the transport, the host and the status', () => {
    const { servers, skipped } = parseAntigravityMcpList(fixture('agy-list.txt'));
    expect(servers).toEqual([
      { name: 'Roblox_Studio', kind: 'own', transport: 'stdio', host: null, status: 'on' },
      { name: 'blender', kind: 'own', transport: 'stdio', host: null, status: 'on' },
      { name: 'context7', kind: 'own', transport: 'http', host: 'mcp.context7.com', status: 'on' },
      { name: 'sentry', kind: 'own', transport: 'stdio', host: null, status: 'off' },
    ]);
    expect(skipped).toBe(0);
  });

  it('splits by the header offsets, so a status that touches the next column and a name with a space still read', () => {
    const table = [
      'NAME             TYPE   STATUS   COMMAND/URL',
      'My server        stdio  disabled npx -y some-mcp',
      'remote           http   enabled  https://mcp.example.test/sse',
      '',
    ].join('\n');
    expect(parseAntigravityMcpList(table).servers).toEqual([
      { name: 'My server', kind: 'own', transport: 'stdio', host: null, status: 'off' },
      { name: 'remote', kind: 'own', transport: 'http', host: 'mcp.example.test', status: 'on' },
    ]);
  });

  it('falls back to runs of spaces for a line shorter than the offsets', () => {
    const table = ['NAME            TYPE   STATUS   COMMAND/URL', 'bare            stdio  enabled', 'tight  http  disabled', ''].join('\n');
    expect(parseAntigravityMcpList(table)).toEqual({
      servers: [
        { name: 'bare', kind: 'own', transport: 'stdio', host: null, status: 'on' },
        { name: 'tight', kind: 'own', transport: 'http', host: null, status: 'off' },
      ],
      skipped: 0,
    });
  });

  it('shows a status it does not know as unknown, and counts what is not a row', () => {
    const table = ['NAME            TYPE   STATUS   COMMAND/URL', 'odd             stdio  crashed  node odd.js', 'justonecell', ''].join('\n');
    const { servers, skipped } = parseAntigravityMcpList(table);
    expect(servers.map((s) => [s.name, s.status])).toEqual([['odd', 'unknown']]);
    expect(skipped).toBe(1);
  });

  it('counts lines before a header and a missing header instead of failing', () => {
    expect(parseAntigravityMcpList('Please sign in first.\n')).toEqual({ servers: [], skipped: 1 });
    expect(parseAntigravityMcpList('')).toEqual({ servers: [], skipped: 0 });
    expect(parseAntigravityMcpList('No MCP servers configured.\n')).toEqual({ servers: [], skipped: 0 });
  });
});

describe('what the listings keep', () => {
  it.each(['claude-list.txt', 'codex-list.json', 'agy-list.txt'])('keeps no secret from %s', (file) => {
    const parsed = file.startsWith('claude') ? parseClaudeMcpList(fixture(file)) : file.startsWith('codex') ? parseCodexMcpList(fixture(file)) : parseAntigravityMcpList(fixture(file));
    const text = JSON.stringify(parsed);
    expect(text).not.toContain('SECRET-TOKEN');
    expect(text).not.toMatch(/https?:\/\//);
  });

  it('has the secrets in the samples, so the check above means something', () => {
    for (const file of ['claude-list.txt', 'codex-list.json', 'agy-list.txt']) expect(fixture(file)).toContain('SECRET-TOKEN');
  });
});

describe('hostOf', () => {
  it('keeps only the host', () => {
    expect(hostOf('https://mcp.example.com/v1/sse?key=x')).toBe('mcp.example.com');
    expect(hostOf('npx -y @sentry/mcp-server')).toBeNull();
  });

  it('drops the port, the credentials, the path and the query', () => {
    expect(hostOf('http://user:pass@localhost:8080/mcp?token=x#frag')).toBe('localhost');
  });

  it('gives no host for what is not an http(s) URL', () => {
    expect(hostOf('')).toBeNull();
    expect(hostOf('/opt/homebrew/bin/pipx run x')).toBeNull();
    expect(hostOf('localhost:8080')).toBeNull();
    expect(hostOf('file:///tmp/x')).toBeNull();
  });
});

describe('MCP_LIST_TIMEOUT_MS', () => {
  it('gives Claude Code time to start every server, the others a short wait', () => {
    expect(MCP_LIST_TIMEOUT_MS).toEqual({ 'claude-code': 60_000, codex: 20_000, antigravity: 20_000 });
  });
});

describe('listMcp', () => {
  const cwd = process.cwd();
  const expectedArgs: Record<ProviderId, string> = { 'claude-code': 'mcp list', codex: 'mcp list --json', antigravity: 'mcp list' };
  let bin: string;
  let originalPath: string | undefined;
  let count = 0;

  beforeAll(() => {
    bin = mkdtempSync(join(tmpdir(), 'orqestria-mcp-'));
    originalPath = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ''}`;
  });
  afterAll(() => {
    process.env.PATH = originalPath;
    rmSync(bin, { recursive: true, force: true });
  });

  /** A program on PATH in place of the CLI: it prints what the case needs, and refuses other arguments. */
  const fake = (provider: ProviderAdapter, script: { args?: string; stdout?: string; stderr?: string; exit?: number; sleep?: number }): ProviderAdapter => {
    const binary = `orqestria-fake-${provider.id}-${++count}`;
    writeFakeCli(bin, binary, [
      'const args = process.argv.slice(2).join(\' \');',
      `if (args !== ${JSON.stringify(script.args ?? expectedArgs[provider.id])}) {`,
      '  process.stderr.write(`unexpected arguments: ${args}\\n`);',
      '  process.exit(64);',
      '}',
      'const answer = () => {',
      `  process.stdout.write(${JSON.stringify(`${script.stdout ?? ''}\n`)});`,
      `  process.stderr.write(${JSON.stringify(`${script.stderr ?? ''}\n`)});`,
      `  process.exitCode = ${script.exit ?? 0};`,
      '};',
      `setTimeout(answer, ${(script.sleep ?? 0) * 1000});`,
      '',
    ].join('\n'));
    return { ...provider, binary };
  };

  it.each([
    [claudeCode, 'claude-list.txt', 9],
    [codex, 'codex-list.json', 5],
    [antigravity, 'agy-list.txt', 4],
  ] as const)('lists the servers %s prints, with the arguments it needs', async (provider, file, expected) => {
    const listing = await listMcp(fake(provider, { stdout: fixture(file) }), cwd);
    expect(listing).toMatchObject({ provider: provider.id, skipped: 0 });
    expect(listing.servers).toHaveLength(expected);
    expect(listing.error).toBeUndefined();
    expect(new Date(listing.checkedAt).toISOString()).toBe(listing.checkedAt);
  });

  it('says so when the CLI is not installed', async () => {
    const listing = await listMcp({ ...codex, binary: 'orqestria-no-such-cli' }, cwd);
    expect(listing).toMatchObject({ provider: 'codex', servers: [], skipped: 0, error: 'orqestria-no-such-cli not found on PATH' });
  });

  it('reports a non-zero exit with the last line the CLI said, redacted and without URLs', async () => {
    const cli = fake(claudeCode, { stderr: 'first line\nrejected for Bearer 0123456789abcdefghij0123 at https://mcp.example.test/x?key=SECRET-TOKEN', exit: 3 });
    const listing = await listMcp(cli, cwd);
    expect(listing.servers).toEqual([]);
    expect(listing.error).toBe(`${cli.binary} mcp list exited with 3: rejected for Bearer <token> at <url>`);
  });

  it('keeps the error within 200 characters', async () => {
    const cli = fake(antigravity, { stderr: 'word '.repeat(100), exit: 1 });
    const listing = await listMcp(cli, cwd);
    expect(listing.error).toMatch(/^orqestria-fake-antigravity-\d+ mcp list exited with 1: word word/);
    expect(listing.error).toHaveLength(200);
  });

  it('shows nothing from stdout when the CLI fails: its last line may be a listing line with a command and a token', async () => {
    const listed = 'ae-mcp: node /Users/someone/Developer/ae-mcp/dist/stdio-server.js --token SECRET-TOKEN - ✔ Connected';
    const cli = fake(claudeCode, { stdout: `Checking MCP server health…\n\n${listed}`, exit: 1 });
    const listing = await listMcp(cli, cwd);
    expect(listing.servers).toEqual([]);
    expect(listing.error).toBe(`${cli.binary} mcp list exited with 1`);
    for (const leaked of ['SECRET-TOKEN', '--token', 'stdio-server.js', 'ae-mcp']) expect(listing.error).not.toContain(leaked);
  });

  it('reports a CLI that does not answer in time', async () => {
    const cli = fake(codex, { sleep: 5, stdout: '[]' });
    const listing = await listMcp(cli, cwd, { timeoutMs: 300 });
    expect(listing).toMatchObject({ provider: 'codex', servers: [], skipped: 0, error: `${cli.binary} mcp list --json timed out` });
  });

  it('puts the overrides before the list command, and names the command without them', async () => {
    const overrides = ['-c', 'mcp_servers.freshdesk.enabled=false', '-c', 'mcp_servers.Adobe.enabled=false'];
    const args = `${overrides.join(' ')} mcp list --json`;
    expect((await listMcp(fake(codex, { args, stdout: fixture('codex-list.json') }), cwd, { overrides })).servers).toHaveLength(5);
    // codex 0.155.0 refuses to start when an override names a server a plugin brings.
    const cli = fake(codex, { args, stderr: 'Error: failed to load bootstrap configuration\n\nCaused by:\ninvalid transport\nin `mcp_servers.Adobe`', exit: 1 });
    expect(await listMcp(cli, cwd, { overrides })).toMatchObject({ servers: [], error: `${cli.binary} mcp list --json exited with 1: in \`mcp_servers.Adobe\`` });
  });

  it('keeps the servers it read and says how many lines it could not', async () => {
    const stdout = 'Checking MCP server health…\n\nplugin:x:y: https://h.example.test/mcp - ✔ Connected\n???\nmore ???\n';
    const listing = await listMcp(fake(claudeCode, { stdout }), cwd);
    expect(listing.servers.map((s) => s.name)).toEqual(['plugin:x:y']);
    expect(listing).toMatchObject({ skipped: 2, error: '2 lines could not be read' });
  });
});
