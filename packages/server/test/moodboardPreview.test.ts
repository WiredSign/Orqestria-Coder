import { EventEmitter } from 'node:events';
import type { RequestOptions } from 'node:https';
import { describe, expect, it, vi } from 'vitest';
const transport = vi.hoisted(() => vi.fn());
vi.mock('node:https', async (original) => ({ ...await original<object>(), request: transport }));
import { discoverDesignExamples, previewReference, validatePublicHttpsUrl, type PreviewAddress, type PreviewDependencies, type PreviewRequest, type PreviewResponse } from '../src/moodboard/preview.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const PUBLIC: PreviewAddress = { address: '93.184.216.34', family: 4 };
function response(body: string | Buffer, contentType = 'text/html', status = 200, headers: Record<string, string> = {}): PreviewResponse {
  return { status, headers: { 'content-type': contentType, ...headers }, body: (async function* () { yield Buffer.from(body); })() };
}
function fixtures(pages: Record<string, PreviewResponse>, resolve: PreviewDependencies['resolve'] = async () => [PUBLIC]) {
  const request = vi.fn(async ({ url }: PreviewRequest) => {
    const page = pages[url.href];
    if (!page) throw new Error(`Unexpected fixture URL: ${url.href}`);
    return page;
  });
  return { resolve: vi.fn(resolve), request };
}

describe('public HTTPS moodboard URLs', () => {
  it.each([
    'http://example.com', 'file:///etc/passwd', 'https://user:pass@example.com',
    'https://localhost', 'https://api.localhost', 'https://router.local', 'https://intranet',
    'https://127.0.0.1', 'https://2130706433', 'https://0x7f000001', 'https://10.0.0.1',
    'https://100.100.100.200', 'https://169.254.169.254', 'https://172.31.1.1',
    'https://192.168.1.1', 'https://192.0.2.1', 'https://198.18.0.1', 'https://224.0.0.1',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[::ffff:8.8.8.8]',
    'https://[fc00::1]', 'https://[fe80::1]', 'https://[64:ff9b::7f00:1]',
    'https://[2001:db8::1]', 'https://[2002:7f00:1::1]', 'https://[3fff::1]',
  ])('rejects a non-public URL before any request: %s', (url) => {
    expect(() => validatePublicHttpsUrl(url)).toThrow();
  });

  it('reports rejected URLs as a localized validation error', () => {
    expect(() => validatePublicHttpsUrl('http://example.com')).toThrowError(expect.objectContaining({ code: 'validation_error' }));
  });

  it('accepts a public name and globally routed IPv4/IPv6 and removes fragments', () => {
    expect(validatePublicHttpsUrl('https://example.com/design#hero').href).toBe('https://example.com/design');
    expect(validatePublicHttpsUrl('https://8.8.8.8/image.png').hostname).toBe('8.8.8.8');
    expect(validatePublicHttpsUrl('https://[2001:4860:4860::8888]/').hostname).toBe('[2001:4860:4860::8888]');
  });
});

