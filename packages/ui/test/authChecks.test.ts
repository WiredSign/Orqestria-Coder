import { afterEach, describe, expect, it, vi } from 'vitest';
import { authCheckControl, CliSignIns, failedCheckControl, signInControl } from '../app/cliSignIn';
import { providerStates, renderDashboard } from '../app/dashboard';
import { mcpTileSummary } from '../app/integrations';
import { renderSignInCard, replyFailureText } from '../app/hubSignIn';
import { QuotaStrip } from '../app/quotaStrip';
import { blockText } from '../app/runText';
import type { DashboardData, McpSnapshot, OrqestriaClient, ProviderStatus, SetupProviderState } from '../src/client/api';

const failed = { provider: 'codex', cli: 'check_failed', held: null, degraded: null, softLimited: false, running: 0, waiting: 0, limit: 2 } as ProviderStatus;
const data = { projects: [], approvals: [], recent: [], quota: [], providers: [failed], agents: [{ id: 'a1', name: 'Ada', avatarUrl: null, provider: 'codex', role: 'developer', active: true, preferredModel: 'astra', working: null }] } satisfies DashboardData;
const button = (root: ParentNode, text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text);

afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); });

describe('failed CLI authentication checks', () => {
  it('shows a check failure in the topbar without claiming signed out or opening login by itself', () => {
    const setupSignIn = vi.fn();
    const strip = new QuotaStrip({ signIns: new CliSignIns({ setupSignIn } as unknown as OrqestriaClient), onRefresh: vi.fn() });
    document.body.append(strip.el);
    strip.update(data);
    strip.el.querySelector<HTMLButtonElement>('.quota-chip')!.click();
    expect(strip.el.querySelector('.quota-panel__level')?.textContent).toBe('Sign-in check failed');
    expect(strip.el.textContent).toContain('Could not determine whether you are signed in. Try the check again.');
    expect(button(strip.el, 'Sign In…')).toBeDefined();
    expect(setupSignIn).not.toHaveBeenCalled();
    strip.close(false);
  });

  it('shows a check failure on Dashboard and System instead of available or signed out', async () => {
    const client = { dashboard: async () => data, dashboardCode: async () => [] } as unknown as OrqestriaClient;
    const root = document.createElement('div');
    await renderDashboard(root, client, () => undefined);
    expect(root.querySelector('[data-provider="codex"] .dash-cli__state')?.textContent).toBe('Sign-in check failed');
    expect(button(root, 'Sign In…')).toBeDefined();
    const system = providerStates([failed], { signIns: new CliSignIns({} as OrqestriaClient), onSignedIn: () => undefined });
    expect(system.textContent).toContain('Sign-in check failed');
    expect(button(system, 'Sign In…')).toBeDefined();
    expect(button(system, 'Check Again')).toBeDefined();
  });

  it('preserves the failure reason in MCP and blocked-engine summaries', () => {
    const snapshot = { provider: 'codex', cli: 'check_failed', checkedAt: null, servers: [], error: null } as McpSnapshot;
    expect(mcpTileSummary(snapshot, [], []).pill.text).toBe('Sign-in check failed');
    expect(blockText('', { code: 'no_engine', agent: 'Ada', engines: [{ provider: 'codex', state: 'check_failed' }] })).toContain('sign-in check failed');
  });

  it('describes a failed reply auth check without claiming the CLI is missing or signed out', () => {
    expect(replyFailureText({ kind: 'check_failed' }, 'Codex CLI')).toBe('Could not check sign-in for Codex CLI. Try the check again.');
  });

  it('says which way a reply could not be read', () => {
    expect(replyFailureText({ kind: 'invalid_output' }, 'Claude Code')).toBe('Claude Code returned no answer.');
    expect(replyFailureText({ kind: 'invalid_output', reason: 'empty' }, 'Claude Code')).toBe('Claude Code returned an empty answer.');
    expect(replyFailureText({ kind: 'invalid_output', reason: 'too_long', length: 600012, limit: 500000 }, 'Claude Code'))
      .toBe('Claude Code returned an answer too long to read (600,012 characters, at most 500,000).');
    expect(replyFailureText({ kind: 'invalid_output', reason: 'not_json', length: 78, detail: 'API Error: output token maximum' }, 'Codex CLI'))
      .toBe('Codex CLI returned an answer that was not in the expected format. The CLI said: API Error: output token maximum');
  });

  it('names the cause of a reply that failed before its CLI could run, with a way forward', () => {
    expect(replyFailureText({ kind: 'unknown', exitCode: null, cause: 'run_setup' }, 'Claude Code')).toBe('Claude Code did not start: Orqestria could not prepare the run. Try again; if it happens again, restart Orqestria.');
    expect(replyFailureText({ kind: 'unknown', exitCode: null, cause: 'workdir_missing' }, 'Claude Code')).toBe("Claude Code did not start: the project's folder is missing. Check that the folder still exists.");
    expect(replyFailureText({ kind: 'unknown', exitCode: null }, 'Claude Code')).toBe('Claude Code failed.');
    // What the CLI said itself goes beside the failure, as it said it.
    expect(replyFailureText({ kind: 'unknown', exitCode: 1, detail: 'thread/start failed: workspace is not trusted' }, 'Codex CLI'))
      .toBe('Codex CLI failed (exit code 1). The CLI said: thread/start failed: workspace is not trusted');
  });

  it('refreshes the outer provider state once when polling first detects a check error', async () => {
    vi.useFakeTimers();
    const signIns = new CliSignIns({ setupSignIn: async () => ({ opened: true, command: 'codex login', host: 'chatgpt.com' }), setupProbe: async () => ({ id: 'codex', signedIn: false, authState: 'error' }) } as unknown as OrqestriaClient);
    const onCheckFailed = vi.fn();
    document.body.append(signInControl(signIns, 'codex', { onCheckFailed }));
    await signIns.start('codex');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(onCheckFailed).toHaveBeenCalledTimes(1);
    signIns.cancel('codex');
  });

  it('keeps focus on shared login controls when polling has no new state', async () => {
    vi.useFakeTimers();
    const signIns = new CliSignIns({ setupSignIn: async () => ({ opened: true, command: 'codex login', host: 'chatgpt.com' }), setupProbe: async () => ({ id: 'codex', signedIn: false, authState: 'logged_out' }) } as unknown as OrqestriaClient);
    const control = signInControl(signIns, 'codex');
    document.body.append(control);
    await signIns.start('codex');
    const copy = button(control, 'Copy Command')!;
    copy.focus();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(document.activeElement).toBe(copy);
    signIns.cancel('codex');
  });

  it('offers a real sign-in probe from the failed topbar state', async () => {
    const setupProbe = vi.fn(async () => ({ id: 'codex', signedIn: true, authState: 'logged_in' }) as SetupProviderState);
    const setupSignIn = vi.fn();
    const onSignedIn = vi.fn();
    const strip = new QuotaStrip({ signIns: new CliSignIns({ setupProbe, setupSignIn } as unknown as OrqestriaClient), onSignedIn });
    document.body.append(strip.el);
    strip.update(data);
    strip.el.querySelector<HTMLButtonElement>('.quota-chip')!.click();
    expect(button(strip.el, 'Check Again')).toBeDefined();
    button(strip.el, 'Check Again')!.click();
    await vi.waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
    expect(setupProbe).toHaveBeenCalledWith('codex');
    expect(setupSignIn).not.toHaveBeenCalled();
    strip.close(false);
  });

  it('keeps a failed manual check visible until a retry succeeds', async () => {
    let succeeds = false;
    const setupProbe = vi.fn(async () => {
      if (!succeeds) throw new Error('failed');
      return { id: 'codex', signedIn: true, authState: 'logged_in' } as SetupProviderState;
    });
    const onChecked = vi.fn();
    const control = authCheckControl(new CliSignIns({ setupProbe } as unknown as OrqestriaClient), 'codex', onChecked);
    button(control, 'Check Again')!.click();
    await vi.waitFor(() => expect(control.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(false));
    expect(onChecked).not.toHaveBeenCalled();
    succeeds = true;
    button(control, 'Check Again')!.click();
    await vi.waitFor(() => expect(onChecked).toHaveBeenCalledTimes(1));
  });

  it('signs in from a failed check, with one Check Again while the sign-in waits', async () => {
    vi.useFakeTimers();
    const setupSignIn = vi.fn(async () => ({ opened: true, command: 'codex login', host: 'chatgpt.com' }));
    const setupProbe = vi.fn(async () => ({ id: 'codex', signedIn: false, authState: 'error' }) as SetupProviderState);
    const signIns = new CliSignIns({ setupSignIn, setupProbe } as unknown as OrqestriaClient);
    const control = failedCheckControl(signIns, 'codex', () => undefined);
    document.body.append(control);
    button(control, 'Sign In…')!.click();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(setupSignIn).toHaveBeenCalledWith('codex');
    expect([...control.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Check Again')).toHaveLength(1);
    signIns.cancel('codex');
    expect(button(control, 'Check Again')).toBeDefined();
    expect(button(control, 'Sign In…')).toBeDefined();
  });

  it.each(['reported', 'request'] as const)('makes a %s polling failure visible and retries only the check', async (kind) => {
    vi.useFakeTimers();
    let recovered = false;
    const setupSignIn = vi.fn(async () => ({ opened: true, command: 'codex login', host: 'chatgpt.com' }));
    const setupProbe = vi.fn(async () => {
      if (kind === 'request' && !recovered) throw new Error('probe unavailable');
      return { id: 'codex', signedIn: recovered, authState: recovered ? 'logged_in' : 'error' } as SetupProviderState;
    });
    const signIns = new CliSignIns({ setupSignIn, setupProbe } as unknown as OrqestriaClient);
    const onSignedIn = vi.fn();
    const control = signInControl(signIns, 'codex', { onSignedIn });
    const card = renderSignInCard(signIns, 'codex', 'Codex CLI', Date.now() - 1, null);
    document.body.append(control, card);
    await signIns.start('codex');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(control.querySelector('[role="alert"]')?.textContent).toContain('Could not determine whether you are signed in. Try the check again.');
    expect(button(control, 'Check Again')).toBeDefined();
    expect(card.getAttribute('aria-label')).toBe('Sign-in check failed');
    recovered = true;
    button(control, 'Check Again')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(control.textContent).toContain('Signed in');
    expect(card.getAttribute('aria-label')).toBe('Codex CLI is signed in. Ask again to get the reply.');
    expect(setupSignIn).toHaveBeenCalledTimes(1);
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    signIns.cancel('codex');
  });
});
