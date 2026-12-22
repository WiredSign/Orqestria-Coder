import { m } from '@orqestria/i18n';
import { describe, expect, it } from 'vitest';
import type { BrowserDriver, BrowserOutcome, BrowserTab } from '../src/browser/driver.ts';
import { handleBrowserMcp, type BrowserMcpDeps, type BrowserRunContext } from '../src/browser/mcpServer.ts';
import type { OverlayCommand, OverlayInit } from '../src/browser/overlay.ts';
import { BrowserSession } from '../src/browser/session.ts';
import type { RunApps } from '../src/browser/appTools.ts';
import { DomainError } from '../src/errors.ts';

const INIT: OverlayInit = { agentName: 'Mira', portrait: null, waitingLabel: 'Waiting for you' };
let seq = 0;

class FakeTab implements BrowserTab {
  readonly id = `t_${String(++seq).padStart(8, '0')}`;
  readonly calls: unknown[] = [];
  current: string;
  clickOutcome: BrowserOutcome = 'done';
  gotoError: Error | null = null;
  closed = false;
  private closers: (() => void)[] = [];
  constructor(url: string) { this.current = url; }
  url() { return this.current; }
  async goto(url: string) { if (this.gotoError) throw this.gotoError; this.calls.push(['goto', url]); this.current = url; }
  async back() { this.calls.push(['back']); }
  async snapshot() { return this.snapshotText; }
  async screenshot(options?: { width?: number; full?: boolean }) { this.calls.push(options ? ['screenshot', options] : ['screenshot']); return Buffer.from('png'); }
  async resize(width: number | null, height?: number) { this.calls.push(['resize', width, height]); return width === null ? null : { width, height: height ?? 812 }; }
  snapshotText = '- button "Save" [ref=e2]';
  diagnostics?: BrowserTab['diagnostics'];
  async box(ref: string) { return ref === 'gone' ? null : { x: 10, y: 20, width: 100, height: 40 }; }
  async isPassword(ref: string) { return ref === 'pw'; }
  async click(ref: string) { this.calls.push(['click', ref]); return this.clickOutcome; }
  async type(ref: string, text: string, submit: boolean) { this.calls.push(['type', ref, text, submit]); return 'done' as const; }
  async press(key: string) { this.calls.push(['press', key]); return 'done' as const; }
  async select(ref: string, value: string) { this.calls.push(['select', ref, value]); return 'done' as const; }
  async scroll(target: unknown) { this.calls.push(['scroll', target]); }
  async overlay(command: OverlayCommand) { this.calls.push(['overlay', command]); }
  async front() { this.calls.push(['front']); }
  async close() { this.closed = true; for (const c of this.closers) c(); }
  onClosed(listener: () => void) { this.closers.push(listener); }
}

class FakeDriver implements BrowserDriver {
  readonly tabs: FakeTab[] = [];
  available() { return true; }
  async open(url: string) { const tab = new FakeTab(url); this.tabs.push(tab); return tab; }
  profileDir() { return '/h/browser/profile'; }
  async close() {}
}

function setup() {
  const driver = new FakeDriver();
  const sessions = new Map<string, BrowserSession>();
  const deps: BrowserMcpDeps = {
    sessionFor: (ctx) => {
      let s = sessions.get(ctx.key);
      if (!s) sessions.set(ctx.key, (s = new BrowserSession({ driver, init: ctx.init })));
      return s;
    },
    waitForUser: async () => 'done',
    secretValue: (name) => { throw new DomainError('not_found', m.srv_mcp_browser_no_secret({ name })); },
  };
  const ctx = (key: string, mode: BrowserRunContext['mode'] = 'workspace_write'): BrowserRunContext => ({
    key, projectId: 'p1', agentId: 'a1', agentName: 'Mira', mode, owner: { type: 'work_item', workItemId: 'w1' }, init: INIT,
  });
  let id = 0;
  const call = async (c: BrowserRunContext, name: string, args: Record<string, unknown> = {}) => {
    const reply = await handleBrowserMcp(deps, c, { jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } });
    return reply!.result as { isError?: boolean; structuredContent?: Record<string, unknown>; content: { type: string; text?: string; data?: string; mimeType?: string }[] };
  };
  const list = async (c: BrowserRunContext) => {
    const reply = await handleBrowserMcp(deps, c, { jsonrpc: '2.0', id: ++id, method: 'tools/list' });
    return (reply!.result as { tools: { name: string; annotations: { readOnlyHint: boolean } }[] }).tools;
  };
  return { driver, deps, ctx, call, list };
}

