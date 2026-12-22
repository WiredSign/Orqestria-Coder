import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateToken } from '../src/auth.ts';
import { MAX_AVATAR_BYTES } from '../src/avatars.ts';
import { createHttpServer } from '../src/http.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRuntime, scratchDir } from './helpers.ts';

let dir: string;
let rt: Runtime;
let server: Server;
let base: string;
let token: string;

beforeEach(async () => {
  dir = scratchDir();
  rt = makeRuntime(dir);
  token = loadOrCreateToken(rt.config.tokenPath);
  server = createHttpServer(rt, { token });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rt.close();
  cleanup(dir);
});

/** The first bytes of each accepted format; the store reads the type from them, never from a header. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg body')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 body')]);

const upload = (bytes: Buffer, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) =>
  fetch(`${base}/api/agents/avatar`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body: bytes });

describe('agent avatar upload', () => {
  it('stores a picture and serves it at the returned URL without the token', async () => {
    const res = await upload(WEBP);
    expect(res.status).toBe(201);
    const { url } = await res.json() as { url: string };
    expect(url).toMatch(/^\/avatars\/[0-9a-f]{32}\.webp$/);

    const served = await fetch(`${base}${url}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/webp');
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await served.arrayBuffer())).toEqual(WEBP);
  });

  it('names the file after its content and type, so the same picture is stored once', async () => {
    const first = await (await upload(PNG)).json() as { url: string };
    const again = await (await upload(PNG)).json() as { url: string };
    const jpeg = await (await upload(JPEG)).json() as { url: string };
    expect(again.url).toBe(first.url);
    expect(first.url).toMatch(/\.png$/);
    expect(jpeg.url).toMatch(/\.jpg$/);
  });

  it('refuses anything that is not a PNG, JPEG or WebP picture', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = await upload(svg);
    expect(res.status).toBe(400);
    expect((await res.json() as { error: { code: string } }).error.code).toBe('validation_error');
  });

  it('refuses a picture over the size limit', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_AVATAR_BYTES)]);
    expect((await upload(big)).status).toBe(413);
  });

  it('needs the token to upload', async () => {
    expect((await upload(PNG, {})).status).toBe(401);
  });

  it('serves only stored pictures from the avatars folder', async () => {
    expect((await fetch(`${base}/avatars/${'0'.repeat(32)}.png`)).status).toBe(404);
    expect((await fetch(`${base}/avatars/..%2Ftoken`)).status).toBe(404);
    expect((await fetch(`${base}/avatars/notes.txt`)).status).toBe(404);
  });
});
