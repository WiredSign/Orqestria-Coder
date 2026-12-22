import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Notice } from '../src/client/api';
import { m } from '@orqestria/i18n';
import { noticeActionLabel, noticeTarget, noticeText, showNotice } from '../app/noticeToast';

const UNTIL = '2026-10-21T14:05:00.000Z';
const subject = { kind: 'run' as const, projectId: 'p1', runId: 'r1', workItemId: 'w1', title: 'Add health check' };
const time = (iso: string) => new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('noticeText', () => {
  it('distinguishes paused and failed checks from quota waits in the toast', () => {
    const text = noticeText({ type: 'parked', agent: 'Leo', subject, providers: [
      { provider: 'claude-code', hold: null, until: null, paused: true },
      { provider: 'codex', hold: null, until: null, checkFailed: true },
    ] });
    expect(text).toContain(m.task_block_provider_paused({ provider: 'Claude Code' }));
    expect(text).toContain(m.task_block_provider_check_waiting({ provider: 'Codex CLI' }));
    expect(text).not.toContain('Out of quota');
  });
  it('says that an agent waits in the browser', () => {
    expect(noticeText({ type: 'needs_you', what: 'browser', agent: 'Leo', title: 'Solve the CAPTCHA', subject })).toBe(m.shell_notice_needs_you_browser({ agent: 'Leo', title: 'Solve the CAPTCHA' }));
  });

  it('names the agent, the task, the CLIs and when it continues', () => {
    const notice: Notice = {
      type: 'parked', agent: 'Leo', subject,
      providers: [{ provider: 'claude-code', hold: 'quota exhausted', until: '2026-10-21T18:00:00.000Z' }, { provider: 'codex', hold: 'rate limited', until: UNTIL }],
    };
    expect(noticeText(notice)).toBe(`Leo is waiting (Add health check). Out of quota: Claude Code and Codex CLI. Leo continues at ${time(UNTIL)}.`);
  });

  it('says it continues as soon as a CLI is back when none reported a time', () => {
    const notice: Notice = { type: 'parked', agent: 'Leo', subject: { kind: 'chat', projectId: 'p1', conversationId: 'c1', messageId: 'm1' }, providers: [{ provider: 'antigravity', hold: null, until: null }] };
    expect(noticeText(notice)).toBe('Leo is waiting (Agent Hub). Out of quota: Antigravity. Leo continues as soon as one is back.');
  });

  it('says that the agent continues, or that no CLI can run it', () => {
    expect(noticeText({ type: 'resumed', agent: 'Leo', subject })).toBe('Leo continues (Add health check).');
    expect(noticeText({ type: 'no_engine', agent: 'Ada', subject, engines: [{ provider: 'codex', state: 'not_installed' }, { provider: 'antigravity', state: 'signed_out' }] }))
      .toBe('Ada cannot run (Add health check). None of its CLIs is installed or signed in: Codex CLI and Antigravity.');
  });

  it('says what an Agent Hub task waits for the person to do', () => {
    const chat = { kind: 'chat' as const, projectId: 'p1', conversationId: 'c1', messageId: 'm1' };
    expect(noticeText({ type: 'needs_you', what: 'stuck', agent: 'Orion', title: 'Startup guard', subject: chat })).toBe('Orion: “Startup guard” is stuck. Choose how it goes on.');
    expect(noticeText({ type: 'needs_you', what: 'start', agent: 'Orion', title: 'Startup guard', subject: chat })).toBe('Orion: “Startup guard” is planned. Approve the start.');
    expect(noticeText({ type: 'needs_you', what: 'merge', agent: 'Orion', title: 'Startup guard', subject: chat })).toBe('Orion: “Startup guard” is done and reviewed. Approve the merge.');
  });

  it('says that the CLIs refused the model, not that none is installed, when they did', () => {
    expect(noticeText({ type: 'no_engine', agent: 'Ada', subject, engines: [{ provider: 'claude-code', state: 'model_unsupported' }, { provider: 'codex', state: 'model_unsupported' }] }))
      .toBe('Ada cannot run (Add health check). The model it is set to is not available on: Claude Code and Codex CLI.');
    expect(noticeText({ type: 'no_engine', agent: 'Ada', subject, engines: [{ provider: 'codex', state: 'model_unsupported' }, { provider: 'antigravity', state: 'signed_out' }] }))
      .toBe('Ada cannot run (Add health check). The model it is set to is not available on: Codex CLI. Not installed or signed in: Antigravity.');
  });
});

