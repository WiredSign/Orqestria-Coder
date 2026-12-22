import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type SupportedMcpClient = 'claude' | 'codex' | 'antigravity';

export interface InitSitesMcpOptions {
  token: string;
  mcpUrl?: string;
  clients?: readonly SupportedMcpClient[];
  homeDir?: string;
  bundleSourcePath?: string;
  nodeExecPath?: string;
}

export interface SavedSitesAuth {
  token: string;
  mcpUrl: string;
  updatedAt: string;
}

export interface InitSitesMcpResult {
  authFilePath: string;
  bridgeScriptPath: string;
  configuredClients: SupportedMcpClient[];
  configPaths: Record<SupportedMcpClient, string>;
  claudeDesktopConfigPath: string;
}

export interface ResolveInitTokenOptions {
  argvToken?: string;
  forceStdin?: boolean;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    pause?: () => void;
    resume?: () => void;
  };
  stderr?: NodeJS.WritableStream;
}

interface StdioEntry {
  command: string;
  args: readonly string[];
}

const DEFAULT_MCP_URL = 'https://orqestria.com/mcp/sites';
const PACKAGE_URL = 'https://orqestria.com/orqestria-sites-mcp.tgz';
const BUILD_PLACEHOLDER = '__ORQ_SITES_BUILD__';
// bundle.ts swaps this for a hash of the built CLI. npx caches a tarball URL forever, so each build
// needs its own URL or people who installed once keep running the old code.
const BUILD_ID: string = '__ORQ_SITES_BUILD__';

export function packageSpecFor(buildId: string): string {
  return buildId === BUILD_PLACEHOLDER ? PACKAGE_URL : `${PACKAGE_URL}?v=${buildId}`;
}

export const DEFAULT_PACKAGE_SPEC = packageSpecFor(BUILD_ID);
const TOKEN_PATTERN = /^orq_sites_[A-Za-z0-9_-]{20,128}$/;
const SERVER_NAME = 'orqestria-sites';

export function validateSitesToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (!TOKEN_PATTERN.test(trimmed)) {
    throw new Error('Invalid Orqestria Sites token (expected orq_sites_...).');
  }
  return trimmed;
}

export function validateMcpUrl(rawUrl?: string): string {
  const candidate = (rawUrl ?? DEFAULT_MCP_URL).trim();
  const parsed = new URL(candidate);
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('MCP URL must use HTTPS (or localhost HTTP for local testing).');
  }
  return parsed.toString();
}

export async function resolveInitToken(options: ResolveInitTokenOptions = {}): Promise<string> {
  const explicit = (options.argvToken ?? '').trim();
  if (explicit !== '') {
    return explicit;
  }

  const envVars = options.env ?? process.env;
  const fromEnv = (envVars.ORQESTRIA_SITES_TOKEN ?? '').trim();
  if (fromEnv !== '' && !options.forceStdin) {
    return fromEnv;
  }

  const input = options.stdin ?? (process.stdin as ResolveInitTokenOptions['stdin']);
  if (!input) {
    return '';
  }

  if (input.isTTY && !options.forceStdin) {
    return readMutedTtyLine(input, options.stderr ?? process.stderr);
  }

  return readPipedFirstLine(input);
}

function readPipedFirstLine(input: NonNullable<ResolveInitTokenOptions['stdin']>): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total <= 8192) {
        chunks.push(buf);
      }
    };
    const onEnd = (): void => {
      cleanup();
      const raw = Buffer.concat(chunks).toString('utf8');
      const line = raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s !== '');
      resolve(line ?? '');
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
    };

    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    input.resume?.();
  });
}

function readMutedTtyLine(
  input: NonNullable<ResolveInitTokenOptions['stdin']>,
  output: NodeJS.WritableStream,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    output.write('Paste your Orqestria Sites token (orq_sites_..., input hidden): ');
    let chars: string[] = [];

    const finish = (err?: Error): void => {
      input.removeListener('data', onData);
      input.removeListener('error', onError);
      try {
        input.setRawMode?.(false);
      } catch {
        // Ignore if stream closed before raw mode reset
      }
      input.pause?.();
      output.write('\n');
      if (err) {
        reject(err);
      } else {
        resolve(chars.join('').trim());
      }
    };

    const onError = (err: Error): void => finish(err);

    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\x03' || ch === '\x04') {
          finish(new Error('Aborted.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          finish();
          return;
        }
        if (ch === '\x7f' || ch === '\x08') {
          chars.pop();
          continue;
        }
        if (ch >= ' ') {
          chars.push(ch);
        }
      }
    };

    try {
      input.setRawMode?.(true);
    } catch {
      // Proceed even if custom stream cannot toggle OS raw mode
    }
    input.on('data', onData);
    input.on('error', onError);
    input.resume?.();
  });
}

