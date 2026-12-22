import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

export interface BridgeAuth {
  token: string;
  mcpUrl: string;
}

export interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

// keyword-ok: file names
const IGNORED_NAMES = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '.DS_Store',
  '.env',
  '.env.local',
  '.env.production',
  '.user.ini',
  'php.ini',
  '.htaccess',
  '.htpasswd',
]);

const MAX_FILES_PER_DEPLOY = 2000;

const LOCAL_DEPLOY_DIRECTORY_TOOL = {
  name: 'sites_deploy_directory',
  description:
    'Deploy an entire local directory (HTML, CSS, JS, images, fonts, or PHP 8.3 + SQLite files on 200mb/400mb slots) directly to an Orqestria Sites slot without pasting file contents into chat.',
  inputSchema: {
    type: 'object',
    properties: {
      site: {
        type: 'string',
        description: 'Target slot slug, hostname, or site_... public ID.',
      },
      directory: {
        type: 'string',
        description: 'Local directory path to upload as the web root (e.g. "./dist" or ".").',
      },
    },
    required: ['site', 'directory'],
  },
} as const;

export function collectDirectoryFilesBase64(rootDir: string): Record<string, string> {
  const absRoot = resolve(rootDir);
  const rootStat = lstatSync(absRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`Not a regular directory: ${absRoot}`);
  }

  const files: Record<string, string> = {};
  let count = 0;

  function walk(currentDir: string): void {
    for (const entry of readdirSync(currentDir)) {
      if (IGNORED_NAMES.has(entry) || entry.startsWith('.env.')) {
        continue;
      }
      const fullPath = join(currentDir, entry);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        continue;
      }
      if (st.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!st.isFile()) {
        continue;
      }
      count += 1;
      if (count > MAX_FILES_PER_DEPLOY) {
        throw new Error(`Directory exceeds maximum of ${MAX_FILES_PER_DEPLOY} files.`);
      }
      const rel = relative(absRoot, fullPath).split(sep).join('/');
      files[rel] = readFileSync(fullPath).toString('base64');
    }
  }

  walk(absRoot);
  if (count === 0) {
    throw new Error('Directory contains no deployable files.');
  }
  return files;
}

export async function handleBridgeRpc(
  message: JsonRpcMessage,
  auth: BridgeAuth,
): Promise<JsonRpcMessage | null> {
  const isNotification = !('id' in message);
  if (isNotification) {
    await forwardRpc(message, auth).catch(() => null);
    return null;
  }

  if (message.method === 'tools/list') {
    const upstream = await forwardRpc(message, auth);
    if (
      upstream &&
      upstream.result &&
      typeof upstream.result === 'object' &&
      Array.isArray((upstream.result as { tools?: unknown[] }).tools)
    ) {
      const existing = (upstream.result as { tools: unknown[] }).tools;
      return {
        ...upstream,
        result: {
          ...(upstream.result as Record<string, unknown>),
          tools: [...existing, LOCAL_DEPLOY_DIRECTORY_TOOL],
        },
      };
    }
    return upstream;
  }

  if (
    message.method === 'tools/call' &&
    message.params &&
    message.params.name === 'sites_deploy_directory'
  ) {
    const args = (message.params.arguments ?? {}) as Record<string, unknown>;
    const site = String(args.site ?? '').trim();
    const directory = String(args.directory ?? '').trim();
    if (!site || !directory) {
      return {
        jsonrpc: '2.0',
        id: message.id ?? null,
        result: {
          content: [{ type: 'text', text: 'Both `site` and `directory` are required.' }],
          isError: true,
        },
      };
    }

    try {
      const files = collectDirectoryFilesBase64(directory);
      return await forwardRpc(
        {
          jsonrpc: '2.0',
          id: message.id ?? null,
          method: 'tools/call',
          params: {
            name: 'sites_deploy',
            arguments: {
              site,
              files,
              filesEncodingBase64: true,
            },
          },
        },
        auth,
      );
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: message.id ?? null,
        result: {
          content: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : 'Failed to package local directory.',
            },
          ],
          isError: true,
        },
      };
    }
  }

  return await forwardRpc(message, auth);
}

async function forwardRpc(message: JsonRpcMessage, auth: BridgeAuth): Promise<JsonRpcMessage> {
  const res = await fetch(auth.mcpUrl, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${auth.token}`,
    },
    body: JSON.stringify(message),
  });

  if (res.status === 202) {
    return { jsonrpc: '2.0', id: message.id ?? null, result: {} };
  }

  if (!res.ok) {
    return {
      jsonrpc: '2.0',
      id: message.id ?? null,
      error: {
        code: -32000,
        message: `Orqestria Sites MCP HTTP ${res.status}`,
      },
    };
  }

  return (await res.json()) as JsonRpcMessage;
}

export async function runStdioBridge(auth: BridgeAuth): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as JsonRpcMessage;
      const response = await handleBridgeRpc(parsed, auth);
      if (response !== null) {
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }) + '\n',
      );
    }
  }
}