describe('the sign-in notice', () => {
  it('names the CLI worth signing in to and the one the agent ran on, and opens the Dashboard where the CLIs sign in', () => {
    const notice: Notice = { type: 'sign_in', agent: 'Leo', provider: 'claude-code', ranOn: 'codex', subject };
    expect(noticeText(notice)).toBe('Claude Code is signed out, so Leo ran on Codex CLI. Worth signing in when you can; nothing waits for you.');
    expect(noticeTarget(notice)).toEqual({ kind: 'hash', hash: '#/dashboard' });
  });
});

describe('showNotice', () => {
  it('keeps up to four notices without replacing recent results and expires each after 15 seconds', () => {
    vi.useFakeTimers();
    showNotice('Leo is waiting');
    vi.advanceTimersByTime(1000);
    showNotice('Leo continues');
    const toasts = document.querySelectorAll('.notice-toast');
    expect(toasts).toHaveLength(2);
    expect(toasts[0]!.getAttribute('role')).toBe('status');
    expect(toasts[0]!.textContent).toBe('Leo is waiting');
    vi.advanceTimersByTime(14000);
    expect(document.querySelectorAll('.notice-toast')).toHaveLength(1);
    expect(document.querySelector('.notice-toast')!.textContent).toBe('Leo continues');
    vi.advanceTimersByTime(1000);
    expect(document.querySelector('.notice-toast')).toBeNull();
    expect(document.querySelector('.notice-toasts')).toBeNull();
    for (let i = 1; i <= 5; i++) showNotice(`Notice ${i}`);
    expect([...document.querySelectorAll('.notice-toast')].map(toast => toast.textContent)).toEqual(['Notice 2', 'Notice 3', 'Notice 4', 'Notice 5']);
  });

  it('stays while the pointer rests on it and goes after the rest of its time once the pointer leaves', () => {
    vi.useFakeTimers();
    showNotice('Orion is stuck');
    const toast = document.querySelector<HTMLElement>('.notice-toast')!;
    vi.advanceTimersByTime(10_000);
    toast.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(60_000);
    expect(document.querySelector('.notice-toast')).not.toBeNull();
    toast.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(4_999);
    expect(document.querySelector('.notice-toast')).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.querySelector('.notice-toast')).toBeNull();
  });

  it('stays while it has the keyboard focus', () => {
    vi.useFakeTimers();
    showNotice('Orion is stuck', { action: { label: 'Open chat', onClick: vi.fn() } });
    const link = document.querySelector<HTMLButtonElement>('.notice-toast__body')!;
    link.focus();
    vi.advanceTimersByTime(60_000);
    expect(document.querySelector('.notice-toast')).not.toBeNull();
    link.blur();
    vi.advanceTimersByTime(15_000);
    expect(document.querySelector('.notice-toast')).toBeNull();
  });

  it("shows the agent's portrait, or its initial, and opens the task or chat from its link", () => {
    const onClick = vi.fn();
    showNotice('Orion: “Startup guard” is stuck.', { agent: { id: 'a1', name: 'Orion', avatarUrl: '/avatars/orion.png' }, action: { label: 'Open chat', onClick } });
    showNotice('Leo continues', { agent: { id: 'a2', name: 'Leo', avatarUrl: null } });
    const [stuck, resumed] = [...document.querySelectorAll<HTMLElement>('.notice-toast')];
    expect(stuck!.querySelector<HTMLImageElement>('.notice-toast__avatar img')!.getAttribute('src')).toBe('/avatars/orion.png');
    expect(resumed!.querySelector('.notice-toast__avatar')!.textContent).toBe('L');
    expect(resumed!.querySelector('.notice-toast__action')).toBeNull();
    const link = stuck!.querySelector<HTMLButtonElement>('.notice-toast__body')!;
    expect(link.tagName).toBe('BUTTON');
    expect(link.querySelector('.notice-toast__action')!.textContent).toBe('Open chat');
    link.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.notice-toast')).toHaveLength(1);
  });

  it('dismisses a notice without opening its action and leaves the other notices visible', () => {
    const onClick = vi.fn();
    showNotice('Ready to review', { action: { label: 'Open', onClick } });
    showNotice('Another result');
    const toast = document.querySelector<HTMLElement>('.notice-toast')!;
    const dismiss = toast.querySelector<HTMLButtonElement>('[aria-label="Dismiss notification"]')!;
    expect(dismiss).not.toBeNull();
    expect(toast.querySelector('button button')).toBeNull();
    dismiss.click();
    expect(onClick).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.notice-toast')).toHaveLength(1);
    expect(document.querySelector('.notice-toast')!.textContent).toBe('Another result');
  });
});

