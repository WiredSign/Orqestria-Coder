/**
 * The newest release of each agent CLI, asked from where its vendor's installer gets it. The requests are plain
 * GETs of public files: nothing about the person goes with them. Anything that cannot be read is null, never a guess.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderId } from '@orqestria/providers';

const NPM = 'https://registry.npmjs.org';
const ANTIGRAVITY = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const TIMEOUT_MS = 10_000;

type Lookup = { home: string; platform: NodeJS.Platform; arch: string; fetch?: typeof fetch };

/** The version in what a CLI prints about itself: '2.1.346 (Claude Code)', 'codex-cli 0.177.4', '1.5.30'. */
export function versionNumber(text: string): string | null {
  return /\d+\.\d+\.\d+/.exec(text)?.[0] ?? null;
}

/** The release channel the person chose in Claude Code; its settings are only read. */
async function claudeChannel(home: string): Promise<unknown> {
  try {
    const settings = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8')) as { autoUpdatesChannel?: unknown };
    return settings.autoUpdatesChannel ?? 'latest';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'latest';
    throw error;
  }
}

/** The platform as Antigravity's installer (install.sh, install.ps1) names it; null when it has no build. */
function antigravityPlatform(platform: NodeJS.Platform, arch: string): string | null {
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' || platform === 'linux' || platform === 'android' ? platform : null;
  if (!cpu || !os) return null;
  const musl = os === 'linux' && ['x86_64', 'aarch64'].some((name) => existsSync(`/lib/libc.musl-${name}.so.1`));
  return `${os}_${cpu}${musl ? '_musl' : ''}`;
}

export async function latestVersion(provider: ProviderId, o: Lookup): Promise<string | null> {
  const get = async (url: string): Promise<any> => {
    const response = await (o.fetch ?? fetch)(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return response.ok ? response.json() : null;
  };
  const release = async (): Promise<unknown> => {
    switch (provider) {
      case 'claude-code': {
        const channel = await claudeChannel(o.home);
        // Only the release tags, at the top level of the answer: the whole package document is many megabytes.
        return (await get(`${NPM}/-/package/@anthropic-ai/claude-code/dist-tags`))?.[String(channel)];
      }
      case 'codex':
        return (await get(`${NPM}/@openai/codex/latest`))?.version;
      case 'antigravity': {
        const platform = antigravityPlatform(o.platform, o.arch);
        return platform && (await get(`${ANTIGRAVITY}/${platform}.json`))?.version;
      }
    }
  };
  try {
    const version = await release();
    return typeof version === 'string' ? versionNumber(version) : null;
  } catch {
    return null;
  }
}
