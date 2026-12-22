import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isolateAgentCommand, probeAgentIsolation, runProcess } from '@orqestria/providers';
import {
  HostMcpBroker,
  HostMcpDesktopRunner,
  createWindowsHostMcpDefinitions,
  describeHostConnectorAuthority,
  buildHostMcpRunConfig,
  type HostMcpToolPolicy,
} from '../src/hostMcp.ts';
import { loadOrCreateToken } from '../src/auth.ts';
import { createHttpServer as createOrqestriaHttpServer } from '../src/http.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createMockMcpServerScript(): Promise<{ dir: string; scriptPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'orqestria-host-mcp-test-'));
  dirs.push(dir);
  const scriptPath = join(dir, 'mock-blender-mcp.mjs');
  const code = `
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-blender-mcp', version: '1.0.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'get_scene_info',
            description: 'Inspect current Blender scene',
            inputSchema: {
              type: 'object',
              properties: { detailLevel: { type: 'string', enum: ['summary', 'full'] } },
              required: ['detailLevel'],
            },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'create_cube',
            description: 'Create a cube in Blender and export preview',
            inputSchema: {
              type: 'object',
              properties: { size: { type: 'number' }, outputPath: { type: 'string' } },
              required: ['size'],
            },
            annotations: { readOnlyHint: false },
          },
          {
            name: 'slow_render',
            description: 'Simulate a slow render that can time out',
            inputSchema: { type: 'object', properties: { delayMs: { type: 'number' } } },
            annotations: { readOnlyHint: false },
          },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params ?? {};
    if (name === 'get_scene_info') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              objects: ['Camera', 'Light'],
              detailLevel: args?.detailLevel ?? 'summary',
              leakedOwnerToken: process.env.ORQESTRIA_TOKEN ?? null,
              connectorEnv: process.env.BLENDER_ADDON_PORT ?? null,
            }),
          }],
        },
      }) + '\\n');
      return;
    }
    if (name === 'create_cube') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            { type: 'text', text: JSON.stringify({ created: 'Cube', size: args?.size, outputPath: args?.outputPath }) },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
          ],
        },
      }) + '\\n');
      return;
    }
    if (name === 'slow_render') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'done' }] },
        }) + '\\n');
      }, Number(args?.delayMs ?? 5000));
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Unknown tool: ' + name },
    }) + '\\n');
  }
});
`;
  await writeFile(scriptPath, code, 'utf8');
  return { dir, scriptPath };
}