async function opened(f: ReturnType<typeof setup>, c: BrowserRunContext) {
  const result = await f.call(c, 'browser_open', { url: 'https://example.com' });
  return { tab: result.structuredContent!.tab as string, fake: f.driver.tabs.at(-1)! };
}

describe('the browser tools', () => {
  it('a read-only run lists only reading tools, all marked read-only', async () => {
    const f = setup();
    const tools = await f.list(f.ctx('r', 'read_only'));
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['browser_open', 'browser_tabs', 'browser_close', 'browser_navigate', 'browser_back', 'browser_snapshot', 'browser_screenshot', 'browser_say', 'browser_console', 'browser_network', 'browser_performance']));
    expect(tools.every((t) => t.annotations.readOnlyHint === true)).toBe(true);
  });

  it('a writing run lists every tool, and a live chat reply marks them callable under read-only CLI sandboxes', async () => {
    const f = setup();
    const names = (await f.list(f.ctx('w'))).map((t) => t.name);
    expect(names).toHaveLength(20);
    expect(names).toEqual(expect.arrayContaining(['browser_click', 'browser_type', 'browser_wait_for_user', 'browser_request_login', 'browser_point']));
    const chatTools = await f.list({ ...f.ctx('c'), owner: { type: 'chat_reply', conversationId: 'conv1', messageId: 'm1' } });
    expect(chatTools).toHaveLength(20);
    expect(chatTools.every((t) => t.annotations.readOnlyHint === true)).toBe(true);
  });

  it('requests a new encrypted sign-in box in the conversation without exposing credentials', async () => {
    const f = setup();
    const asked: unknown[] = [];
    f.deps.requestLogin = (ctx, req) => { asked.push([ctx.projectId, req]); };
    const result = await f.call(f.ctx('a'), 'browser_request_login', { name: 'do', site: 'https://cloud.digitalocean.com/login', reason: 'Sign in to DigitalOcean' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ requested: true, name: 'do', site: 'cloud.digitalocean.com' });
    expect(asked).toEqual([['p1', { name: 'do', site: 'cloud.digitalocean.com', reason: 'Sign in to DigitalOcean' }]]);
  });

  it('a read-only run cannot call a writing tool', async () => {
    const f = setup();
    const c = f.ctx('r', 'read_only');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_click', { tab, ref: 'e2' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_read_only({ name: 'browser_click' }));
    expect(fake.calls.filter((x) => (x as string[])[0] === 'click')).toEqual([]);
  });

  it('a run cannot touch another run\'s tab', async () => {
    const f = setup();
    const { tab, fake } = await opened(f, f.ctx('a'));
    const result = await f.call(f.ctx('b'), 'browser_click', { tab, ref: 'e2' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_no_tab({ tab }));
    expect(fake.calls).toEqual([]);
    expect((await f.call(f.ctx('b'), 'browser_tabs')).structuredContent).toEqual({ tabs: [] });
  });

  it.each(['browser_console', 'browser_network', 'browser_performance'])('diagnostics %s cannot read another run\'s tab', async (name) => {
    const f = setup();
    const { tab } = await opened(f, f.ctx('owner'));
    const result = await f.call(f.ctx('other', 'read_only'), name, { tab });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_no_tab({ tab }));
  });

  it('returns diagnostics to a read-only run, validates limits, and masks escaped stored secrets', async () => {
    const f = setup();
    const c = f.ctx('owner');
    const { tab, fake } = await opened(f, c);
    const secret = 'password"with\\escapes';
    f.deps.secretValue = () => secret;
    await f.call(c, 'browser_type', { tab, ref: 'pw', secret: 'credential' });
    const snapshot = { capturedAt: '2026-10-31T12:00:00.000Z', captureStartedAt: '2026-10-31T11:59:00.000Z', dropped: 0, truncated: false };
    fake.diagnostics = {
      console: (limit) => ({ ...snapshot, entries: [{ level: 'error', message: `failure ${secret} ${limit}` }] }),
      network: () => ({ ...snapshot, entries: [] }),
      performance: async () => ({ capturedAt: snapshot.capturedAt, url: 'https://example.com/', timeOrigin: 1234, readyState: 'complete', navigation: null, paints: { firstPaintMs: null, firstContentfulPaintMs: null } }),
    };
    const readOnly = f.ctx('owner', 'read_only');
    const result = await f.call(readOnly, 'browser_console', { tab, limit: 12 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.entries).toEqual([{ level: 'error', message: 'failure •••••• 12' }]);
    expect((await f.call(readOnly, 'browser_network', { tab })).structuredContent).toMatchObject({ entries: [] });
    expect((await f.call(readOnly, 'browser_performance', { tab })).structuredContent).toMatchObject({ navigation: null });
    for (const limit of [0, 101, 1.5, '5', null]) {
      const invalid = await f.call(readOnly, 'browser_console', { tab, limit });
      expect(invalid.isError).toBe(true);
      expect(invalid.content[0]?.text).toBe(m.srv_mcp_browser_bad_argument({ name: 'limit' }));
    }
  });

  it('does not present missing diagnostic support as an empty successful result', async () => {
    const f = setup();
    const c = f.ctx('owner', 'read_only');
    const { tab } = await opened(f, c);
    const result = await f.call(c, 'browser_network', { tab });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(m.srv_mcp_browser_diagnostics_unavailable());
  });

  it('only web addresses open', async () => {
    const f = setup();
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'not a url']) {
      const result = await f.call(f.ctx('a'), 'browser_open', { url });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toBe(m.srv_mcp_browser_bad_url());
    }
    expect(f.driver.tabs).toEqual([]);
  });

  it('the cursor glides before every action', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    await f.call(c, 'browser_click', { tab, ref: 'e2' });
    await f.call(c, 'browser_type', { tab, ref: 'e2', text: 'hi' });
    await f.call(c, 'browser_select', { tab, ref: 'e2', value: 'x' });
    await f.call(c, 'browser_point', { tab, ref: 'e2', text: 'Click here' });
    expect(fake.calls).toEqual([
      ['overlay', { kind: 'click', x: 60, y: 40 }], ['click', 'e2'],
      ['overlay', { kind: 'move', x: 60, y: 40 }], ['type', 'e2', 'hi', false],
      ['overlay', { kind: 'move', x: 60, y: 40 }], ['select', 'e2', 'x'],
      ['overlay', { kind: 'point', x: 60, y: 40, text: 'Click here' }],
    ]);
  });

  it('an element that is not on the page is an error and nothing happens', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_click', { tab, ref: 'gone' });
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_not_actionable({ ref: 'gone' }));
    expect(fake.calls).toEqual([]);
  });

  it('screenshot hides the overlay', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_screenshot', { tab });
    expect(fake.calls).toEqual([['overlay', { kind: 'hidden', on: true }], ['screenshot'], ['overlay', { kind: 'hidden', on: false }]]);
    expect(result.content[0]).toEqual({ type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' });
  });

  // 2026-12-19: agents built their own sizing and picture tools inside a project to see 375 px and keep pictures.
  it('resize sets the tab\'s page size until it is reset, for every mode', async () => {
    const f = setup();
    const c = f.ctx('a', 'read_only');
    const { tab, fake } = await opened(f, c);
    expect((await f.call(c, 'browser_resize', { tab, width: 375 })).structuredContent).toEqual({ width: 375, height: 812 });
    expect((await f.call(c, 'browser_resize', { tab, width: 5000, height: 10 })).structuredContent).toEqual({ width: 1920, height: 320 });
    expect((await f.call(c, 'browser_resize', { tab, width: 0 })).structuredContent).toEqual({ width: null, height: null });
    expect(fake.calls).toEqual([['resize', 375, undefined], ['resize', 1920, 320], ['resize', null, undefined]]);
  });

  it('a screenshot at a width, of the whole page, is kept beside the task when asked', async () => {
    const f = setup();
    const kept: Array<{ name: string; bytes: number }> = [];
    f.deps.keepPicture = async (_ctx, input) => { kept.push({ name: input.name, bytes: input.png.length }); return { kept: `${input.name}.png` }; };
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_screenshot', { tab, width: 375, full: true, keep: '375 week' });
    expect(fake.calls).toContainEqual(['screenshot', { width: 375, full: true }]);
    expect(kept).toEqual([{ name: '375 week', bytes: 3 }]);
    expect(result.content[0]).toMatchObject({ type: 'image' });
    expect(result.content[1]).toEqual({ type: 'text', text: expect.stringContaining('375 week.png') });
  });

  it('a picture is not kept where nothing keeps it, and the agent hears why', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab } = await opened(f, c);
    const result = await f.call(c, 'browser_screenshot', { tab, keep: 'week' });
    expect(result.content[0]).toMatchObject({ type: 'image' });
    expect(result.content[1]).toEqual({ type: 'text', text: expect.stringContaining('not kept') });
  });

  it('an uncertain click is reported, not replayed', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    fake.clickOutcome = 'uncertain';
    const result = await f.call(c, 'browser_click', { tab, ref: 'e2' });
    expect(result.structuredContent).toEqual({ outcome: 'uncertain' });
    expect(fake.calls.filter((x) => (x as string[])[0] === 'click')).toHaveLength(1);
  });

  it('a closed browser fails the call, it does not hang', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    fake.gotoError = new DomainError('conflict', m.srv_mcp_browser_closed());
    const result = await f.call(c, 'browser_navigate', { tab, url: 'https://example.org' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_closed());
  });

  it('a tab the person closed is gone from the run', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    await fake.close();
    expect((await f.call(c, 'browser_snapshot', { tab })).content[0]!.text).toBe(m.srv_mcp_browser_no_tab({ tab }));
  });

  it('a run closes a tab it is done with, and only its own', async () => {
    const f = setup();
    const c = f.ctx('a', 'read_only');
    const first = await opened(f, c);
    const second = await opened(f, c);
    const result = await f.call(c, 'browser_close', { tab: first.tab });
    expect(result.isError).toBeFalsy();
    expect(first.fake.closed).toBe(true);
    expect(second.fake.closed).toBe(false);
    expect(result.structuredContent).toEqual({ closed: first.tab, tabs: [{ tab: second.tab, url: 'https://example.com/' }] });
    expect((await f.call(f.ctx('b'), 'browser_close', { tab: second.tab })).isError).toBe(true);
    expect(second.fake.closed).toBe(false);
  });

  it('say shows the bubble, and reading returns the snapshot', async () => {
    const f = setup();
    const c = f.ctx('a', 'read_only');
    const { tab, fake } = await opened(f, c);
    await f.call(c, 'browser_say', { tab, text: 'Looking at the droplets' });
    expect(fake.calls).toEqual([['overlay', { kind: 'say', text: 'Looking at the droplets' }]]);
    expect((await f.call(c, 'browser_snapshot', { tab })).structuredContent).toEqual({ url: 'https://example.com/', snapshot: '- button "Save" [ref=e2]' });
  });

  it('waiting parks the cursor, brings Chrome forward and returns the answer', async () => {
    const f = setup();
    const asked: unknown[] = [];
    f.deps.waitForUser = async (_ctx, input) => { asked.push({ tab: input.tab.id, kind: input.kind, reason: input.reason, cost: input.cost }); return 'approved'; };
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_wait_for_user', { tab, kind: 'approval', reason: 'Create a $6 droplet', cost: '$6/mo' });
    expect(result.structuredContent).toEqual({ answer: 'approved' });
    expect(asked).toEqual([{ tab, kind: 'approval', reason: 'Create a $6 droplet', cost: '$6/mo' }]);
    expect(fake.calls).toEqual([['overlay', { kind: 'waiting', on: true }], ['front'], ['overlay', { kind: 'waiting', on: false }]]);
  });

  it('in a run nobody attends, no wait holds the run: a step comes back to the agent, an approval is not given', async () => {
    const f = setup();
    const asked: string[] = [];
    f.deps.waitForUser = async (_ctx, input) => { asked.push(input.kind); return 'approved'; };
    f.deps.unattended = () => true;
    const c = f.ctx('a');
    const { tab } = await opened(f, c);
    const step = await f.call(c, 'browser_wait_for_user', { tab, kind: 'guide_step', reason: 'Type a recipe of your own' });
    expect(step.structuredContent).toMatchObject({ answer: 'unattended' });
    const approval = await f.call(c, 'browser_wait_for_user', { tab, kind: 'approval', reason: 'Create a $6 droplet', cost: '$6/mo' });
    expect(approval.structuredContent).toMatchObject({ answer: 'declined' });
    const handover = await f.call(c, 'browser_wait_for_user', { tab, kind: 'handover', reason: 'Type the 2FA code' });
    expect(handover.structuredContent).toMatchObject({ answer: 'declined' });
    expect(asked).toEqual([]);
    // With a person there, the same approval waits for them.
    f.deps.unattended = () => false;
    expect((await f.call(c, 'browser_wait_for_user', { tab, kind: 'approval', reason: 'Create a $6 droplet', cost: '$6/mo' })).structuredContent).toEqual({ answer: 'approved' });
  });

  it('a wait of an unknown kind is refused', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab } = await opened(f, c);
    const result = await f.call(c, 'browser_wait_for_user', { tab, kind: 'pay', reason: 'x' });
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_bad_argument({ name: 'kind' }));
  });

  it('a secret is typed but never echoed', async () => {
    const f = setup();
    f.deps.secretValue = (name) => { if (name === 'do') return 'pw1'; throw new DomainError('not_found', m.srv_mcp_browser_no_secret({ name })); };
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_type', { tab, ref: 'pw', secret: 'do' });
    expect(fake.calls.at(-1)).toEqual(['type', 'pw', 'pw1', false]);
    expect(JSON.stringify(result)).not.toContain('pw1');
    expect(JSON.stringify(fake.calls.filter((x) => (x as unknown[])[0] === 'overlay'))).not.toContain('pw1');
  });

  it('a stored password goes only into a password field', async () => {
    const f = setup();
    f.deps.secretValue = () => 'pw1';
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_type', { tab, ref: 'e2', secret: 'do' });
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_secret_not_password());
    expect(fake.calls).toEqual([]);
  });

  it('a typed password never comes back in a later result', async () => {
    const f = setup();
    f.deps.secretValue = () => 'pw1';
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    await f.call(c, 'browser_type', { tab, ref: 'pw', secret: 'do' });
    fake.snapshotText = '- textbox "Password": pw1';
    fake.current = 'https://example.com/?p=pw1';
    const snapshot = await f.call(c, 'browser_snapshot', { tab });
    const tabs = await f.call(c, 'browser_tabs');
    expect(JSON.stringify([snapshot, tabs])).not.toContain('pw1');
    expect(snapshot.structuredContent!.snapshot).toContain('••••');
  });

  it('an unknown secret names only the name', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_type', { tab, ref: 'pw', secret: 'x' });
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_no_secret({ name: 'x' }));
    expect(fake.calls).toEqual([]);
  });

  it('a user name and a code go into any field, and the page address goes with the request', async () => {
    const f = setup();
    const asked: unknown[] = [];
    f.deps.secretValue = (name, field, pageUrl) => { asked.push([name, field, pageUrl]); return field === 'username' ? 'ops@example.com' : '123456'; };
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    await f.call(c, 'browser_type', { tab, ref: 'e2', secret: 'do', field: 'username' });
    expect(fake.calls.at(-1)).toEqual(['type', 'e2', 'ops@example.com', false]);
    await f.call(c, 'browser_type', { tab, ref: 'e3', secret: 'do', field: 'totp', submit: true });
    expect(fake.calls.at(-1)).toEqual(['type', 'e3', '123456', true]);
    expect(asked).toEqual([['do', 'username', 'https://example.com/'], ['do', 'totp', 'https://example.com/']]);
    const bad = await f.call(c, 'browser_type', { tab, ref: 'e2', secret: 'do', field: 'pin' });
    expect(bad.content[0]!.text).toBe(m.srv_mcp_browser_bad_argument({ name: 'field' }));
  });

  it('text and secret together are refused', async () => {
    const f = setup();
    const c = f.ctx('a');
    const { tab, fake } = await opened(f, c);
    const result = await f.call(c, 'browser_type', { tab, ref: 'e2', text: 'a', secret: 'do' });
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_text_or_secret());
    expect(fake.calls).toEqual([]);
  });

  it('a missing argument names the argument', async () => {
    const f = setup();
    const result = await f.call(f.ctx('a'), 'browser_open', {});
    expect(result.content[0]!.text).toBe(m.srv_mcp_browser_bad_argument({ name: 'url' }));
  });
});

