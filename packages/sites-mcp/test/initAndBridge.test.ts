import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { handleBridgeRpc } from '../src/bridge.ts';
import { initSitesMcp, resolveInitToken } from '../src/init.ts';

const tempDirs: string[] = [];
function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orq-sites-home-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('initSitesMcp one-command installer', () => {
  it('stores token in 0600 ~/.orqestria/sites.json and merges MCP server into Claude, Codex, and Antigravity without clobbering existing servers', () => {
    const home = makeHome();

    // Seed existing user configurations so we verify non-destructive merging
    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({ theme: 'dark', mcpServers: { existingServer: { command: 'node', args: ['a.js'] } } }, null, 2),
    );
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "npx"\nargs = ["other-mcp"]\n',
    );
    mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
    writeFileSync(
      join(home, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { sentry: { command: 'npx', args: ['sentry-mcp'] } } }, null, 2),
    );

    const token = 'orq_sites_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const result = initSitesMcp({
      token,
      mcpUrl: 'https://orqestria.com/mcp/sites',
      homeDir: home,
    });

    expect(result.configuredClients).toEqual(['claude', 'codex', 'antigravity']);

    const authFile = join(home, '.orqestria', 'sites.json');
    const mode = statSync(authFile).mode & 0o777;
    expect(mode).toBe(0o600);
    const savedAuth = JSON.parse(readFileSync(authFile, 'utf8')) as { token: string; mcpUrl: string };
    expect(savedAuth.token).toBe(token);
    expect(savedAuth.mcpUrl).toBe('https://orqestria.com/mcp/sites');

    const expectedBridgePath = join(home, '.orqestria', 'bin', 'orqestria-sites-mcp.mjs');
    expect(result.bridgeScriptPath).toBe(expectedBridgePath);
    expect(statSync(expectedBridgePath).mode & 0o777).toBe(0o700);

    // Token must NOT leak into agent config files, and serve must run the pinned local binary (never remote npx)
    const claudeRaw = readFileSync(join(home, '.claude.json'), 'utf8');
    expect(claudeRaw).not.toContain(token);
    expect(claudeRaw).not.toContain('https://orqestria.com/orqestria-sites-mcp.tgz');
    const claudeJson = JSON.parse(claudeRaw) as {
      theme: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(claudeJson.theme).toBe('dark');
    expect(claudeJson.mcpServers.existingServer).toEqual({ command: 'node', args: ['a.js'] });
    expect(claudeJson.mcpServers['orqestria-sites']).toEqual({
      command: process.execPath,
      args: [expectedBridgePath, 'serve'],
    });

    // Claude Desktop config must also be written without leaking plaintext token or fetching remote tarballs
    expect(result.claudeDesktopConfigPath).toBeDefined();
    const claudeDesktopRaw = readFileSync(result.claudeDesktopConfigPath, 'utf8');
    expect(claudeDesktopRaw).not.toContain(token);
    const claudeDesktopJson = JSON.parse(claudeDesktopRaw) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(claudeDesktopJson.mcpServers['orqestria-sites']).toEqual({
      command: process.execPath,
      args: [expectedBridgePath, 'serve'],
    });

    const codexRaw = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    expect(codexRaw).not.toContain(token);
    expect(codexRaw).not.toContain('https://orqestria.com/orqestria-sites-mcp.tgz');
    expect(codexRaw).toContain('[mcp_servers.other]');
    expect(codexRaw).toContain('[mcp_servers.orqestria-sites]');
    expect(codexRaw).toContain(JSON.stringify(expectedBridgePath));

    const agyRaw = readFileSync(join(home, '.gemini', 'antigravity', 'mcp_config.json'), 'utf8');
    expect(agyRaw).not.toContain(token);
    const agyJson = JSON.parse(agyRaw) as { mcpServers: Record<string, unknown> };
    expect(agyJson.mcpServers.sentry).toBeDefined();
    expect(agyJson.mcpServers['orqestria-sites']).toEqual({
      command: process.execPath,
      args: [expectedBridgePath, 'serve'],
    });

    // Re-running init updates token idempotently without duplicating TOML blocks
    const token2 = 'orq_sites_ZzYyXxWwVvUuTtSsRrQqPpOoNnMm98765432';
    initSitesMcp({ token: token2, mcpUrl: 'https://orqestria.com/mcp/sites', homeDir: home });
    const codexAfter = readFileSync(join(home, '.codex', 'config.toml'), 'utf8');
    expect(codexAfter.match(/\[mcp_servers\.orqestria-sites\]/g)?.length).toBe(1);
    chmodSync(authFile, 0o600);
  });

  it('rejects malformed tokens', () => {
    const home = makeHome();
    expect(() => initSitesMcp({ token: 'bad_token', homeDir: home })).toThrow();
  });
});

