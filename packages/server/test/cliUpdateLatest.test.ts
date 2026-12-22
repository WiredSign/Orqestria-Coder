import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderId } from '@orqestria/providers';
import { latestVersion, versionNumber } from '../src/cliUpdate/latest.ts';

/** Only the tags, not the whole package document: they are the answer's top level. */
const CLAUDE = 'https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags';
const CODEX = 'https://registry.npmjs.org/@openai/codex/latest';
const AGY = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const PROVIDERS: ProviderId[] = ['claude-code', 'codex', 'antigravity'];

/** Answers every request with the same body and keeps what was asked. */
function fakeFetch(body: unknown, status = 200) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const ANSWERS: Record<ProviderId, unknown> = {
  'claude-code': { latest: '2.1.346', stable: '2.1.330', next: '2.1.346' },
  codex: { version: '0.177.4' },
  antigravity: { version: '1.5.30' },
};

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'orq-cli-latest-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

const at = (fetch: typeof globalThis.fetch, platform: NodeJS.Platform = 'darwin', arch = 'arm64') => ({ home, platform, arch, fetch });

async function claudeSettings(text: string) {
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', 'settings.json'), text);
}

describe('versionNumber', () => {
  it.each([
    ['2.1.346 (Claude Code)', '2.1.346'],
    ['codex-cli 0.177.4', '0.177.4'],
    ['1.5.30\n', '1.5.30'],
  ])('reads %j', (text, version) => {
    expect(versionNumber(text)).toBe(version);
  });

  it('is null without a version', () => {
    expect(versionNumber('command not found')).toBeNull();
    expect(versionNumber('')).toBeNull();
  });
});

describe('latestVersion', () => {
  it("reads Claude Code's latest tag by default", async () => {
    const source = fakeFetch(ANSWERS['claude-code']);
    expect(await latestVersion('claude-code', at(source.fetch))).toBe('2.1.346');
    expect(source.calls.map((call) => call.url)).toEqual([CLAUDE]);
  });

  it('follows the stable channel the person set, and leaves the settings as they were', async () => {
    const settings = '{ "autoUpdatesChannel": "stable" }';
    await claudeSettings(settings);
    expect(await latestVersion('claude-code', at(fakeFetch(ANSWERS['claude-code']).fetch))).toBe('2.1.330');
    expect(await readFile(join(home, '.claude', 'settings.json'), 'utf8')).toBe(settings);
  });

  it('takes latest when the settings name no channel', async () => {
    await claudeSettings('{ "theme": "dark" }');
    expect(await latestVersion('claude-code', at(fakeFetch(ANSWERS['claude-code']).fetch))).toBe('2.1.346');
  });

  it('answers null when the channel cannot be read or is not published', async () => {
    await claudeSettings('{ "autoUpdatesChannel": "stab');
    expect(await latestVersion('claude-code', at(fakeFetch(ANSWERS['claude-code']).fetch))).toBeNull();
    await claudeSettings('{ "autoUpdatesChannel": "nightly" }');
    expect(await latestVersion('claude-code', at(fakeFetch(ANSWERS['claude-code']).fetch))).toBeNull();
  });

  it("reads Codex's latest npm release", async () => {
    const source = fakeFetch(ANSWERS.codex);
    expect(await latestVersion('codex', at(source.fetch))).toBe('0.177.4');
    expect(source.calls.map((call) => call.url)).toEqual([CODEX]);
  });

  it.each([
    ['darwin', 'arm64', 'darwin_arm64'],
    ['darwin', 'x64', 'darwin_amd64'],
    ['linux', 'x64', 'linux_amd64'],
    ['win32', 'x64', 'windows_amd64'],
    ['android', 'arm64', 'android_arm64'],
  ] as const)("reads Antigravity's manifest for %s %s", async (platform, arch, name) => {
    const source = fakeFetch(ANSWERS.antigravity);
    // A musl Linux names its own manifest; the machine running this test decides which.
    expect(await latestVersion('antigravity', at(source.fetch, platform, arch))).toBe('1.5.30');
    expect(source.calls.map((call) => call.url.replace('_musl.json', '.json'))).toEqual([`${AGY}/${name}.json`]);
  });

  it('asks nothing for a machine Antigravity has no build for', async () => {
    const source = fakeFetch(ANSWERS.antigravity);
    expect(await latestVersion('antigravity', at(source.fetch, 'darwin', 'ia32'))).toBeNull();
    expect(await latestVersion('antigravity', at(source.fetch, 'freebsd', 'x64'))).toBeNull();
    expect(source.calls).toEqual([]);
  });

  describe.each(PROVIDERS)('%s', (provider) => {
    it.each([
      ['HTTP 500', ANSWERS[provider], 500],
      ['an HTML page', '<!doctype html><title>Sign in</title>', 200],
      ['a missing field', {}, 200],
      ['a JSON null', 'null', 200],
      ['a field that is no version', { version: 7, latest: 'soon' }, 200],
    ])('answers null to %s', async (_what, body, status) => {
      expect(await latestVersion(provider, at(fakeFetch(body, status).fetch))).toBeNull();
    });

    it('answers null when nothing arrives in 10 seconds', async () => {
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      const fetch = ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
          deadline.abort(new DOMException('timed out', 'TimeoutError'));
        })) as typeof globalThis.fetch;
      expect(await latestVersion(provider, at(fetch))).toBeNull();
      expect(timeout).toHaveBeenCalledWith(10_000);
    });

    it('sends nothing about the person: no query string, no header of its own', async () => {
      const source = fakeFetch(ANSWERS[provider]);
      await latestVersion(provider, at(source.fetch));
      expect(new URL(source.calls[0]!.url).search).toBe('');
      expect(Object.keys(source.calls[0]!.init ?? {})).toEqual(['signal']);
    });
  });
});