describe('the browser token variable', () => {
  it('is taken out of Orqestria\'s own environment', async () => {
    const { forgetRunVariables } = await import('../src/images/tools.ts');
    const env: NodeJS.ProcessEnv = { ORQESTRIA_BROWSER_TOKEN: 'secret', KEEP: '1' };
    forgetRunVariables(env);
    expect(env).toEqual({ KEEP: '1' });
  });
});

describe('native app tools', () => {
  type Sent = { what: string; args: unknown[] };
  function withApps(offered: boolean) {
    const f = setup();
    const sent: Sent[] = [];
    // A 2x screen: the picture has twice the window's points.
    const png = Buffer.alloc(32);
    png.writeUInt32BE(1600, 16);
    const window = { id: 77, pid: 4242, title: 'Tide Planner', x: 100, y: 50, width: 800, height: 600 };
    let running: { pgid: number } | null = null;
    const native = {
      access: async () => ({ accessibility: true, screen: true }),
      windows: async (pgid: number) => (pgid === 4242 ? [{ ...window, width: 40, height: 20, id: 78 }, window] : []),
      screenshot: async (id: number) => { sent.push({ what: 'screenshot', args: [id] }); return png; },
      tree: async () => [{ id: '0.1', role: 'AXButton', title: 'Add tide', x: 140, y: 90, width: 60, height: 20 }],
      press: async (...args: unknown[]) => { sent.push({ what: 'press', args }); },
      click: async (...args: unknown[]) => { sent.push({ what: 'click', args }); },
      scroll: async (...args: unknown[]) => { sent.push({ what: 'scroll', args }); },
      type: async (...args: unknown[]) => { sent.push({ what: 'type', args }); },
      key: async (...args: unknown[]) => { sent.push({ what: 'key', args }); },
      focus: async (...args: unknown[]) => { sent.push({ what: 'focus', args }); },
    } as unknown as RunApps['native'];
    f.deps.apps = {
      offered: () => offered,
      native,
      open: async () => (running = { pgid: 4242 }),
      current: async () => running,
      close: async () => { running = null; },
    };
    return { ...f, sent };
  }

  it('lists the app tools only for a project that starts a native app', async () => {
    const off = withApps(false);
    expect((await off.list(off.ctx('r1'))).some((t) => t.name.startsWith('app_'))).toBe(false);
    expect((await off.call(off.ctx('r1'), 'app_open')).isError).toBe(true);
    const on = withApps(true);
    expect((await on.list(on.ctx('r1'))).map((t) => t.name)).toEqual(expect.arrayContaining(['app_open', 'app_screenshot', 'app_elements', 'app_click', 'app_type', 'app_key', 'app_close']));
  });

  it('drives a mobile app on its phone through the phone, in the phone\'s pixels', async () => {
    const f = withApps(true);
    const taps: unknown[][] = [];
    f.deps.apps = {
      ...f.deps.apps!,
      open: async () => ({ pgid: 9, device: 'emulator-5554' }),
      current: async () => ({ pgid: 9, device: 'emulator-5554' }),
      devices: {
        size: async () => ({ width: 1080, height: 2400 }),
        elements: async () => [{ id: '3', depth: 1, role: 'Button', title: 'Add tide', x: 48, y: 376, width: 984, height: 126 }],
        tap: async (...args: unknown[]) => { taps.push(args); },
      } as unknown as NonNullable<RunApps['devices']>,
    };
    const c = f.ctx('r1');
    expect(JSON.parse((await f.call(c, 'app_open')).content[0]!.text!)).toEqual({ title: 'Android phone emulator-5554', width: 1080, height: 2400 });
    expect(JSON.parse((await f.call(c, 'app_elements')).content[0]!.text!).elements[0]).toMatchObject({ id: '3', x: 48, y: 376 });
    await f.call(c, 'app_click', { x: 540, y: 439 });
    expect(taps).toEqual([['emulator-5554', 540, 439, 'left']]);
    expect(f.sent).toEqual([]);
  });

  it('acts on the app it opened, in points of its main window', async () => {
    const f = withApps(true);
    const c = f.ctx('r1');
    expect((await f.call(c, 'app_click', { x: 1, y: 1 })).isError).toBe(true);
    const opened = await f.call(c, 'app_open');
    expect(JSON.parse(opened.content[0]!.text!)).toEqual({ title: 'Tide Planner', width: 800, height: 600 });
    const elements = JSON.parse((await f.call(c, 'app_elements')).content[0]!.text!);
    expect(elements.elements[0]).toMatchObject({ id: '0.1', title: 'Add tide', x: 40, y: 40 });
    await f.call(c, 'app_click', { x: 70, y: 50 });
    await f.call(c, 'app_key', { combo: 'cmd+s', focus: true });
    expect(f.sent).toEqual([
      { what: 'click', args: [4242, 170, 100, 'left', false, 77] },
      { what: 'focus', args: [4242] },
      { what: 'key', args: [4242, 'cmd+s'] },
    ]);
    const shot = await f.call(c, 'app_screenshot');
    expect(shot.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(JSON.parse(shot.content[1]!.text!)).toMatchObject({ scale: 2 });
    expect((await f.call(c, 'app_click', { x: 'far', y: 1 })).isError).toBe(true);
    await f.call(c, 'app_close');
    expect((await f.call(c, 'app_type', { text: 'high tide' })).isError).toBe(true);
  });
});