export function initSitesMcp(options: InitSitesMcpOptions): InitSitesMcpResult {
  const home = options.homeDir ?? homedir();
  const token = validateSitesToken(options.token);
  const mcpUrl = validateMcpUrl(options.mcpUrl);
  const targets: SupportedMcpClient[] = options.clients
    ? [...options.clients]
    : ['claude', 'codex', 'antigravity'];

  const authFilePath = join(home, '.orqestria', 'sites.json');
  const authPayload: SavedSitesAuth = {
    token,
    mcpUrl,
    updatedAt: new Date().toISOString(),
  };
  writeSecretJsonAtomically(authFilePath, authPayload);

  const bridgeScriptPath = installLocalBridgeAtomically(home, options.bundleSourcePath);
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const stdioEntry: StdioEntry = bridgeScriptPath
    ? { command: nodeExec, args: [bridgeScriptPath, 'serve'] }
    : { command: 'npx', args: ['-y', DEFAULT_PACKAGE_SPEC, 'serve'] };

  const configPaths: Record<SupportedMcpClient, string> = {
    claude: join(home, '.claude.json'),
    codex: join(home, '.codex', 'config.toml'),
    antigravity: join(home, '.gemini', 'antigravity', 'mcp_config.json'),
  };
  const claudeDesktopConfigPath = resolveClaudeDesktopConfigPath(home, Boolean(options.homeDir));

  for (const client of targets) {
    if (client === 'claude') {
      mergeJsonMcpServer(configPaths.claude, stdioEntry);
      mergeJsonMcpServer(claudeDesktopConfigPath, stdioEntry);
    } else if (client === 'antigravity') {
      mergeJsonMcpServer(configPaths.antigravity, stdioEntry);
    } else if (client === 'codex') {
      mergeCodexTomlMcpServer(configPaths.codex, stdioEntry);
    }
  }

  return {
    authFilePath,
    bridgeScriptPath,
    configuredClients: targets,
    configPaths,
    claudeDesktopConfigPath,
  };
}

function resolveBundleSourcePath(explicitPath?: string): string | null {
  if (explicitPath && existsSync(explicitPath)) {
    return explicitPath;
  }
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.endsWith('.mjs') && existsSync(selfPath)) {
    return selfPath;
  }
  const distCandidate = join(dirname(selfPath), '..', 'dist', 'cli.mjs');
  if (existsSync(distCandidate)) {
    return distCandidate;
  }
  return null;
}

function installLocalBridgeAtomically(home: string, explicitSourcePath?: string): string {
  const source = resolveBundleSourcePath(explicitSourcePath);
  if (!source) {
    return '';
  }
  const binDir = join(home, '.orqestria', 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  chmodSync(binDir, 0o700);
  const targetPath = join(binDir, 'orqestria-sites-mcp.mjs');
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  copyFileSync(source, tmpPath);
  chmodSync(tmpPath, 0o700);
  renameSync(tmpPath, targetPath);
  chmodSync(targetPath, 0o700);
  return targetPath;
}

function resolveClaudeDesktopConfigPath(home: string, explicitHome: boolean): string {
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'win32') {
    const appData = !explicitHome && process.env.APPDATA ? process.env.APPDATA : join(home, 'AppData', 'Roaming');
    return join(appData, 'Claude', 'claude_desktop_config.json');
  }
  return join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

export function loadSavedSitesAuth(homeDir?: string): SavedSitesAuth {
  const envToken = process.env.ORQESTRIA_SITES_TOKEN;
  const envUrl = process.env.ORQESTRIA_SITES_URL;
  if (envToken) {
    return {
      token: validateSitesToken(envToken),
      mcpUrl: validateMcpUrl(envUrl),
      updatedAt: new Date().toISOString(),
    };
  }

  const home = homeDir ?? homedir();
  const authPath = join(home, '.orqestria', 'sites.json');
  if (!existsSync(authPath)) {
    throw new Error(
      `Missing ${authPath}. Run: npx -y '${DEFAULT_PACKAGE_SPEC}' init`,
    );
  }
  const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as Partial<SavedSitesAuth>;
  return {
    token: validateSitesToken(String(parsed.token ?? '')),
    mcpUrl: validateMcpUrl(parsed.mcpUrl),
    updatedAt: String(parsed.updatedAt ?? ''),
  };
}

function writeSecretJsonAtomically(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

function mergeJsonMcpServer(filePath: string, stdioEntry: StdioEntry): void {
  mkdirSync(dirname(filePath), { recursive: true });
  let root: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (raw !== '') {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = { ...(parsed as Record<string, unknown>) };
      }
    }
  }

  const existingServers =
    root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};

  existingServers[SERVER_NAME] = {
    command: stdioEntry.command,
    args: [...stdioEntry.args],
  };
  root.mcpServers = existingServers;

  writeFileSync(filePath, JSON.stringify(root, null, 2) + '\n', 'utf8');
}

function mergeCodexTomlMcpServer(filePath: string, stdioEntry: StdioEntry): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  const cleaned = stripTomlSection(existing, `mcp_servers.${SERVER_NAME}`).trimEnd();

  const block = [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify(stdioEntry.command)}`,
    `args = [${stdioEntry.args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ].join('\n');

  const next = cleaned === '' ? `${block}\n` : `${cleaned}\n\n${block}\n`;
  writeFileSync(filePath, next, 'utf8');
}

function stripTomlSection(toml: string, sectionName: string): string {
  const lines = toml.split(/\r?\n/);
  const out: string[] = [];
  const headerExact = `[${sectionName}]`;
  const headerSub = `[${sectionName}.`;
  let skipping = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      skipping = trimmed === headerExact || trimmed.startsWith(headerSub);
    }
    if (!skipping) {
      out.push(line);
    }
  }

  return out.join('\n');
}