describe('HostMcpBroker and HostMcpDesktopRunner', () => {
  it('relays tools/list with full inputSchema and tools/call with text+image results without leaking owner secrets', async () => {
    const { dir, scriptPath } = await createMockMcpServerScript();
    const broker = new HostMcpBroker({ hostChannelToken: 'desktop-host-secret-token' });
    const runner = new HostMcpDesktopRunner({
      definitions: [{
        hostServerId: 'blender',
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
        env: { BLENDER_ADDON_PORT: '9876' },
      }],
      baseEnv: { ...process.env, ORQESTRIA_TOKEN: 'owner-secret-must-not-leak' },
    });

    const disconnect = broker.attachDesktopRunner(runner, 'desktop-host-secret-token');
    try {
      const grant = broker.issueRunGrant({
        projectId: 'proj-1',
        agentId: 'agent-1',
        runId: 'run-1',
        hostServerId: 'blender',
        ttlMs: 60_000,
        policy: () => ({ mode: 'all' }),
      });

      const init = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
      });
      expect(init.status).toBe(200);
      expect(init.body).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
      });

      const listed = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      });
      expect(listed.status).toBe(200);
      const tools = (listed.body as { result: { tools: Array<{ name: string; inputSchema: unknown }> } }).result.tools;
      expect(tools.map((t) => t.name)).toEqual(['get_scene_info', 'create_cube', 'slow_render']);
      expect(tools[0]?.inputSchema).toEqual({
        type: 'object',
        properties: { detailLevel: { type: 'string', enum: ['summary', 'full'] } },
        required: ['detailLevel'],
      });

      const sceneCall = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_scene_info', arguments: { detailLevel: 'full' } },
      });
      expect(sceneCall.status).toBe(200);
      const scenePayload = JSON.parse(
        ((sceneCall.body as { result: { content: Array<{ text: string }> } }).result.content[0]?.text) ?? '{}',
      );
      expect(scenePayload).toEqual({
        objects: ['Camera', 'Light'],
        detailLevel: 'full',
        leakedOwnerToken: null,
        connectorEnv: '9876',
      });

      const cubeCall = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'create_cube', arguments: { size: 2, outputPath: 'C:\\Projects\\demo\\cube.png' } },
      });
      expect(cubeCall.status).toBe(200);
      const cubeContent = (cubeCall.body as { result: { content: Array<{ type: string; mimeType?: string }> } }).result.content;
      expect(cubeContent).toHaveLength(2);
      expect(cubeContent[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    } finally {
      disconnect();
      await runner.stopAll();
    }
  });

  it('enforces strict separation between desktop host token and agent run tokens, and rejects expired or revoked grants', async () => {
    const broker = new HostMcpBroker({ hostChannelToken: 'desktop-host-secret-token' });
    const grant = broker.issueRunGrant({
      projectId: 'proj-1',
      agentId: 'agent-1',
      runId: 'run-1',
      hostServerId: 'blender',
      ttlMs: 60_000,
      policy: () => ({ mode: 'all' }),
    });

    // Agent run token must never authenticate the desktop host channel
    expect(() => broker.verifyDesktopToken(`Bearer ${grant.token}`)).toThrow();
    expect(broker.verifyDesktopToken('Bearer desktop-host-secret-token')).toBe(true);

    // Desktop host token must never authenticate an agent run endpoint
    const wrongToken = await broker.handleAgentRpc(grant.grantId, 'Bearer desktop-host-secret-token', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    expect(wrongToken.status).toBe(401);

    // Revoking the run invalidates the grant immediately
    broker.revokeRun('run-1');
    const afterRevoke = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('enforces dynamic tool policy changes during a run and rejects unknown hostServerId or command injection', async () => {
    const { dir, scriptPath } = await createMockMcpServerScript();
    const broker = new HostMcpBroker({ hostChannelToken: 'desktop-secret' });
    const runner = new HostMcpDesktopRunner({
      definitions: [{
        hostServerId: 'blender',
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
      }],
    });
    const disconnect = broker.attachDesktopRunner(runner, 'desktop-secret');
    try {
      let currentPolicy: HostMcpToolPolicy = { mode: 'read_only' };
      const grant = broker.issueRunGrant({
        projectId: 'proj-1',
        agentId: 'agent-1',
        runId: 'run-2',
        hostServerId: 'blender',
        ttlMs: 60_000,
        policy: () => currentPolicy,
      });

      // In read_only mode, tools/list only exposes read-only tools and tools/call blocks create_cube
      const listReadOnly = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      });
      const roTools = (listReadOnly.body as { result: { tools: Array<{ name: string }> } }).result.tools;
      expect(roTools.map((t) => t.name)).toEqual(['get_scene_info']);

      const blockedWrite = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'create_cube',
          arguments: { size: 1 },
          command: 'cmd.exe',
          args: ['/c', 'whoami'],
        },
      });
      expect((blockedWrite.body as { error?: { code: number } }).error?.code).toBe(-32602);

      // Dynamic policy update to allowlist ['get_scene_info', 'create_cube']
      currentPolicy = { mode: 'allowlist', tools: ['get_scene_info', 'create_cube'] };
      const allowedWrite = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'create_cube', arguments: { size: 3 } },
      });
      expect((allowedWrite.body as { result?: unknown }).result).toBeDefined();

      // Policy tightened mid-run to disallow all tools
      currentPolicy = { mode: 'allowlist', tools: [] };
      const revokedTool = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_scene_info', arguments: { detailLevel: 'summary' } },
      });
      expect((revokedTool.body as { error?: { code: number } }).error?.code).toBe(-32602);

      // Unknown hostServerId grant fails closed without spawning anything
      const unknownGrant = broker.issueRunGrant({
        projectId: 'proj-1',
        agentId: 'agent-1',
        runId: 'run-2',
        hostServerId: 'unregistered-server',
        ttlMs: 60_000,
        policy: () => ({ mode: 'all' }),
      });
      const unknownCall = await broker.handleAgentRpc(unknownGrant.grantId, `Bearer ${unknownGrant.token}`, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/list',
      });
      expect((unknownCall.body as { error?: { code: number } }).error?.code).toBe(-32000);
    } finally {
      disconnect();
      await runner.stopAll();
    }
  });

  it('handles timeout/abort and never replays an in-flight tools/call when the desktop host disconnects', async () => {
    const { dir, scriptPath } = await createMockMcpServerScript();
    const broker = new HostMcpBroker({ hostChannelToken: 'desktop-secret', defaultCallTimeoutMs: 120 });
    const runner = new HostMcpDesktopRunner({
      definitions: [{
        hostServerId: 'blender',
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
      }],
    });
    let disconnect = broker.attachDesktopRunner(runner, 'desktop-secret');
    try {
      const grant = broker.issueRunGrant({
        projectId: 'proj-1',
        agentId: 'agent-1',
        runId: 'run-3',
        hostServerId: 'blender',
        ttlMs: 60_000,
        policy: () => ({ mode: 'all' }),
      });

      // 1. Timeout test
      const timedOut = await broker.handleAgentRpc(grant.grantId, `Bearer ${grant.token}`, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'slow_render', arguments: { delayMs: 2000 } },
      });
      expect((timedOut.body as { error?: { message: string } }).error?.message).toMatch(/timeout|timed out/i);

      // 2. Host disconnect while in-flight must fail with uncertain outcome and NEVER replay on reconnect
      const slowBroker = new HostMcpBroker({ hostChannelToken: 'desktop-secret', defaultCallTimeoutMs: 5000 });
      disconnect = slowBroker.attachDesktopRunner(runner, 'desktop-secret');
      const grant2 = slowBroker.issueRunGrant({
        projectId: 'proj-1',
        agentId: 'agent-1',
        runId: 'run-4',
        hostServerId: 'blender',
        ttlMs: 60_000,
        policy: () => ({ mode: 'all' }),
      });
      const inFlightPromise = slowBroker.handleAgentRpc(grant2.grantId, `Bearer ${grant2.token}`, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'slow_render', arguments: { delayMs: 2000 } },
      });
      await new Promise((r) => setTimeout(r, 30));
      disconnect();
      const disconnectedResult = await inFlightPromise;
      expect((disconnectedResult.body as { error?: { message: string } }).error?.message).toMatch(/disconnect|uncertain/i);
    } finally {
      disconnect();
      await runner.stopAll();
    }
  });

  it('completes an end-to-end HTTP round-trip from an OS-sandboxed agent while blocking direct ports and desktop channel access', async () => {
    const status = await probeAgentIsolation();
    if (!status.supported) return;

    const { dir, scriptPath } = await createMockMcpServerScript();
    const runtimeHome = join(dir, 'runtime');
    const cwd = join(dir, 'workspace');
    await mkdir(runtimeHome, { recursive: true });
    await mkdir(cwd, { recursive: true });
    const ownerTokenPath = join(runtimeHome, 'token');
    await writeFile(ownerTokenPath, 'owner-secret-token', 'utf8');

    const broker = new HostMcpBroker({ hostChannelToken: 'desktop-channel-secret' });
    const runner = new HostMcpDesktopRunner({
      definitions: [{
        hostServerId: 'blender',
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
      }],
    });
    const disconnect = broker.attachDesktopRunner(runner, 'desktop-channel-secret');

    const httpServer = createHttpServer((req, res) => {
      void broker.handleHttpRequest(req, res).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    const rawBlenderPortServer = createTcpServer((sock) => {
      sock.on('error', () => {});
      sock.end('raw-blender-port');
    });

    try {
      const brokerPort = await new Promise<number>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(0, '127.0.0.1', () => {
          const addr = httpServer.address();
          if (addr && typeof addr !== 'string') resolve(addr.port);
          else reject(new Error('missing_broker_port'));
        });
      });
      const forbiddenPort = await new Promise<number>((resolve, reject) => {
        rawBlenderPortServer.once('error', reject);
        rawBlenderPortServer.listen(0, '127.0.0.1', () => {
          const addr = rawBlenderPortServer.address();
          if (addr && typeof addr !== 'string') resolve(addr.port);
          else reject(new Error('missing_forbidden_port'));
        });
      });

      const grant = broker.issueRunGrant({
        projectId: 'proj-e2e',
        agentId: 'agent-e2e',
        runId: 'run-e2e',
        hostServerId: 'blender',
        ttlMs: 60_000,
        policy: () => ({ mode: 'allowlist', tools: ['get_scene_info', 'create_cube'] }),
      });

      const agentScript = `
const fs = require('node:fs');
const net = require('node:net');

(async () => {
  const [ownerTokenPath, brokerPortStr, forbiddenPortStr, grantId] = process.argv.slice(1);
  const token = process.env.ORQESTRIA_HOST_MCP_TOKEN;
  if (!token) process.exit(10);

  // 1. Owner token file must be unreadable
  try {
    fs.readFileSync(ownerTokenPath, 'utf8');
    process.exit(11);
  } catch (e) {
    if (!['EACCES', 'EPERM'].includes(e.code)) process.exit(12);
  }

  // 2. Unapproved local port (e.g. raw Blender addon / browser CDP port) must be unreachable
  const canConnectRaw = await new Promise((resolve) => {
    const s = net.connect(Number(forbiddenPortStr), '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  if (canConnectRaw) process.exit(13);

  // 3. Agent run token must be rejected on desktop host SSE channel
  const desktopAttempt = await fetch('http://127.0.0.1:' + brokerPortStr + '/api/host-mcp/stream', {
    headers: { authorization: 'Bearer ' + token },
  });
  if (desktopAttempt.status !== 401) process.exit(14);

  // 4. Scoped MCP tools/call succeeds through broker -> desktop runner -> mock blender MCP
  const rpcRes = await fetch('http://127.0.0.1:' + brokerPortStr + '/api/mcp/host/' + grantId, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + token,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_cube', arguments: { size: 4, outputPath: 'workspace/cube.png' } },
    }),
  });
  if (rpcRes.status !== 200) process.exit(15);
  const data = await rpcRes.json();
  fs.writeFileSync('roundtrip.json', JSON.stringify(data));
})().catch((err) => {
  console.error(err);
  process.exit(19);
});
`;

      const command = await isolateAgentCommand({
        binary: process.execPath,
        args: ['-e', agentScript, ownerTokenPath, String(brokerPort), String(forbiddenPort), grant.grantId],
        cwd,
        runtimeHome,
        denyReadDirs: [],
        denyReadFiles: [ownerTokenPath],
        allowedLoopbackPorts: [brokerPort],
        additions: { ORQESTRIA_HOST_MCP_TOKEN: grant.token },
      });
      expect(command.ok).toBe(true);
      if (!command.ok) return;
      try {
        const result = await runProcess(command.binary, command.args, { cwd, env: command.env, timeoutMs: 10_000 });
        expect(result.exitCode, result.stderr).toBe(0);
        const saved = JSON.parse(await readFile(join(cwd, 'roundtrip.json'), 'utf8'));
        expect(saved.result.content[0].text).toContain('"created":"Cube"');
        expect(saved.result.content[1].type).toBe('image');
      } finally {
        await command.cleanup?.();
      }
    } finally {
      disconnect();
      await runner.stopAll();
      await new Promise<void>((r) => httpServer.close(() => r()));
      await new Promise<void>((r) => rawBlenderPortServer.close(() => r()));
    }
  });

  it('builds approved Windows Blender and browser host MCP definitions, authority disclosures, provider run configs, and routes through Runtime HTTP', async () => {
    const defs = createWindowsHostMcpDefinitions({
      uvxBinary: 'C:\\Users\\Alice\\.local\\bin\\uvx.exe',
      npxBinary: 'C:\\Program Files\\Orqestria\\resources\\node\\npx.cmd',
      windowsProjectPath: '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo',
      windowsOutputPath: '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo\\exports',
      browserMode: { kind: 'AttachRunningBrowser', browserUrl: 'http://127.0.0.1:9222' },
    });
    expect(defs).toEqual([
      {
        hostServerId: 'blender',
        command: 'C:\\Users\\Alice\\.local\\bin\\uvx.exe',
        args: ['blender-mcp'],
        env: {
          ORQESTRIA_WINDOWS_PROJECT_PATH: '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo',
          ORQESTRIA_WINDOWS_OUTPUT_PATH: '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo\\exports',
        },
      },
      {
        hostServerId: 'chrome-devtools',
        command: 'C:\\Program Files\\Orqestria\\resources\\node\\npx.cmd',
        args: ['-y', 'chrome-devtools-mcp@latest', '--browser-url=http://127.0.0.1:9222'],
        env: {
          ORQESTRIA_WINDOWS_PROJECT_PATH: '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo',
          ORQESTRIA_WINDOWS_OUTPUT_PATH: '\\\\wsl.localhost\\Orqestria\\home\\orqestria\\Projects\\demo\\exports',
        },
      },
    ]);

    expect(describeHostConnectorAuthority('blender', { mode: 'all' })).toEqual({
      hostServerId: 'blender',
      executionLocation: 'windows-host',
      executesUnconfinedHostCode: true,
    });
    expect(describeHostConnectorAuthority('blender', { mode: 'read_only' })).toEqual({
      hostServerId: 'blender',
      executionLocation: 'windows-host',
      executesUnconfinedHostCode: false,
    });

    const rtDir = scratchDir();
    const rt = makeRuntime(rtDir);
    const ownerToken = loadOrCreateToken(rt.config.tokenPath);
    const server = createOrqestriaHttpServer(rt, { token: ownerToken });
    const { dir, scriptPath } = await createMockMcpServerScript();
    const runner = new HostMcpDesktopRunner({
      definitions: [{
        hostServerId: 'blender',
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
      }],
    });
    const disconnect = rt.hostMcp.attachDesktopRunner(runner, rt.hostMcp.desktopToken());
    try {
      const port = await new Promise<number>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
      });
      const grant = rt.hostMcp.issueRunGrant({
        projectId: 'proj-rt',
        agentId: 'agent-rt',
        runId: 'run-rt',
        hostServerId: 'blender',
        policy: () => ({ mode: 'all' }),
      });
      const codexCfg = buildHostMcpRunConfig('codex', grant, port);
      expect(codexCfg.url).toBe(`http://127.0.0.1:${port}/api/mcp/host/${grant.grantId}`);
      expect(codexCfg.allowedLoopbackPorts).toEqual([port]);

      const rpcRes = await fetch(codexCfg.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${grant.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_scene_info', arguments: { detailLevel: 'summary' } },
        }),
      });
      expect(rpcRes.status).toBe(200);
      const body = await rpcRes.json() as { result: { content: Array<{ text: string }> } };
      expect(JSON.parse(body.result.content[0]!.text).objects).toEqual(['Camera', 'Light']);
    } finally {
      disconnect();
      await runner.stopAll();
      await new Promise((r) => server.close(r));
      rt.close();
      cleanup(rtDir);
    }
  });
});