describe('SitesMcpBridge stdio-to-HTTP forwarding & local directory deploy', () => {
  it('augments tools/list with sites_deploy_directory and uploads local directory files safely over Bearer HTTP', async () => {
    const receivedCalls: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];

    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        receivedCalls.push({ auth: req.headers.authorization, body });

        if (body.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: 'sites_list', description: 'List slots', inputSchema: { type: 'object' } }] },
            }),
          );
          return;
        }

        if (body.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: 'Deployed ok' }],
                structuredContent: { deployed: true },
                isError: false,
              },
            }),
          );
        }
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const addr = upstream.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const mcpUrl = `http://127.0.0.1:${port}/mcp/sites`;
    const token = 'orq_sites_ValidBridgeToken1234567890abcdef';

    try {
      const listResp = await handleBridgeRpc(
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        { token, mcpUrl },
      );
      const tools = ((listResp?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
      expect(tools).toContain('sites_list');
      expect(tools).toContain('sites_deploy_directory');

      const siteDir = makeHome();
      writeFileSync(join(siteDir, 'index.html'), '<h1>Hello</h1>');
      mkdirSync(join(siteDir, 'assets'));
      writeFileSync(join(siteDir, 'assets', 'app.js'), 'console.log(42);');
      mkdirSync(join(siteDir, '.git'));
      writeFileSync(join(siteDir, '.git', 'config'), 'secret');
      writeFileSync(join(siteDir, '.env'), 'SECRET=1');

      const deployResp = await handleBridgeRpc(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'sites_deploy_directory',
            arguments: { site: 'my-calc', directory: siteDir },
          },
        },
        { token, mcpUrl },
      );

      expect((deployResp?.result as { isError: boolean }).isError).toBe(false);
      const forwarded = receivedCalls[1];
      expect(forwarded).toBeDefined();
      if (!forwarded) throw new Error('Expected forwarded call');
      expect(forwarded.auth).toBe(`Bearer ${token}`);
      const params = forwarded.body.params as {
        name: string;
        arguments: { site: string; filesEncodingBase64: boolean; files: Record<string, string> };
      };
      expect(params.name).toBe('sites_deploy');
      expect(params.arguments.site).toBe('my-calc');
      expect(params.arguments.filesEncodingBase64).toBe(true);
      expect(Buffer.from(params.arguments.files['index.html'] ?? '', 'base64').toString('utf8')).toBe('<h1>Hello</h1>');
      expect(Buffer.from(params.arguments.files['assets/app.js'] ?? '', 'base64').toString('utf8')).toBe('console.log(42);');
      expect(params.arguments.files['.git/config']).toBeUndefined();
      expect(params.arguments.files['.env']).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe('packageSpecFor', () => {
  it('gives every build its own tarball URL so npx never runs a stale cached copy', async () => {
    const { packageSpecFor } = await import('../src/init.ts');
    expect(packageSpecFor('a1b2c3d4e5f6')).toBe('https://orqestria.com/orqestria-sites-mcp.tgz?v=a1b2c3d4e5f6');
    expect(packageSpecFor('__ORQ_SITES_BUILD__')).toBe('https://orqestria.com/orqestria-sites-mcp.tgz');
  });
});

describe('safe hidden token acquisition & offline local serve execution', () => {
  it('resolves token from env, piped stdin, and muted interactive TTY without echoing secret characters', async () => {
    const expected = 'orq_sites_SafeSecretToken9876543210abcdef';

    // 1. Environment variable fallback
    const fromEnv = await resolveInitToken({
      argvToken: '',
      env: { ORQESTRIA_SITES_TOKEN: `  ${expected}  ` },
    });
    expect(fromEnv).toBe(expected);

    // 2. Piped stdin fallback (e.g. `pbpaste | npx ... init`)
    const pipedIn = new PassThrough() as PassThrough & { isTTY?: boolean };
    pipedIn.isTTY = false;
    pipedIn.end(`${expected}\n`);
    const fromPipe = await resolveInitToken({
      argvToken: '',
      env: {},
      stdin: pipedIn,
    });
    expect(fromPipe).toBe(expected);

    // 3. Interactive TTY with raw mode & backspace handling — zero secret echo on stderr
    let rawModeStates: boolean[] = [];
    const ttyIn = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
    ttyIn.isTTY = true;
    ttyIn.setRawMode = (mode: boolean) => {
      rawModeStates.push(mode);
    };
    const stderrChunks: string[] = [];
    const ttyErr = new PassThrough();
    ttyErr.on('data', (c: Buffer) => stderrChunks.push(c.toString('utf8')));

    const promptPromise = resolveInitToken({
      argvToken: '',
      env: {},
      stdin: ttyIn,
      stderr: ttyErr,
    });

    ttyIn.write('orq_sites_SafeSecretToken9876543210abcdeX');
    ttyIn.write('\x7f'); // Backspace deletes trailing 'X'
    ttyIn.write('f\r'); // Append 'f' and press Enter

    const fromTty = await promptPromise;
    expect(fromTty).toBe(expected);
    expect(rawModeStates).toEqual([true, false]);
    const stderrOutput = stderrChunks.join('');
    expect(stderrOutput).not.toContain(expected);
    expect(stderrOutput).toContain('orq_sites_');
  });

  it('spawns the locally installed ~/.orqestria/bin/orqestria-sites-mcp.mjs serve binary without npx', async () => {
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'sites_list', description: 'List', inputSchema: { type: 'object' } }] },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const addr = upstream.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const home = makeHome();
    const token = 'orq_sites_SpawnedLocalBridgeToken12345678';

    try {
      const initRes = initSitesMcp({
        token,
        mcpUrl: `http://127.0.0.1:${port}/mcp/sites`,
        homeDir: home,
        clients: ['claude'],
      });

      const child = spawn(process.execPath, [initRes.bridgeScriptPath, 'serve'], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const responseLine = await new Promise<string>((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            resolve(buf.slice(0, nl));
          }
        });
        child.on('error', reject);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/list' }) + '\n');
      });

      child.stdin.end();
      const parsed = JSON.parse(responseLine) as { id: number; result: { tools: Array<{ name: string }> } };
      expect(parsed.id).toBe(77);
      expect(parsed.result.tools.map((t) => t.name)).toContain('sites_deploy_directory');
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
