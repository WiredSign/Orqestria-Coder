import { afterEach, describe, expect, it } from 'vitest';
import { squareCrop } from '../app/avatarUpload';
import { ApiError, OrqestriaClient } from '../src/client/api';

describe('squareCrop', () => {
  it('cuts the middle square out of a wide picture', () => {
    expect(squareCrop(1200, 800)).toEqual({ sx: 200, sy: 0, size: 800 });
  });

  it('keeps the top of a tall picture, where the face usually is', () => {
    expect(squareCrop(800, 1200)).toEqual({ sx: 0, sy: 0, size: 800 });
  });

  it('takes a square picture whole', () => {
    expect(squareCrop(500, 500)).toEqual({ sx: 0, sy: 0, size: 500 });
  });
});

describe('OrqestriaClient.uploadAvatar', () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });

  it('posts the picture itself and returns the URL the server stored it at', async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent = { url, init };
      return new Response(JSON.stringify({ url: '/avatars/abc.webp' }), { status: 201 });
    }) as typeof fetch;
    const picture = new Blob(['webp'], { type: 'image/webp' });
    const result = await new OrqestriaClient({ token: 't' }).uploadAvatar(picture);
    expect(result).toEqual({ url: '/avatars/abc.webp' });
    expect(sent!.url).toBe('/api/agents/avatar');
    expect(sent!.init.method).toBe('POST');
    expect(sent!.init.body).toBe(picture);
    expect((sent!.init.headers as Record<string, string>)['Content-Type']).toBe('image/webp');
    expect((sent!.init.headers as Record<string, string>).Authorization).toBe('Bearer t');
  });

  it("passes the server's refusal on as an ApiError", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { code: 'validation_error', message: 'Not a picture' } }), { status: 400 })) as typeof fetch;
    const error = await new OrqestriaClient({ token: 't' }).uploadAvatar(new Blob(['x'])).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('validation_error');
    expect((error as ApiError).message).toBe('Not a picture');
  });
});