describe('go-live notices', () => {
  const publish = { kind: 'publish' as const, projectId: 'p1', title: 'Shop', runId: 'r9' };

  it('a golive notice is worded', () => {
    expect(noticeText({ type: 'golive', what: 'published', title: 'Shop', url: 'https://shop.vercel.app', subject: publish })).toBe(m.shell_notice_golive_published({ project: 'Shop', url: 'https://shop.vercel.app' }));
    expect(noticeText({ type: 'golive', what: 'published', title: 'Shop', url: null, subject: publish })).toBe(m.shell_notice_golive_published_no_url({ project: 'Shop' }));
    expect(noticeText({ type: 'golive', what: 'waiting', title: 'Shop', url: null, subject: { ...publish, runId: null } })).toBe(m.shell_notice_golive_waiting({ project: 'Shop' }));
    expect(noticeText({ type: 'golive', what: 'failed', title: 'Shop', url: null, subject: publish })).toBe(m.shell_notice_golive_failed({ project: 'Shop' }));
  });

  it('a click opens its run', () => {
    const onClick = vi.fn();
    showNotice('Shop is live', { action: { label: 'Open', onClick } });
    const toast = document.querySelector<HTMLElement>('.notice-toast')!;
    expect(toast.tagName).toBe('DIV');
    toast.querySelector<HTMLButtonElement>('.notice-toast__body')!.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.notice-toast')).toBeNull();
    expect(noticeTarget({ type: 'golive', what: 'published', title: 'Shop', url: null, subject: publish })).toEqual({ kind: 'hash', hash: '#/publish/runs/r9' });
    expect(noticeTarget({ type: 'golive', what: 'waiting', title: 'Shop', url: null, subject: { ...publish, runId: null } })).toEqual({ kind: 'hash', hash: '#/publish' });
    expect(noticeTarget({ type: 'resumed', agent: 'Leo', subject: { kind: 'chat', projectId: 'p1', conversationId: 'c1', messageId: 'm1' } })).toEqual({ kind: 'chat', conversationId: 'c1', messageId: 'm1' });
    expect(noticeTarget({ type: 'resumed', agent: 'Leo', subject })).toEqual({ kind: 'task', projectId: 'p1', workItemId: 'w1' });
  });

  it('names where its link leads', () => {
    expect(noticeActionLabel({ kind: 'task', projectId: 'p1', workItemId: 'w1' })).toBe('Open task');
    expect(noticeActionLabel({ kind: 'chat', conversationId: 'c1', messageId: 'm1' })).toBe('Open chat');
    expect(noticeActionLabel({ kind: 'hash', hash: '#/publish' })).toBe('Open');
  });
});

