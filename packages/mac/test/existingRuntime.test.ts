import { describe, expect, it } from 'vitest';
import { isOrqestriaWithToken } from '../src/existingRuntime.ts';

const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

describe('an Orqestria already running', () => {
  it('is ours when it accepts this data folder’s token', async () => {
    let seen: RequestInit | undefined;
    const fetch = (async (_url: string, init?: RequestInit) => { seen = init; return new Response('{"locale":"hu","agents":{"running":0,"waiting":0}}', { status: 200 }); }) as typeof globalThis.fetch;
    expect(await isOrqestriaWithToken(4317, 'tok', fetch)).toBe(true);
    expect(new Headers(seen?.headers).get('authorization')).toBe('Bearer tok');
  });

  it('is ours before any page told it a language', async () => {
    expect(await isOrqestriaWithToken(4317, 'tok', answer(200, { locale: null, agents: { running: 0, waiting: 0 } }))).toBe(true);
  });

  it('is not ours when it refuses the token', async () => {
    expect(await isOrqestriaWithToken(4317, 'tok', answer(401, { error: {} }))).toBe(false);
  });

  it('is not Orqestria when it answers something else', async () => {
    expect(await isOrqestriaWithToken(4317, 'tok', answer(200, { hello: 'world' }))).toBe(false);
  });

  it('is nothing when nobody answers', async () => {
    expect(await isOrqestriaWithToken(4317, 'tok', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch)).toBe(false);
  });
});