describe('bounded moodboard preview import', () => {
  it('prefers the explicit screen image over a promotional Open Graph cover', async () => {
    const deps = fixtures({
      'https://example.com/design': response('<meta property="og:image" content="/cover.png">'),
      'https://example.com/ui.png': response(PNG, 'image/png'),
    });
    expect(await previewReference('https://example.com/design', { deps, imageUrl: 'https://example.com/ui.png' }))
      .toMatchObject({ previewStatus: 'available', image: { name: 'ui.png' } });
    expect(deps.request.mock.calls.map(([call]) => call.url.href)).toEqual(['https://example.com/design', 'https://example.com/ui.png']);
  });

  it('extracts the main shot image of a concrete Dribbble design without loading scripts or gallery thumbnails', async () => {
    const deps = fixtures({
      'https://dribbble.com/shots/12345-CRM': response('<title>CRM screen</title><img src="/avatar.png" class="avatar"><img class="shot-media" src="https://cdn.dribbble.com/ui.png"><meta property="og:image" content="/cover.png">'),
      'https://cdn.dribbble.com/ui.png': response(PNG, 'image/png'),
    });
    expect(await previewReference('https://dribbble.com/shots/12345-CRM', { deps }))
      .toMatchObject({ previewStatus: 'available', image: { name: 'ui.png' } });
    expect(deps.request).toHaveBeenCalledTimes(2);
  });

  it('extracts the Nicelydone screen matching the page UUID instead of its social cover or another screen', async () => {
    const id = '7363f5dc-6327-48aa-a512-512906e76c39';
    const screen = `https://assets.nicelydone.club/cdn-cgi/image/w=2400,h=1464,f=webp/https://assets.nicelydone.club/f/${id}.png`;
    const deps = fixtures({
      [`https://nicelydone.club/examples/screens/${id}`]: response(`<meta property="og:image" content="/_og/d/a_social.png"><img src="https://assets.nicelydone.club/logos/attio.png" alt="Attio logo"><img src="https://assets.nicelydone.club/f/other.png" alt="Other example"><img width="3024" height="1844" src="${screen}" alt="Attio The next gen of CRM from Attio" loading="eager" fetchpriority="high">`),
      [screen]: response(PNG, 'image/png'),
    });
    expect(await previewReference(`https://nicelydone.club/examples/screens/${id}`, { deps, designSearch: true, imageUrl: 'https://example.com/unrelated-cover.png' }))
      .toMatchObject({ previewStatus: 'available', image: { name: `${id}.png` } });
    expect(deps.request).toHaveBeenCalledTimes(2);
  });

  it('discovers at most sixteen unique concrete library screens without crawling links or reading script text', async () => {
    const id = (i: number) => `7363f5dc-6327-48aa-a512-${String(i).padStart(12, '0')}`;
    const links = Array.from({ length: 20 }, (_, i) => `<a href="/examples/screens/${id(i)}">Screen</a>`).join('');
    const source = 'https://nicelydone.club/examples/tags/crm-dashboard';
    const deps = fixtures({ [source]: response(`<!-- <a href="/examples/screens/${id(99)}">Fake</a> --><script>const link='<a href="/examples/screens/${id(98)}">Fake</a>';</script><a href="https://evil.example.com/examples/screens/${id(97)}">External</a><a href="/examples/screens/insights">Category</a>${links}<a href="/examples/screens/${id(0)}#again">Duplicate</a>`) });
    expect(await discoverDesignExamples(source, { deps })).toEqual(Array.from({ length: 16 }, (_, i) => `https://nicelydone.club/examples/screens/${id(i)}`));
    expect(deps.request).toHaveBeenCalledTimes(1);
  });

  it('keeps discovery to supported public library collections and rejects private redirects', async () => {
    const unsupported = fixtures({});
    expect(await discoverDesignExamples('https://dribbble.com/tags/crm', { deps: unsupported })).toEqual([]);
    expect(unsupported.request).not.toHaveBeenCalled();
    for (const location of ['https://127.0.0.1/private', 'https://other.example.com/collection']) {
      const deps = fixtures({ 'https://nicelydone.club/examples/tags/crm': response('', 'text/html', 302, { location }) });
      expect(await discoverDesignExamples('https://nicelydone.club/examples/tags/crm', { deps })).toEqual([]);
      expect(deps.request).toHaveBeenCalledTimes(1);
    }
    const controller = new AbortController(); controller.abort();
    await expect(discoverDesignExamples('https://nicelydone.club/examples/tags/crm', { deps: unsupported, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('does not mistake unknown-site or Nicelydone social previews for interface screenshots', async () => {
    for (const sourceUrl of ['https://example.com/design', 'https://nicelydone.club/examples/screens/7363f5dc-6327-48aa-a512-512906e76c39']) {
      const deps = fixtures({ [sourceUrl]: response('<meta property="og:image" content="/cover.png">') });
      expect(await previewReference(sourceUrl, { deps, designSearch: true }))
        .toMatchObject({ sourceVerified: true, previewStatus: 'unavailable', unavailableReason: 'unsupported' });
      expect(deps.request).toHaveBeenCalledTimes(1);
    }
  });

  it('does not treat a 202 challenge page as a verified design source', async () => {
    const deps = fixtures({
      'https://dribbble.com/shots/12345-CRM': response('<meta property="og:image" content="/challenge.png">', 'text/html', 202),
    });
    expect(await previewReference('https://dribbble.com/shots/12345-CRM', { deps, designSearch: true }))
      .toMatchObject({ sourceVerified: false, previewStatus: 'unavailable', unavailableReason: 'unreachable' });
    expect(deps.request).toHaveBeenCalledTimes(1);
  });

  it.each(['https://dribbble.com/tags/crm', 'https://dribbble.com/search/crm', 'https://nicelydone.club/apps/attio', 'https://nicelydone.club/examples/apps/attio'])('rejects collection pages before fetching their social covers: %s', async sourceUrl => {
    const deps = fixtures({ [sourceUrl]: response('<meta property="og:image" content="/cover.png">') });
    expect(await previewReference(sourceUrl, { deps, designSearch: true })).toMatchObject({ sourceVerified: false, previewStatus: 'unavailable', unavailableReason: 'unsupported' });
    expect(deps.request).not.toHaveBeenCalled();
  });

  it('rejects a redirect to a design collection instead of importing its cover', async () => {
    const deps = fixtures({
      'https://dribbble.com/shots/12345-CRM': response('', 'text/html', 302, { location: '/tags/crm' }),
      'https://dribbble.com/tags/crm': response('<meta property="og:image" content="/cover.png">'),
    });
    expect(await previewReference('https://dribbble.com/shots/12345-CRM', { deps, designSearch: true }))
      .toMatchObject({ previewStatus: 'unavailable', unavailableReason: 'unsupported' });
    expect(deps.request).toHaveBeenCalledTimes(1);
  });

  it('imports real Open Graph image bytes with relative URLs and decoded metadata', async () => {
    const deps = fixtures({
      'https://example.com/design': response('<title>Fallback</title><meta content="Calm &amp; clear" property="og:title"><meta property="og:image" content="/shot.png?x=1&amp;y=2">'),
      'https://example.com/shot.png?x=1&y=2': response(PNG, 'image/png'),
    });
    const result = await previewReference('https://example.com/design#hero', { deps });
    expect(result).toMatchObject({ sourceUrl: 'https://example.com/design', title: 'Calm & clear', previewStatus: 'available', image: { mime: 'image/png', name: 'shot.png', bytes: PNG } });
    expect(deps.request.mock.calls.map(([call]) => call.address)).toEqual([PUBLIC, PUBLIC]);
  });

  it('supports a directly linked image using bytes, never a fabricated placeholder', async () => {
    const deps = fixtures({ 'https://example.com/hero': response(PNG, 'application/octet-stream') });
    expect(await previewReference('https://example.com/hero', { deps })).toMatchObject({ previewStatus: 'available', image: { mime: 'image/png', name: 'hero.png' } });
    const unsupported = fixtures({ 'https://example.com/hero': response('<script>attack()</script>', 'image/png') });
    expect(await previewReference('https://example.com/hero', { deps: unsupported })).toMatchObject({ previewStatus: 'unavailable', unavailableReason: 'unsupported' });
  });

  it.each([
    [{ address: '127.0.0.1', family: 4 }],
    [PUBLIC, { address: '10.1.2.3', family: 4 }],
    [PUBLIC, { address: '::ffff:169.254.169.254', family: 6 }],
    [PUBLIC, { address: 'fe80::1', family: 6 }],
    [],
  ] as PreviewAddress[][])('blocks the whole DNS result when any address is non-public: %j', async (...addresses) => {
    const deps = fixtures({}, async () => addresses);
    expect(await previewReference('https://example.com/design', { deps })).toMatchObject({ previewStatus: 'unavailable', unavailableReason: 'blocked' });
    expect(deps.request).not.toHaveBeenCalled();
  });

  it('checks every redirect and never calls a private destination', async () => {
    const deps = fixtures({ 'https://example.com/design': response('', 'text/html', 302, { location: 'https://127.0.0.1/secret' }) });
    expect(await previewReference('https://example.com/design', { deps })).toMatchObject({ previewStatus: 'unavailable', unavailableReason: 'blocked' });
    expect(deps.request).toHaveBeenCalledTimes(1);
  });

  it('checks DNS again at a redirect and pins each request to the address actually checked', async () => {
    let lookups = 0;
    const deps = fixtures({ 'https://example.com/design': response('', 'text/html', 302, { location: '/next' }) }, async () => ++lookups === 1 ? [PUBLIC] : [{ address: '127.0.0.1', family: 4 }]);
    expect(await previewReference('https://example.com/design', { deps })).toMatchObject({ unavailableReason: 'blocked' });
    expect(deps.request).toHaveBeenCalledTimes(1);
    expect(deps.request.mock.calls[0]?.[0].address).toEqual(PUBLIC);
  });

  it('keeps a verified source link when an image is unsafe or absent', async () => {
    const deps = fixtures({ 'https://example.com/design': response('<title>A real page</title><meta name="twitter:image" content="http://169.254.169.254/secret">') });
    expect(await previewReference('https://example.com/design', { deps })).toEqual({ sourceUrl: 'https://example.com/design', sourceVerified: true, title: 'A real page', previewStatus: 'unavailable', unavailableReason: 'blocked' });
    expect(deps.request).toHaveBeenCalledTimes(1);
    const noImage = fixtures({ 'https://example.com/design': response('<title>A real page</title>') });
    expect(await previewReference('https://example.com/design', { deps: noImage })).toEqual({ sourceUrl: 'https://example.com/design', sourceVerified: true, title: 'A real page', previewStatus: 'unavailable', unavailableReason: 'unsupported' });
  });

  it('distinguishes network failures from rejected destinations without leaking errors', async () => {
    const deps = fixtures({}, async () => { throw new Error('Sensitive DNS diagnostic'); });
    expect(await previewReference('https://example.com/design', { deps })).toEqual({ sourceUrl: 'https://example.com/design', sourceVerified: false, previewStatus: 'unavailable', unavailableReason: 'unreachable' });
  });

  it('bounds HTML and image streams even when content-length is absent or lies', async () => {
    let destroyed = false;
    const large = response(Buffer.alloc(600 * 1024), 'text/html', 200, { 'content-length': '10' });
    large.destroy = () => { destroyed = true; };
    const deps = fixtures({ 'https://example.com/design': large });
    expect(await previewReference('https://example.com/design', { deps })).toMatchObject({ previewStatus: 'unavailable', unavailableReason: 'too_large' });
    expect(destroyed).toBe(true);
    const image = fixtures({ 'https://example.com/design': response(Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]), 'image/png') });
    expect(await previewReference('https://example.com/design', { deps: image })).toMatchObject({ previewStatus: 'unavailable', unavailableReason: 'too_large' });
  });

  it('stops at the global timeout even when DNS never settles', async () => {
    const deps = fixtures({}, () => new Promise(() => {}));
    expect(await previewReference('https://example.com/design', { deps, timeoutMs: 10 })).toMatchObject({ previewStatus: 'unavailable', unavailableReason: 'unreachable' });
    expect(deps.request).not.toHaveBeenCalled();
  });

  it('propagates cancellation and never requests a cancelled operation', async () => {
    const controller = new AbortController();
    controller.abort();
    const deps = fixtures({});
    await expect(previewReference('https://example.com/design', { deps, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.request).not.toHaveBeenCalled();
  });

  it('uses only the validated DNS pin in the real HTTPS adapter and sends no credentials', async () => {
    const body = response(PNG, 'image/png');
    let sentOptions: RequestOptions | undefined;
    transport.mockImplementationOnce((url: URL, options: RequestOptions, callback: (reply: object) => void) => {
      expect(url.href).toBe('https://example.com/shot');
      sentOptions = options;
      const request = Object.assign(new EventEmitter(), { end: () => queueMicrotask(() => callback({
        statusCode: 200, headers: body.headers, destroy: () => {}, [Symbol.asyncIterator]: () => body.body[Symbol.asyncIterator](),
      })) });
      return request;
    });
    const resolve = vi.fn(async () => [PUBLIC]);
    expect(await previewReference('https://example.com/shot', { deps: { resolve } })).toMatchObject({ previewStatus: 'available' });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(sentOptions).toMatchObject({ method: 'GET', agent: false, maxHeaderSize: 16384, family: 4 });
    expect(Object.keys(sentOptions!.headers ?? {}).map((key) => key.toLowerCase())).not.toEqual(expect.arrayContaining(['cookie', 'authorization']));
    const lookup = sentOptions!.lookup as (host: string, options: object, callback: (...args: unknown[]) => void) => void;
    const result = vi.fn();
    lookup('example.com', { all: true }, result);
    expect(result).toHaveBeenLastCalledWith(null, [PUBLIC]);
    lookup('example.com', { all: false }, result);
    expect(result).toHaveBeenLastCalledWith(null, PUBLIC.address, PUBLIC.family);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('bounds redirects and stops consuming the rejected response', async () => {
    let requests = 0;
    const destroy = vi.fn();
    const deps: PreviewDependencies = {
      resolve: async () => [PUBLIC],
      request: async () => { requests++; return { ...response('', 'text/html', 302, { location: '/again' }), destroy }; },
    };
    expect(await previewReference('https://example.com/start', { deps })).toMatchObject({ unavailableReason: 'unreachable' });
    expect(requests).toBe(4);
    expect(destroy).toHaveBeenCalledTimes(4);
  });

  it('bounds a stalled response stream and rejects compressed data', async () => {
    const destroy = vi.fn();
    const stalled = fixtures({ 'https://example.com/page': {
      status: 200, headers: { 'content-type': 'text/html' }, destroy,
      body: { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) },
    } });
    expect(await previewReference('https://example.com/page', { deps: stalled, timeoutMs: 10 })).toMatchObject({ unavailableReason: 'unreachable' });
    expect(destroy).toHaveBeenCalledOnce();
    const compressed = fixtures({ 'https://example.com/page': response(PNG, 'image/png', 200, { 'content-encoding': 'gzip' }) });
    expect(await previewReference('https://example.com/page', { deps: compressed })).toMatchObject({ unavailableReason: 'unsupported' });
  });

  it('only uses a supplied image hint after the source page was verified', async () => {
    const deps = fixtures({
      'https://example.com/page': response('<title>Verified source</title>'),
      'https://images.example.com/shot': response(PNG, 'image/png'),
    });
    expect(await previewReference('https://example.com/page', { deps, imageUrl: 'https://images.example.com/shot' })).toMatchObject({ previewStatus: 'available', title: 'Verified source' });
    const missing = fixtures({ 'https://example.com/page': response('', 'text/html', 404) });
    expect(await previewReference('https://example.com/page', { deps: missing, imageUrl: 'https://images.example.com/shot' })).toMatchObject({ unavailableReason: 'unreachable' });
    expect(missing.request).toHaveBeenCalledTimes(1);
  });

  it.each([202, 403, 429])('uses an image the same site serves when its page refuses automated clients (%i)', async (status) => {
    const deps = fixtures({
      'https://www.example.com/shots/1-dashboard': response('<html>challenge</html>', 'text/html', status),
      'https://cdn.example.com/upload/shot.png': response(PNG, 'image/png'),
    });
    expect(await previewReference('https://www.example.com/shots/1-dashboard', { deps, designSearch: true, imageUrl: 'https://cdn.example.com/upload/shot.png' }))
      .toMatchObject({ previewStatus: 'available', sourceVerified: true, sourceUrl: 'https://www.example.com/shots/1-dashboard', image: { name: 'shot.png' } });
  });

  it('does not use an image from another site when the page refuses automated clients', async () => {
    const deps = fixtures({ 'https://example.com/shots/1': response('', 'text/html', 403) });
    expect(await previewReference('https://example.com/shots/1', { deps, imageUrl: 'https://images.other.org/shot.png' }))
      .toMatchObject({ previewStatus: 'unavailable', sourceVerified: false, unavailableReason: 'unreachable' });
    expect(deps.request).toHaveBeenCalledTimes(1);
  });


  it('ignores metadata inside comments, scripts and style text', async () => {
    const deps = fixtures({
      'https://example.com/page': response(`<!-- <meta property="og:image" content="/fake.png"> -->
        <script>const tag = '<meta property="og:image" content="/fake.png">';</script>
        <style>/* <meta property="og:image" content="/fake.png"> */</style>
        <title>Actual title</title><meta property="og:image" content="/real.png">`),
      'https://example.com/real.png': response(PNG, 'image/png'),
    });
    expect(await previewReference('https://example.com/page', { deps })).toMatchObject({ previewStatus: 'available', title: 'Actual title', image: { name: 'real.png' } });
  });


  it('distinguishes a verified source with an unavailable image from an unsafe source', async () => {
    const goodSource = fixtures({
      'https://example.com/page': response('<title>Verified design</title><meta property="og:image" content="https://127.0.0.1/private">'),
    });
    expect(await previewReference('https://example.com/page', { deps: goodSource }))
      .toMatchObject({ sourceVerified: true, title: 'Verified design', previewStatus: 'unavailable', unavailableReason: 'blocked' });
    expect(goodSource.request).toHaveBeenCalledTimes(1);
    const badSource = fixtures({}, async () => [{ address: '127.0.0.1', family: 4 }]);
    expect(await previewReference('https://example.com/page', { deps: badSource }))
      .toMatchObject({ sourceVerified: false, previewStatus: 'unavailable', unavailableReason: 'blocked' });
    expect(badSource.request).not.toHaveBeenCalled();
  });

});