describe('moodboard notices', () => {
  const subject = { kind: 'moodboard' as const, projectId: 'p1', jobId: 'job-1', title: 'Shop' };
  const notice = { type: 'moodboard' as const, what: 'completed' as const, kind: 'search' as const, count: 2, requestedCount: 6, title: 'Shop', subject };
  it('reports verified partial results honestly and opens the Roadmap', () => {
    expect(noticeText(notice)).toBe('Shop: 2 of 6 requested design images added. Only images we could verify were kept.');
    expect(noticeTarget(notice)).toEqual({ kind: 'hash', hash: '#/roadmap' });
    expect(noticeText({ ...notice, count: 6 })).toBe('Shop: 6 verified design images added.');
  });
  it('distinguishes a proposal ready for review, failed work and stale input', () => {
    expect(noticeText({ ...notice, kind: 'distill' })).toBe('Shop: your style summary is ready to review.');
    expect(noticeText({ ...notice, what: 'failed' })).toBe('Shop: the design search could not finish.');
    expect(noticeText({ ...notice, kind: 'distill', what: 'failed' })).toBe('Shop: the style summary could not finish.');
    expect(noticeText({ ...notice, what: 'stale' })).toBe('Shop: the design inputs changed. Review the selection before trying again.');
  });
});


describe('security and error-task notices', () => {
  it('shows project and finding identifiers and opens the relevant project page', () => {
    const security: Notice = { type: 'security', advisoryId: 'CVE-test', packageName: 'example', subject: { kind: 'security', projectId: 'p1', findingId: 'f1', title: 'Portal' } };
    const error: Notice = { type: 'error_task', ticket: 'ERR-1', subject: { kind: 'error_task', projectId: 'p1', workItemId: 'w1', title: 'Portal' } };
    expect(noticeText(security)).toContain('example (CVE-test)');
    expect(noticeText(error)).toContain('ERR-1');
    expect(noticeTarget(security)).toEqual({ kind: 'hash', hash: '#/project-security' });
    expect(noticeTarget(error)).toEqual({ kind: 'hash', hash: '#/errors' });
  });
});

describe('agent program notices', () => {
  const cli = { kind: 'cli' as const, projectId: null, provider: 'codex' as const, title: 'Codex CLI' };
  it('says what became of the program and opens the System screen', () => {
    const rolled: Notice = { type: 'cli', what: 'rolled_back', version: '0.141.0', missing: ['--foo'], subject: cli };
    expect(noticeText(rolled)).toBe(m.srv_core_notice_cli_rolled_back_body({ cli: 'Codex CLI', version: '0.141.0' }));
    expect(noticeText({ ...rolled, what: 'broken_elsewhere' })).toBe(m.srv_core_notice_cli_broken_body({ cli: 'Codex CLI', version: '0.141.0' }));
    expect(noticeText({ ...rolled, what: 'went_forward' })).toBe(m.srv_core_notice_cli_went_forward_body({ cli: 'Codex CLI', version: '0.141.0' }));
    expect(noticeTarget(rolled)).toEqual({ kind: 'hash', hash: '#/system' });
  });

  it('tells a replaced model and a sign-in that ends soon in words', () => {
    const subject = { kind: 'cli' as const, projectId: null, provider: 'codex' as const, title: 'Codex CLI' };
    expect(noticeText({ type: 'model_successor', from: 'Astra', to: 'Vega', subject })).toBe(m.srv_core_notice_model_successor_body({ cli: 'Codex CLI', from: 'Astra', to: 'Vega' }));
    expect(noticeText({ type: 'sign_in_ending', provider: 'codex', endsAt: '2026-12-21T10:00:00Z', subject })).toContain('Codex CLI');
  });
});
