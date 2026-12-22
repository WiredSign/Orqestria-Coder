/**
 * The Publish wizard (design §9.3): one question per screen, focus on the title, Back with the answer
 * kept, the sign-in that opens Vercel only on a click and is followed every 2 s, values that are
 * never shown again, the plan approved by the hash on screen, and the server's refusals.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderPhaseBar } from '../app/publish/phaseBar';
import { renderPlanSummary } from '../app/publish/planSummary';
import { compatText, noticeText, recommendationText } from '../app/publish/texts';
import type { DraftView, LoginSession, Question } from '../app/publish/types';
import { PublishWizard } from '../app/publish/wizard';
import { ApiError } from '../src/client/api';
import { aDraft, aPlan, aQuestion, aTarget, HASH, LOCALES, setLocale, settle, stubClient } from './publishFixtures';

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const HOSTING_HAS = aQuestion({ id: 'hosting.has', kind: 'choice', options: [{ value: 'yes' }, { value: 'no' }] });
const RECOMMEND = aQuestion({
  id: 'hosting.recommend', kind: 'choice',
  options: [{ value: 'vercel', recommended: { code: 'static_site' } }, { value: 'do_app', disabled: { code: 'not_yet_available' } }, { value: 'sftp', disabled: { code: 'not_yet_available' } }],
});
const LOGIN = aQuestion({ id: 'connect.login', kind: 'login', phase: 'connect', params: { tool: 'vercel', state: 'none' } });
const VALUES = aQuestion({
  id: 'review.values', kind: 'values', phase: 'review',
  fields: [
    { name: 'STRIPE_KEY', class: 'person', required: true, set: false, sameAsTestAvailable: false },
    { name: 'SENTRY_DSN', class: 'person', required: false, set: false, sameAsTestAvailable: false },
    { name: 'SESSION_SECRET', class: 'generated', required: true, set: true, sameAsTestAvailable: false },
  ],
});
const PLAN_Q = aQuestion({ id: 'review.plan', kind: 'review', phase: 'review', params: { planId: 'plan-1', planHash: HASH } });

const session = (over: Partial<LoginSession> = {}): LoginSession => ({
  id: 'login-1', tool: 'vercel', state: 'waiting', link: 'https://vercel.com/oauth/device?user_code=ABCD-EFGH', code: 'ABCD-EFGH',
  account: null, error: null, expiresAt: '2026-10-21T10:40:00.000Z', ...over,
});

function mount(first: DraftView, over: Record<string, unknown> = {}, env: 'live' | 'test' = 'live') {
  const client = stubClient({
    publishDraft: vi.fn(async () => first),
    answerPublishQuestion: vi.fn(async (): Promise<DraftView> => aDraft(aQuestion({ id: 'hosting.recommend', kind: 'choice', options: [{ value: 'vercel' }] }))),
    publishBack: vi.fn(async (): Promise<DraftView> => first),
    ...over,
  });
  const go = vi.fn();
  const wizard = new PublishWizard({ client, go });
  document.body.append(wizard.el);
  const el = wizard.el;
  const title = () => el.querySelector<HTMLElement>('#publish-q-title');
  const next = () => el.querySelector<HTMLButtonElement>('#publish-next');
  const button = (label: string) => [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
  const radio = (value: string) => el.querySelector<HTMLInputElement>(`input[type=radio][value="${value}"]`)!;
  return { client, go, wizard, el, title, next, button, radio, show: () => wizard.show('p1', env) };
}

describe('the Publish wizard', () => {
  it('shows exactly one question with a title, a sentence and one primary button', async () => {
    const w = mount(aDraft(HOSTING_HAS));
    await w.show();

    expect(w.el.querySelectorAll('#publish-q-title')).toHaveLength(1);
    expect(w.title()!.textContent).toBe(m.publish_q_hosting_has_title());
    expect(w.title()!.textContent).toBe('Do you already have hosting?');
    expect(w.el.querySelectorAll('.pub-q-sub')).toHaveLength(1);
    expect(w.el.querySelector('.pub-q-sub')!.textContent).toBe(m.publish_q_hosting_has_body());
    expect(w.el.querySelectorAll('[data-primary]')).toHaveLength(1);
    expect(w.next()!.textContent).toBe('Continue');
    // Back on the left, the primary on the right, Save and Continue Later in between.
    const order = [...w.el.querySelectorAll('.pub-wizard__foot button')].map((b) => b.id);
    expect(order).toEqual(['publish-back', 'publish-later', 'publish-next']);
    expect(w.el.querySelectorAll('input[type=radio]')).toHaveLength(2);
  });

  it('Orqestria asks in a bubble beside its logo, and the options follow under it as replies', async () => {
    const w = mount(aDraft(HOSTING_HAS));
    await w.show();

    const ask = w.el.querySelector('.pub-ask')!;
    expect(ask.querySelector<HTMLImageElement>('img.pub-ask__logo')?.getAttribute('src')).toBe('/brand/orqestria-splash.png');
    expect(ask.querySelector('.pub-ask__bubble #publish-q-title')).toBe(w.title());
    expect(ask.querySelector('.pub-ask__bubble .pub-q-sub')?.textContent).toBe("If not, I'll recommend one that fits your project.");
    expect(w.el.querySelector('.pub-reply .pub-options')).not.toBeNull();
    expect(ask.contains(w.el.querySelector('.pub-options'))).toBe(false);
  });

  it('a phase that is not current shows its name on hover, and only the current one shows it in the row', async () => {
    const w = mount(aDraft(HOSTING_HAS));
    await w.show();

    const items = [...w.el.querySelectorAll<HTMLElement>('.pub-phases li')];
    expect(items.map((li) => li.title)).toEqual(['Project', 'Hosting', 'Connect', 'Domain', 'Review', 'Publish']);
    expect(w.el.querySelectorAll('.pub-phases [aria-current="step"]')).toHaveLength(1);
  });

  it('each option has its icon and one grey line on what it means', async () => {
    const w = mount(aDraft(HOSTING_HAS));
    await w.show();

    const rows = [...w.el.querySelectorAll<HTMLElement>('.pub-option')];
    expect(rows.map((row) => row.querySelector('.pub-option__icon .bx')?.className)).toEqual(['bx bx-plug', 'bx bx-bulb']);
    expect(rows.map((row) => row.querySelector('.pub-option__note')?.textContent)).toEqual([
      'For example a Vercel or DigitalOcean account, a server of your own, or FTP hosting.',
      m.publish_q_hosting_has_no_about(),
    ]);
    expect(document.getElementById(w.radio('yes').getAttribute('aria-describedby')!)?.textContent).toBe(m.publish_q_hosting_has_yes_about());
  });

  it('the hosts that cannot be chosen follow the others under their own heading, each with why and a lock', async () => {
    const w = mount(aDraft(aQuestion({
      id: 'hosting.recommend', kind: 'choice',
      options: [{ value: 'ssh_docker', disabled: { code: 'not_yet_available' } }, { value: 'vercel', recommended: { code: 'static_site' } }, { value: 'do_app' }],
    })));
    await w.show();

    const lists = [...w.el.querySelectorAll('.pub-options .pub-options__list')];
    expect(lists.map((list) => [...list.querySelectorAll('input')].map((input) => input.value))).toEqual([['vercel', 'do_app'], ['ssh_docker']]);
    expect(lists[1]!.classList.contains('pub-options__list--off')).toBe(true);
    expect(w.el.querySelector('.pub-options__off-title')?.textContent).toBe('Not available right now');
    expect(lists[1]!.querySelector('.pub-option__lock')).not.toBeNull();
    expect(lists[0]!.querySelector('.pub-option__lock')).toBeNull();
    // A reply that can be chosen carries the check it shows once chosen; one that cannot, a lock instead.
    expect(lists[0]!.querySelectorAll('.pub-option__check')).toHaveLength(2);
    expect(lists[1]!.querySelector('.pub-option__check')).toBeNull();
    // A host neither recommended nor ruled out says what it is for.
    expect(document.getElementById(w.radio('do_app').getAttribute('aria-describedby')!)?.textContent).toBe(m.publish_provider_about_do_app());
    // The ids follow the server's order, so a stored answer keeps its row.
    expect(w.radio('ssh_docker').id).toBe('publish-option-0');
  });

  it('focus moves to the title on every new question', async () => {
    const w = mount(aDraft(HOSTING_HAS));
    await w.show();
    expect(document.activeElement).toBe(w.title());
    expect(w.title()!.getAttribute('tabindex')).toBe('-1');

    w.radio('no').click();
    w.next()!.click();
    await settle();

    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'hosting.has', 'no', 1);
    expect(w.title()!.textContent).toBe(m.publish_q_recommend_title());
    expect(document.activeElement).toBe(w.title());
  });

  it('Return takes the primary', async () => {
    const w = mount(aDraft(HOSTING_HAS, { answer: 'yes' }));
    await w.show();

    w.radio('yes').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();

    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'hosting.has', 'yes', 1);
  });

  it('Back shows the previous question with its answer selected', async () => {
    const w = mount(aDraft(RECOMMEND, { version: 3 }), { publishBack: vi.fn(async () => aDraft(HOSTING_HAS, { answer: 'no', version: 4 })) });
    await w.show();

    w.button('Back')!.click();
    await settle();

    expect(w.client.publishBack).toHaveBeenCalledWith('p1', 'live', 'app', 3);
    expect(w.title()!.textContent).toBe(m.publish_q_hosting_has_title());
    expect(w.radio('no').checked).toBe(true);
    expect(w.radio('yes').checked).toBe(false);
    expect(document.activeElement).toBe(w.title());
  });

  it('hides Back where the server says there is none', async () => {
    const w = mount(aDraft(aQuestion({ id: 'project.analyzing', kind: 'working', phase: 'project' }), { canGoBack: false }));
    await w.show();

    expect(w.el.querySelector<HTMLButtonElement>('#publish-back')!.hidden).toBe(true);
    // The analysis screen: a status line, no buttons but Back.
    expect(w.el.querySelector('.pub-pane [role="status"]')?.textContent).toContain(m.publish_q_analyzing_status());
    expect(w.next()).toBeNull();
    expect(w.el.querySelector('#publish-later')).toBeNull();
  });

  it('a disabled option shows its reason and cannot be chosen', async () => {
    const w = mount(aDraft(RECOMMEND));
    await w.show();

    const appPlatform = w.radio('do_app');
    expect(appPlatform.disabled).toBe(true);
    const note = document.getElementById(appPlatform.getAttribute('aria-describedby')!);
    expect(note?.textContent).toBe(compatText('not_yet_available'));
    // The recommended one says why, and is the one chosen.
    expect(w.radio('vercel').checked).toBe(true);
    expect(w.el.textContent).toContain(recommendationText('static_site'));
    expect(w.el.textContent).toContain(m.publish_option_recommended());

    appPlatform.click();
    w.next()!.click();
    await settle();

    expect(appPlatform.checked).toBe(false);
    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'hosting.recommend', 'vercel', 1);
  });

  it('the login screen shows the code and opens the link only on click', async () => {
    vi.useFakeTimers();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const w = mount(aDraft(LOGIN), {
      startPublishLogin: vi.fn(async () => session()),
      publishLogin: vi.fn(async () => session()),
    });
    await w.show();
    await vi.advanceTimersByTimeAsync(0);

    expect(w.client.startPublishLogin).toHaveBeenCalledWith('vercel');
    expect(w.el.querySelector('.pub-q-sub')?.textContent).toBe(m.publish_q_login_body());
    expect(w.el.querySelector<HTMLInputElement>('.pub-copy__value')!.value).toBe('ABCD-EFGH');
    expect(w.el.querySelector<HTMLInputElement>('.pub-copy__value')!.readOnly).toBe(true);
    expect(w.el.textContent).toContain('Confirm the code in your browser.');
    expect(w.el.textContent).toContain('Checking the connection…');
    expect(open).not.toHaveBeenCalled();

    // Followed every 2 s; the question is not asked again while it waits.
    const titleBefore = w.title();
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.client.publishLogin).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.client.publishLogin).toHaveBeenCalledTimes(2);
    expect(w.title()).toBe(titleBefore);
    expect(open).not.toHaveBeenCalled();

    w.button('Open Vercel')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![0]).toBe('https://vercel.com/oauth/device?user_code=ABCD-EFGH');
  });

  it('Get a New Code replaces the code on screen with a new one, and the old sign-in is no longer followed (Ruling 110)', async () => {
    vi.useFakeTimers();
    const fresh = session({ id: 'login-2', code: 'WXYZ-2345', link: 'https://vercel.com/oauth/device?user_code=WXYZ-2345' });
    const publishLogin = vi.fn(async (id: string) => (id === 'login-1' ? session() : fresh));
    const restartPublishLogin = vi.fn(async () => session({ id: 'login-2', state: 'starting', link: null, code: null }));
    const w = mount(aDraft(LOGIN, { loginId: 'login-1' }), { publishLogin, restartPublishLogin });
    await w.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.el.querySelector<HTMLInputElement>('.pub-copy__value')!.value).toBe('ABCD-EFGH');

    // A secondary button beside Open Vercel; never the primary.
    const again = w.button(m.publish_q_login_new_code())!;
    expect(again.id).toBe('publish-secondary');
    again.click();
    again.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(restartPublishLogin).toHaveBeenCalledTimes(1);
    expect(restartPublishLogin).toHaveBeenCalledWith('login-1');
    publishLogin.mockClear();

    await vi.advanceTimersByTimeAsync(2000);
    expect(w.el.querySelector<HTMLInputElement>('.pub-copy__value')!.value).toBe('WXYZ-2345');
    expect(w.el.textContent).not.toContain('ABCD-EFGH');
    expect(w.el.textContent).not.toContain(m.publish_q_login_expired());
    await vi.advanceTimersByTimeAsync(6000);
    expect(publishLogin.mock.calls.every(([id]) => id === 'login-2')).toBe(true);
  });

  it('the Vercel project name field comes filled with the suggested name, which the person can change (Ruling 111)', async () => {
    const PROJECT = aQuestion({ id: 'connect.project', kind: 'text', phase: 'connect', params: { suggested: 'orqestria-m1-check' } });
    const w = mount(aDraft(PROJECT));
    await w.show();

    const input = w.el.querySelector<HTMLInputElement>('#publish-text')!;
    expect(input.value).toBe('orqestria-m1-check');
    expect(w.next()!.disabled).toBe(false);
    w.next()!.click();
    await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenLastCalledWith('p1', 'live', 'app', 'connect.project', 'orqestria-m1-check', 1);

    // An answer given before (Back) is shown instead of the suggestion.
    const back = mount(aDraft(PROJECT, { answer: 'my-shop' }));
    await back.show();
    expect(back.el.querySelector<HTMLInputElement>('#publish-text')!.value).toBe('my-shop');
  });

  it('a sign-in that is done shows the next question', async () => {
    vi.useFakeTimers();
    const after = aDraft(aQuestion({ id: 'connect.project', kind: 'text', phase: 'connect' }));
    const w = mount(aDraft(LOGIN, { loginId: 'login-1' }), { publishLogin: vi.fn(async () => session({ state: 'done', account: { id: 'u', name: 'Ada' } })) });
    await w.show();
    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(after);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(w.client.publishLogin).toHaveBeenCalledWith('login-1');
    expect(w.title()!.textContent).toBe(m.publish_q_project_title());
    expect(w.el.querySelector('label[for="publish-text"]')?.textContent).toBe(m.publish_q_project_label());
  });

  it('opens only Vercel\'s own sign-in page (Ruling 91g)', async () => {
    vi.useFakeTimers();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    for (const link of ['javascript:alert(1)', 'https://vercel.com.evil.example/oauth', 'http://vercel.com/oauth/device']) {
      const w = mount(aDraft(LOGIN, { loginId: 'login-1' }), { publishLogin: vi.fn(async () => session({ link })) });
      await w.show();
      await vi.advanceTimersByTimeAsync(0);
      // The code is still there to type in by hand.
      expect(w.el.querySelector<HTMLInputElement>('.pub-copy__value')!.value, link).toBe('ABCD-EFGH');
      expect(w.button('Open Vercel'), link).toBeUndefined();
      w.next()?.click();
      w.wizard.hide();
      w.el.remove();
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('a late sign-in answer neither redraws nor follows another screen: typed values stay (Ruling 91a)', async () => {
    vi.useFakeTimers();
    let answer!: (value: LoginSession) => void;
    const publishLogin = vi.fn(() => new Promise<LoginSession>((resolve) => { answer = resolve; }));
    const w = mount(aDraft(LOGIN, { loginId: 'login-1' }), { publishLogin });
    await w.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(publishLogin).toHaveBeenCalledTimes(1);

    // Another window finished the sign-in: the draft moves on to the values while the ask is still out.
    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(aDraft(VALUES));
    w.wizard.onEvent({ projectId: 'p1', type: 'publish.target_changed', payload: { targetId: 'target-live' }, createdAt: '' });
    await vi.advanceTimersByTimeAsync(300);
    expect(w.title()!.textContent).toBe(m.publish_q_values_title());
    const input = w.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')!;
    input.value = 'typed-by-the-person';

    answer(session({ state: 'expired' }));
    await vi.advanceTimersByTimeAsync(10_000);

    expect(w.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')).toBe(input);
    expect(input.value).toBe('typed-by-the-person');
    expect(w.title()!.textContent).toBe(m.publish_q_values_title());
    expect(w.el.textContent).not.toContain(m.publish_q_login_expired());
    expect(publishLogin).toHaveBeenCalledTimes(1);
  });

  it('a late install answer neither redraws nor follows another screen (Ruling 91a)', async () => {
    vi.useFakeTimers();
    const TOOL = aQuestion({ id: 'connect.tool', kind: 'tool_install', phase: 'connect', params: { tool: 'vercel', state: 'missing' } });
    let answer!: (value: unknown) => void;
    const publishInstallJob = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    const w = mount(aDraft(TOOL), {
      installPublishTool: vi.fn(async () => ({ id: 'job-1', tool: 'vercel', state: 'running', log: [], error: null })),
      publishInstallJob,
    });
    await w.show();
    w.next()!.click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(publishInstallJob).toHaveBeenCalledTimes(1);

    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(aDraft(VALUES));
    w.wizard.onEvent({ projectId: 'p1', type: 'publish.target_changed', payload: { targetId: 'target-live' }, createdAt: '' });
    await vi.advanceTimersByTimeAsync(300);
    const input = w.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')!;
    input.value = 'typed-by-the-person';

    answer({ id: 'job-1', tool: 'vercel', state: 'running', log: ['still going'], error: null });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(input.value).toBe('typed-by-the-person');
    expect(w.el.querySelector('#publish-value-STRIPE_KEY')).toBe(input);
    expect(publishInstallJob).toHaveBeenCalledTimes(1);
  });

  it('Install, Start Again and the values\' Continue ignore a second click while they run (Ruling 91b)', async () => {
    const pending = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => { resolve = done; });
      return { promise, resolve };
    };
    const install = pending<unknown>();
    const tool = mount(aDraft(aQuestion({ id: 'connect.tool', kind: 'tool_install', phase: 'connect', params: { tool: 'vercel', state: 'missing' } })), { installPublishTool: vi.fn(() => install.promise) });
    await tool.show();
    const installButton = tool.next()!;
    installButton.click();
    installButton.click();
    expect(tool.client.installPublishTool).toHaveBeenCalledTimes(1);
    tool.wizard.hide();
    tool.el.remove();

    const start = pending<LoginSession>();
    const login = mount(aDraft(LOGIN, { loginId: 'login-1' }), { publishLogin: vi.fn(async () => session({ state: 'expired' })), startPublishLogin: vi.fn(() => start.promise) });
    await login.show();
    await settle();
    const again = login.next()!;
    expect(again.textContent).toBe('Start Again');
    again.click();
    again.click();
    expect(login.client.startPublishLogin).toHaveBeenCalledTimes(1);
    login.wizard.hide();
    login.el.remove();

    const saving = pending<{ set: string[] }>();
    const values = mount(aDraft(VALUES), { setPublishSecret: vi.fn(() => saving.promise) });
    await values.show();
    values.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')!.value = 'sk_live_x';
    const next = values.next()!;
    next.click();
    next.click();
    await settle();
    expect(values.client.setPublishSecret).toHaveBeenCalledTimes(1);
  });

  it('an expired login shows Start Again and keeps earlier answers', async () => {
    vi.useFakeTimers();
    const w = mount(aDraft(LOGIN, { loginId: 'login-1' }), {
      publishLogin: vi.fn(async () => session({ state: 'expired' })),
      startPublishLogin: vi.fn(async () => session({ id: 'login-2' })),
    });
    await w.show();
    await vi.advanceTimersByTimeAsync(0);

    expect(w.el.textContent).toContain(m.publish_q_login_expired());
    expect(w.next()!.textContent).toBe('Start Again');
    // The phases before stay done: nothing was taken back.
    expect([...w.el.querySelectorAll<HTMLElement>('.pub-phases li')].map((li) => li.dataset.state)).toEqual(['done', 'done', 'current', 'todo', 'todo', 'todo']);

    w.next()!.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(w.client.startPublishLogin).toHaveBeenCalledTimes(1);
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.client.publishBack).not.toHaveBeenCalled();
    expect(w.el.querySelector<HTMLInputElement>('.pub-copy__value')!.value).toBe('ABCD-EFGH');
  });

  it('a folder that is signed in already offers Use This Account and Use Another Account…', async () => {
    const q = aQuestion({ id: 'connect.login', kind: 'login', phase: 'connect', params: { tool: 'vercel', state: 'done', account: 'Ada' }, options: [{ value: 'use_this' }, { value: 'use_another' }] });
    const refusal = new ApiError(409, 'conflict', 'Wait for the running publish to finish, then sign in again.', { reason: 'run_active' });
    const w = mount(aDraft(q), { answerPublishQuestion: vi.fn(async () => { throw refusal; }) });
    await w.show();

    expect(w.el.textContent).toContain('Connected as Ada');
    // Nothing to confirm in the browser: the sentence says what the choice is, not "confirm the code shown here" (Ruling 113).
    expect(w.el.querySelector('.pub-q-sub')?.textContent).toBe(m.publish_q_login_connected_body());
    expect(w.el.textContent).not.toContain(m.publish_q_login_body());
    expect(w.next()!.textContent).toBe('Use This Account');
    w.button('Use Another Account…')!.click();
    await settle();

    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'connect.login', 'use_another', 1);
    // A run that publishes through the CLI refuses it: the server's words are shown.
    expect(w.el.querySelector('[role="alert"]')?.textContent).toContain('Wait for the running publish to finish');
  });

  it('a version_conflict reloads the current question', async () => {
    const stale = aDraft(HOSTING_HAS, { version: 1 });
    const current = aDraft(HOSTING_HAS, { version: 2, answer: 'yes' });
    const w = mount(stale, { answerPublishQuestion: vi.fn(async () => { throw new ApiError(409, 'version_conflict', 'changed', null); }) });
    await w.show();
    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(current);

    w.radio('no').click();
    w.next()!.click();
    await settle();

    expect(w.client.publishDraft).toHaveBeenCalledTimes(2);
    expect(w.el.querySelector('.pub-wizard__notices')?.textContent).toBe(m.publish_wizard_changed_elsewhere());
    expect(w.radio('yes').checked).toBe(true);
    // The next answer goes with the new version.
    w.next()!.click();
    await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenLastCalledWith('p1', 'live', 'app', 'hosting.has', 'yes', 2);
  });

  it('a secret is never rendered back', async () => {
    const SECRET = 'sk_live_9a8b7c6d5e4f';
    const after = aDraft(aQuestion({ id: 'review.values', kind: 'values', phase: 'review', fields: VALUES.fields!.filter((field) => field.name !== 'STRIPE_KEY') }), {
      secrets: [{ name: 'STRIPE_KEY', set: true }, { name: 'SESSION_SECRET', set: true }, { name: 'SENTRY_DSN', set: false }],
    });
    const w = mount(aDraft(VALUES), {
      setPublishSecret: vi.fn(async () => ({ set: ['STRIPE_KEY'] })),
      answerPublishQuestion: vi.fn(async () => after),
    });
    await w.show();

    const input = w.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')!;
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(w.el.querySelector('label[for="publish-value-STRIPE_KEY"]')?.textContent).toBe('STRIPE_KEY');
    // Made by Orqestria: not asked for.
    expect(w.el.querySelector('[data-state="generated"]')?.textContent).toContain(m.publish_values_generated());
    // Optional ones are folded away.
    expect(w.el.querySelector<HTMLElement>('#publish-optional-values')!.hidden).toBe(true);

    input.value = SECRET;
    w.next()!.click();
    await settle();

    expect(w.client.setPublishSecret).toHaveBeenCalledWith('p1', 'live', 'app', 'STRIPE_KEY', SECRET);
    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'review.values', true, 1);
    for (const field of w.el.querySelectorAll('input')) expect(field.value).not.toContain(SECRET);
    expect(w.el.textContent).not.toContain(SECRET);
    expect(w.el.innerHTML).not.toContain(SECRET);
    expect(w.el.querySelector('[data-state="set"]')?.textContent).toContain(m.publish_values_set());
  });

  it('once every value is given and the server moved on, the next screen shows and nothing is answered for the values', async () => {
    const w = mount(aDraft(VALUES), { setPublishSecret: vi.fn(async () => ({ set: ['STRIPE_KEY'] })), publishPlan: vi.fn(async () => aPlan()), publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [] })) });
    await w.show();
    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(aDraft(PLAN_Q, { version: 2 }));

    w.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')!.value = 'sk_live_x';
    w.next()!.click();
    await settle();

    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.title()!.textContent).toBe(m.publish_q_plan_title());
  });

  it('coming back to the sign-in follows it again', async () => {
    vi.useFakeTimers();
    const w = mount(aDraft(LOGIN, { loginId: 'login-1' }), { publishLogin: vi.fn(async () => session()) });
    await w.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.client.publishLogin).toHaveBeenCalledTimes(1);

    w.wizard.hide();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(w.client.publishLogin).toHaveBeenCalledTimes(1);

    await w.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.client.publishLogin).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(w.title());
  });

  it('Use the Values from My Local .env is offered on Test only', async () => {
    const live = mount(aDraft(VALUES));
    await live.show();
    expect(live.button('Use the Values from My Local .env')).toBeUndefined();
    live.el.remove();

    const test = mount(aDraft(VALUES, { environment: 'test' }), { publishValuesFromLocalEnv: vi.fn(async () => ({ set: ['STRIPE_KEY'] })) }, 'test');
    await test.show();
    test.button('Use the Values from My Local .env')!.click();
    await settle();
    expect(test.client.publishValuesFromLocalEnv).toHaveBeenCalledWith('p1', 'test', 'app');
    expect(test.el.querySelector('.pub-wizard__notices')?.textContent).toContain('STRIPE_KEY');
  });

  it('the phase bar marks the current phase with aria-current=step', async () => {
    const w = mount(aDraft(LOGIN));
    vi.spyOn(w.client, 'startPublishLogin').mockResolvedValue(session());
    await w.show();

    const items = [...w.el.querySelectorAll<HTMLElement>('.pub-phases li')];
    expect(items.map((li) => li.querySelector('.pub-phases__name')?.textContent)).toEqual(['Project', 'Hosting', 'Connect', 'Domain', 'Review', 'Publish']);
    expect(items.filter((li) => li.getAttribute('aria-current') === 'step').map((li) => li.textContent)).toEqual(['Connect']);
    // Done phases show a check mark and say "done" to a screen reader.
    expect(items[0]!.querySelector('.bx-check')).not.toBeNull();
    expect(items[0]!.querySelector('.visually-hidden')?.textContent?.trim()).toBe('done');
    expect(items[3]!.querySelector('.visually-hidden')).toBeNull();
    // No question counts.
    expect(w.el.querySelector('.pub-phases')!.textContent).not.toMatch(/\d/);
  });

  it('Save and Continue Later returns to the Publish page', async () => {
    const w = mount(aDraft(HOSTING_HAS));
    await w.show();

    w.button('Save and Continue Later')!.click();

    expect(w.go).toHaveBeenCalledWith('#/publish');
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
  });

  it('a host nothing can publish to yet shows why, with only Back and Save and Continue Later', async () => {
    const w = mount(aDraft(aQuestion({ id: 'hosting.unavailable', kind: 'info', params: { reasons: 'needs_websockets,not_yet_available' } })));
    await w.show();

    expect([...w.el.querySelectorAll('.pub-reasons li')].map((li) => li.textContent)).toEqual([compatText('needs_websockets'), compatText('not_yet_available')]);
    expect(w.next()).toBeNull();
    expect([...w.el.querySelectorAll('.pub-wizard__foot button')].filter((b) => !(b as HTMLElement).hidden).map((b) => b.textContent)).toEqual(['Back', 'Save and Continue Later']);
  });

  it('the package question names each part in plain words, with its folder small, and says what it left out', async () => {
    const options = [{ value: 'packages/server', about: { code: 'server' } }, { value: 'packages/ui', about: { code: 'website' } }];
    const w = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options, params: { leftOut: 'desktop,tests,library' } }), { canGoBack: false }));
    await w.show();

    expect([...w.el.querySelectorAll('.pub-option__label')].map((label) => label.textContent)).toEqual(['Server app', 'Website']);
    expect([...w.el.querySelectorAll('.pub-option__folder')].map((folder) => folder.textContent)).toEqual(['Folder: packages/server', 'Folder: packages/ui']);
    const site = w.radio('packages/ui');
    const described = site.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual([m.publish_part_website_about(), 'Folder: packages/ui']);
    expect(w.el.querySelector('.pub-options-aside')?.textContent).toBe("Not listed, as they can't go on the web: desktop apps, tests, and shared code.");

    site.click();
    w.next()!.click();
    await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'project.component', 'packages/ui', 1);
  });

  it('the package question says what each part does: the agent\'s sentence, else the name it gives itself, else what its kind is', async () => {
    const options = [
      { value: 'packages/server', about: { code: 'server' }, summary: 'Keeps the orders of your shop.', title: 'Acme Server' },
      { value: 'packages/ui', about: { code: 'website' }, title: 'Acme Shop' },
      { value: 'packages/docs', about: { code: 'website' } },
    ];
    const w = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options })));
    await w.show();

    expect([...w.el.querySelectorAll('.pub-option__label')].map((label) => label.textContent)).toEqual(['Server app', 'Website', 'Website']);
    expect([...w.el.querySelectorAll('.pub-option__note')].map((note) => note.textContent)).toEqual(['Keeps the orders of your shop.', 'Name: Acme Shop', m.publish_part_website_about()]);
    expect([...w.el.querySelectorAll('.pub-option__folder')].map((folder) => folder.textContent)).toEqual(['Folder: packages/server', 'Folder: packages/ui', 'Folder: packages/docs']);
    // A screen reader hears the same: what the part does, then its folder.
    const described = w.radio('packages/server').getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(['Keeps the orders of your shop.', 'Folder: packages/server']);
  });

  it('the package question says once, under the list, that the descriptions are read from the files, and only when there are any', async () => {
    const read = "Orqestria read these descriptions from your project's files.";
    const withSummary = [
      { value: 'packages/server', about: { code: 'server' }, summary: 'Keeps the orders of your shop.' },
      { value: 'packages/ui', about: { code: 'website' }, title: 'Acme Shop' },
    ];
    const w = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options: withSummary, params: { leftOut: 'desktop' } })));
    await w.show();

    expect(w.el.querySelectorAll('.pub-options-reading')).toHaveLength(1);
    expect(w.el.querySelector('.pub-options-reading')?.textContent).toBe(read);
    // Not on an option: one muted line after the list, before the line on what was left out.
    expect(w.el.querySelector('.pub-options .pub-options-reading')).toBeNull();
    const list = w.el.querySelector('.pub-options')!;
    const siblings = [...list.parentElement!.children];
    const lines = siblings.slice(siblings.indexOf(list) + 1).filter((node) => node.tagName === 'P').map((line) => line.className);
    expect(lines).toEqual(['pub-options-reading', 'pub-options-aside']);
    document.body.replaceChildren();

    const without = [{ value: 'packages/server', about: { code: 'server' } }, { value: 'packages/ui', about: { code: 'website' }, title: 'Acme Shop' }];
    const plain = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options: without })));
    await plain.show();
    expect(plain.el.querySelector('.pub-options-reading')).toBeNull();
    expect(plain.el.textContent).not.toContain(read);
  });

  it('the package question shows the agent\'s sentence as it was written, in any language, and labels the name and the folder in the page\'s', async () => {
    const options = [
      { value: 'packages/server', about: { code: 'server' }, summary: 'A bolt rendeléseit tartja nyilván.' },
      { value: 'packages/ui', about: { code: 'website' }, title: 'Orqestria' },
    ];
    const expected = {
      hu: {
        notes: ['A bolt rendeléseit tartja nyilván.', 'Neve: Orqestria'], folders: ['Mappa: packages/server', 'Mappa: packages/ui'],
        reading: 'Ezeket a leírásokat az Orqestria a projekted fájljaiból olvasta ki.',
      },
      de: {
        notes: ['A bolt rendeléseit tartja nyilván.', 'Name: Orqestria'], folders: ['Ordner: packages/server', 'Ordner: packages/ui'],
        reading: 'Diese Beschreibungen hat Orqestria aus den Dateien deines Projekts gelesen.',
      },
    };
    for (const locale of ['hu', 'de'] as const) {
      setLocale(locale);
      const w = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options })));
      await w.show();
      expect([...w.el.querySelectorAll('.pub-option__note')].map((note) => note.textContent), locale).toEqual(expected[locale].notes);
      expect([...w.el.querySelectorAll('.pub-option__folder')].map((folder) => folder.textContent), locale).toEqual(expected[locale].folders);
      expect(w.el.querySelector('.pub-options-reading')?.textContent, locale).toBe(expected[locale].reading);
      document.body.replaceChildren();
    }
  });

  it('the package question shows a folder it knows nothing about as the folder, as before', async () => {
    const w = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options: [{ value: 'apps/api' }, { value: 'apps/web' }] })));
    await w.show();

    expect([...w.el.querySelectorAll('.pub-option__label')].map((label) => label.textContent)).toEqual(['apps/api', 'apps/web']);
    expect(w.el.querySelector('.pub-option__folder')).toBeNull();
    expect(w.el.querySelector('.pub-options-aside')).toBeNull();
  });

  it('a project with no part the web can serve says so, with no list, and only Back and Save and Continue Later', async () => {
    const w = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options: [], params: { leftOut: 'desktop,tests' } })));
    await w.show();

    expect(w.title()!.textContent).toBe(m.publish_q_component_none_title());
    expect(w.el.querySelector('.pub-q-sub')!.textContent).toBe(m.publish_q_component_none_body());
    expect(w.el.querySelector('.pub-options')).toBeNull();
    expect(w.el.querySelector('.pub-options-aside')?.textContent).toBe('What it has: desktop apps and tests.');
    expect(w.next()).toBeNull();
    expect([...w.el.querySelectorAll('.pub-wizard__foot button')].filter((b) => !(b as HTMLElement).hidden).map((b) => b.textContent)).toEqual(['Back', 'Save and Continue Later']);
  });

  it('the package question reads in Hungarian and German too', async () => {
    const options = [{ value: 'packages/server', about: { code: 'server' } }, { value: 'packages/ui', about: { code: 'website' } }];
    const expected = {
      hu: { labels: ['Szerveralkalmazás', 'Weboldal'], aside: 'Nincsenek a listán, mert nem kerülhetnek fel a webre: asztali alkalmazások és közös kódrészek.' },
      de: { labels: ['Server-App', 'Website'], aside: 'Nicht aufgeführt, weil sie nicht ins Web können: Desktop-Apps und gemeinsamer Code.' },
    };
    for (const locale of ['hu', 'de'] as const) {
      setLocale(locale);
      const w = mount(aDraft(aQuestion({ id: 'project.component', kind: 'pick', phase: 'project', options, params: { leftOut: 'desktop,library' } })));
      await w.show();
      expect([...w.el.querySelectorAll('.pub-option__label')].map((label) => label.textContent), locale).toEqual(expected[locale].labels);
      expect(w.el.querySelector('.pub-options-aside')?.textContent, locale).toBe(expected[locale].aside);
      document.body.replaceChildren();
    }
  });

  it('the summary words the codes and asks to check the fields Orqestria is not sure about', async () => {
    const summary = JSON.stringify([{ code: 'app_node', params: { framework: 'next' } }, { code: 'needs_database', params: { kind: 'postgres', certainty: 'guess' } }]);
    const w = mount(aDraft(aQuestion({ id: 'project.summary', kind: 'info', phase: 'project', params: { summary, unsure: 'build,database' } })));
    await w.show();

    const lines = [...w.el.querySelectorAll('.pub-summary li')].map((li) => li.textContent);
    expect(lines[0]).toBe('Your project is a Node.js app built with Next.js.');
    expect(lines[1]).toContain('please check');
    expect(w.el.querySelector('.pub-summary__unsure')?.textContent).toBe('Orqestria is not sure about these, so please check them: the build command and the database.');
    w.next()!.click();
    await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'project.summary', true, 1);
  });

  it('reloads the draft when its analysis finishes or its target changes', async () => {
    vi.useFakeTimers();
    const w = mount(aDraft(aQuestion({ id: 'project.analyzing', kind: 'working', phase: 'project' }), { canGoBack: false }));
    await w.show();
    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(aDraft(HOSTING_HAS));

    w.wizard.onEvent({ projectId: 'p1', type: 'publish.analysis_finished', payload: { targetId: 'target-live', state: 'done' }, createdAt: '' });
    w.wizard.onEvent({ projectId: 'p1', type: 'publish.target_changed', payload: { targetId: 'target-other' }, createdAt: '' });
    w.wizard.onEvent({ projectId: 'p2', type: 'publish.analysis_finished', payload: { targetId: 'target-live' }, createdAt: '' });
    await vi.advanceTimersByTimeAsync(500);

    expect(w.client.publishDraft).toHaveBeenCalledTimes(2);
    expect(w.title()!.textContent).toBe(m.publish_q_hosting_has_title());
  });

  it('the plan is approved with the hash on screen, and the run opens', async () => {
    const w = mount(aDraft(PLAN_Q), {
      publishPlan: vi.fn(async () => aPlan()),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      answerPublishQuestion: vi.fn(async () => aDraft(PLAN_Q, { runId: 'run-9', answer: { approve: true, planHash: HASH } })),
    });
    await w.show();
    await settle();

    const approve = w.el.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    expect(approve.textContent).toBe('Approve and Publish');
    // An approval is a click: nothing on the review screen is the one Return takes (Ruling 90).
    expect(w.el.querySelectorAll('[data-primary]')).toHaveLength(0);
    expect(w.el.querySelector('.pub-plan')?.textContent).toContain('Acme');
    approve.click();
    approve.click();
    await settle();

    expect(w.client.answerPublishQuestion).toHaveBeenCalledTimes(1);
    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'review.plan', { approve: true, planHash: HASH }, 1);
    expect(w.go).toHaveBeenCalledWith('#/publish/runs/run-9');
  });

  it('Return on the review screen approves nothing, even right after the values screen (Ruling 90)', async () => {
    const enter = (target: Element) => target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const w = mount(aDraft(VALUES), {
      setPublishSecret: vi.fn(async () => ({ set: [] })),
      answerPublishQuestion: vi.fn(async () => aDraft(PLAN_Q, { version: 2 })),
      publishPlan: vi.fn(async () => aPlan()),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
    });
    await w.show();

    // Return on the values screen, with its required value given: its Continue.
    w.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')!.value = 'sk_live_x';
    enter(w.title()!);
    await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenCalledTimes(1);
    expect(w.client.answerPublishQuestion).toHaveBeenLastCalledWith('p1', 'live', 'app', 'review.values', true, 1);

    // A second Return, and more, on the plan: nothing is approved.
    expect(w.title()!.textContent).toBe(m.publish_q_plan_title());
    expect(w.el.querySelector('.pub-plan__approve')).not.toBeNull();
    enter(w.title()!);
    enter(w.el.querySelector('.pub-plan')!);
    enter(w.el.querySelector('.pub-plan h3')!);
    await settle();
    expect(w.client.answerPublishQuestion).toHaveBeenCalledTimes(1);
    expect(w.go).not.toHaveBeenCalled();
  });

  it('a plan that ran out is loaded again with a notice, and never approved by itself (Ruling 91d)', async () => {
    const refusal = new ApiError(409, 'conflict', 'The plan expired.', { reason: 'plan_expired' });
    const renewed = aDraft(aQuestion({ ...PLAN_Q, params: { planId: 'plan-2', planHash: 'b'.repeat(64) } }), { version: 2 });
    const w = mount(aDraft(PLAN_Q), {
      publishPlan: vi.fn(async (id: string) => aPlan({ id, planHash: id === 'plan-2' ? 'b'.repeat(64) : HASH })),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [] })),
      answerPublishQuestion: vi.fn(async () => { throw refusal; }),
    });
    await w.show();
    await settle();
    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(renewed);

    w.el.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    await settle(10);

    expect(w.client.answerPublishQuestion).toHaveBeenCalledTimes(1);
    expect(w.client.publishDraft).toHaveBeenCalledTimes(2);
    expect(w.client.publishPlan).toHaveBeenLastCalledWith('plan-2');
    expect(w.el.querySelector('.pub-plan__notice')?.textContent).toBe(m.publish_wizard_plan_expired());
    expect(w.el.querySelector('[role="alert"] .pub-problem')).toBeNull();
  });

  it('a plan that cannot be read offers Try Again instead of loading forever (Ruling 91e)', async () => {
    const publishPlan = vi.fn().mockRejectedValueOnce(new ApiError(0, 'runtime_unreachable', 'The runtime is not reachable.', null)).mockResolvedValue(aPlan());
    const w = mount(aDraft(PLAN_Q), { publishPlan, publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [] })) });
    await w.show();
    await settle();

    expect(w.el.textContent).toContain('The runtime is not reachable.');
    expect(w.el.textContent).not.toContain(m.common_loading());
    expect(w.next()!.textContent).toBe('Try Again');
    w.next()!.click();
    await settle();

    expect(publishPlan).toHaveBeenCalledTimes(2);
    expect(w.el.querySelector('.pub-plan__approve')).not.toBeNull();
  });

  it('Test publishes with Publish to Test', async () => {
    const w = mount(aDraft(PLAN_Q, { environment: 'test' }), {
      publishPlan: vi.fn(async () => aPlan()),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [] })),
    }, 'test');
    await w.show();
    await settle();

    expect(w.el.querySelector('.pub-plan__approve')?.textContent).toBe('Publish to Test');
  });

  it('a changed plan is loaded again with a notice, and never approved by itself', async () => {
    const refusal = new ApiError(409, 'conflict', 'The plan was made again.', { reason: 'plan_changed', planId: 'plan-2', planHash: 'b'.repeat(64) });
    const renewed = aDraft(aQuestion({ ...PLAN_Q, params: { planId: 'plan-2', planHash: 'b'.repeat(64) } }), { version: 2 });
    const w = mount(aDraft(PLAN_Q), {
      publishPlan: vi.fn(async (id: string) => aPlan({ id, planHash: id === 'plan-2' ? 'b'.repeat(64) : HASH })),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [] })),
      answerPublishQuestion: vi.fn(async () => { throw refusal; }),
    });
    await w.show();
    await settle();
    (w.client.publishDraft as ReturnType<typeof vi.fn>).mockResolvedValue(renewed);

    w.el.querySelector<HTMLButtonElement>('.pub-plan__approve')!.click();
    await settle(10);

    expect(w.client.answerPublishQuestion).toHaveBeenCalledTimes(1);
    expect(w.client.publishPlan).toHaveBeenLastCalledWith('plan-2');
    expect(w.el.querySelector('.pub-plan__notice')?.textContent).toBe(m.publish_wizard_plan_changed());
    expect(w.go).not.toHaveBeenCalled();
  });

  it('no text contains the word Deploy', async () => {
    const screens: Question[] = [HOSTING_HAS, RECOMMEND, VALUES, PLAN_Q,
      aQuestion({ id: 'hosting.kind', kind: 'choice', options: [{ value: 'provider_account' }, { value: 'own_server' }, { value: 'file_hosting' }] }),
      aQuestion({ id: 'domain.choice', kind: 'choice', phase: 'domain', options: [{ value: 'test_address' }, { value: 'have_domain', disabled: { code: 'not_yet_available' } }] }),
      aQuestion({ id: 'connect.tool', kind: 'tool_install', phase: 'connect', params: { tool: 'vercel', state: 'missing' } })];
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const q of screens) {
        const w = mount(aDraft(q), { publishPlan: vi.fn(async () => aPlan({ warnings: [{ code: 'provider_deploys_on_push', params: { provider: 'Vercel' } }] })), publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [] })) });
        await w.show();
        await settle();
        expect(w.el.textContent, `${locale} ${q.id}`).not.toMatch(/deploy/i);
        w.el.remove();
      }
    }
  });
});

describe('renderPhaseBar', () => {
  it('is an ordered list of six text items', () => {
    const bar = renderPhaseBar(aDraft(HOSTING_HAS).phases);
    expect(bar.tagName).toBe('OL');
    expect(bar.querySelectorAll('li')).toHaveLength(6);
    expect(bar.querySelector('[aria-current="step"]')?.textContent).toBe('Hosting');
  });
});

describe('renderPlanSummary', () => {
  const summary = (plan = aPlan(), over: Partial<Parameters<typeof renderPlanSummary>[1]> = {}) => {
    const onApprove = vi.fn(async () => undefined);
    const el = renderPlanSummary(plan, { primaryLabel: 'Approve and Publish', onApprove, onCancel: vi.fn(), account: 'Acme', environment: 'live', ...over });
    document.body.append(el);
    return { el, onApprove };
  };

  it('lists the account, environment, commit, changes with paid ones marked, costs, downtime and rollback', () => {
    const { el } = summary();
    const text = el.textContent!;
    expect(text).toContain('Acme');
    expect(text).toContain('Live');
    expect(text).toContain('1234567');
    expect(text).toContain('Fix the header');
    expect([...el.querySelectorAll('[data-paid="true"] .pub-mark')].map((mark) => mark.textContent)).toEqual(['Paid']);
    expect([...el.querySelectorAll('[data-paid="false"] .pub-mark')].map((mark) => mark.textContent)).toEqual(['Free']);
    expect(text).toContain('Depends on traffic, not known in advance');
    expect(text).toContain(m.publish_downtime_none());
    expect(text).toContain(m.publish_rollback_code());
    expect(text).toContain(m.publish_migration_none());
  });

  it('shows the exact database scope in each language before approval and treats values as text', () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const { el } = summary(aPlan({ kind: 'settings', resourceDiff: [{ action: 'change', item: 'ssh_operation', name: 'db.write', paid: false }], sshOperation: { operation: 'db.write', payload: { table: 'customers', mode: 'update', values: { note: '<img src=x onerror=alert(1)>', status: 'insert' }, where: { id: 42 } } } }));
      const scope = el.querySelector('.pub-plan__operation')!;
      expect(scope.textContent).toContain(m.publish_ssh_scope_title());
      expect(scope.textContent).toContain('customers'); expect(scope.textContent).toContain('42');
      expect(scope.textContent).toContain(m.publish_ssh_scope_update()); expect(scope.textContent).toContain('insert');
      expect(scope.textContent).toContain('<img src=x onerror=alert(1)>'); expect(scope.querySelector('img')).toBeNull();
      expect(scope.textContent).toContain(m.publish_ssh_scope_no());
      expect(el.querySelector<HTMLButtonElement>('.pub-plan__approve')!.disabled).toBe(false);
    }
  });

  it('refuses approval when exact operation scope is missing or contains unexpected authority fields', () => {
    for (const sshOperation of [undefined, { operation: 'db.read', payload: { table: 'customers', privateKey: 'secret' } }]) {
      const { el } = summary(aPlan({ kind: 'settings', resourceDiff: [{ action: 'change', item: 'ssh_operation', name: 'db.read', paid: false }], sshOperation }));
      expect(el.querySelector<HTMLButtonElement>('.pub-plan__approve')!.disabled).toBe(true);
      expect(el.textContent).toContain(m.publish_ssh_plan_unavailable()); expect(el.textContent).not.toContain('secret');
    }
  });

  it('a blocker in the plan disables Approve', async () => {
    const { el, onApprove } = summary(aPlan({ blockers: [{ code: 'missing_secret', params: { name: 'STRIPE_KEY' } }] }));
    const approve = el.querySelector<HTMLButtonElement>('.pub-plan__approve')!;
    expect(approve.disabled).toBe(true);
    expect(el.querySelector('.pub-plan__blockers')?.textContent).toContain('STRIPE_KEY');
    approve.click();
    await settle();
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('says first and plainly that the provider also publishes on a push', () => {
    const { el } = summary(aPlan({ warnings: [{ code: 'uncommitted_changes' }, { code: 'provider_deploys_on_push', params: { provider: 'Vercel', branch: 'main' } }] }));
    const push = el.querySelector('.pub-plan__push');
    expect(push?.textContent).toContain('main');
    expect(el.querySelector('.pub-plan__warnings')?.textContent).not.toContain('main');
    expect(el.querySelector('.pub-plan__warnings')?.textContent).toContain("won't be published");
  });
});

describe('every blocker leads to its fix (Ruling 94)', () => {
  it('a set-up Test shows only its values, with the local .env, and Continue saves them and goes back to the overview', async () => {
    const w = mount(aDraft(VALUES, { environment: 'test', valuesOnly: true, canGoBack: false }), {
      setPublishSecret: vi.fn(async () => ({ set: ['STRIPE_KEY'] })),
    }, 'test');
    await w.show();

    expect(w.button('Use the Values from My Local .env')).toBeDefined();
    expect(w.el.querySelector<HTMLElement>('#publish-back')!.hidden).toBe(true);
    w.el.querySelector<HTMLInputElement>('#publish-value-STRIPE_KEY')!.value = 'sk_test_1';
    w.next()!.click();
    await settle();

    expect(w.client.setPublishSecret).toHaveBeenCalledWith('p1', 'test', 'app', 'STRIPE_KEY', 'sk_test_1');
    expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
    expect(w.go).toHaveBeenCalledWith('#/publish');
  });

  it('Continue with a required value left empty says which one, and goes nowhere', async () => {
    for (const valuesOnly of [false, true]) {
      const w = mount(aDraft(VALUES, { valuesOnly }));
      await w.show();

      w.next()!.click();
      await settle();

      expect(w.el.querySelector('.pub-wizard__alerts')?.textContent).toBe(m.publish_values_required_missing({ names: 'STRIPE_KEY' }));
      expect(w.client.answerPublishQuestion).not.toHaveBeenCalled();
      expect(w.go).not.toHaveBeenCalled();
      w.el.remove();
    }
  });

  it('a blocker on the plan screen asks the server for the setup again, and shows the question it answers with', async () => {
    const w = mount(aDraft(PLAN_Q), {
      publishPlan: vi.fn(async () => aPlan({ blockers: [{ code: 'missing_secret', params: { name: 'STRIPE_KEY' } }] })),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      renewPublishPlan: vi.fn(async () => aDraft(VALUES, { version: 2 })),
    });
    await w.show();
    await settle();

    w.button('Add Value')!.click();
    await settle();

    expect(w.client.renewPublishPlan).toHaveBeenCalledWith('p1', 'live', 'app');
    expect(w.el.querySelector<HTMLElement>('.pub-pane')?.dataset.question).toBe('review.values');
  });
});

describe('Try Again on a plan blocker makes a fresh plan (Ruling 103)', () => {
  const NEXT = aQuestion({ id: 'review.plan', kind: 'review', phase: 'review', params: { planId: 'plan-2', planHash: HASH } });
  const NETWORK = { code: 'provider_check_failed', params: { provider: 'vercel', reason: 'network' } };

  it('asks the server to renew the plan, then shows the plan it made: without the blocker, and ready to approve', async () => {
    const w = mount(aDraft(PLAN_Q), {
      publishPlan: vi.fn(async (planId: string) => aPlan({ id: planId, blockers: planId === 'plan-1' ? [NETWORK] : [] })),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      renewPublishPlan: vi.fn(async () => aDraft(NEXT, { version: 2 })),
    });
    await w.show();
    await settle();
    expect(w.el.querySelector('.pub-plan__blockers')?.textContent).toContain(noticeText('provider_check_failed', NETWORK.params));
    expect(w.button(m.publish_approve_live())!.disabled).toBe(true);

    w.button(m.publish_action_try_again())!.click();
    await settle();

    expect(w.client.renewPublishPlan).toHaveBeenCalledTimes(1);
    expect(w.client.renewPublishPlan).toHaveBeenCalledWith('p1', 'live', 'app');
    expect(w.client.publishPlan).toHaveBeenLastCalledWith('plan-2');
    expect(w.el.querySelector('.pub-plan__blockers')).toBeNull();
    expect(w.button(m.publish_approve_live())!.disabled).toBe(false);
  });

  it('a renewal the server refuses is said on the screen, and the plan stays', async () => {
    const refusal = new ApiError(500, 'internal_error', 'The host did not answer.', null);
    const w = mount(aDraft(PLAN_Q), {
      publishPlan: vi.fn(async () => aPlan({ blockers: [NETWORK] })),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
      renewPublishPlan: vi.fn(async () => { throw refusal; }),
    });
    await w.show();
    await settle();

    w.button(m.publish_action_try_again())!.click();
    await settle();

    expect(w.el.querySelector('.pub-wizard__alerts')?.textContent).toBe(refusal.message);
    expect(w.el.querySelector('.pub-plan__blockers')).not.toBeNull();
  });
});

describe('an analysis that cannot start (Ruling 99, M1)', () => {
  const ANALYZING = aQuestion({ id: 'project.analyzing', kind: 'working', phase: 'project' });

  it('shows why it failed and Try Again, which starts the analysis and reads the setup again', async () => {
    const failed = aDraft(ANALYZING, { notices: [{ code: 'analysis_failed', params: { reason: 'no_commit' } }] });
    const w = mount(failed, { startPublishAnalysis: vi.fn(async () => ({ id: 'a-2', projectId: 'p1', commitSha: 'c'.repeat(40), state: 'running', result: null, createdAt: '', updatedAt: '' })) });
    await w.show();

    expect(w.el.querySelector('.pub-wizard__main .pub-problem')?.textContent).toBe(noticeText('analysis_failed', { reason: 'no_commit' }));
    expect(w.el.querySelector('.pub-wizard__main .pub-spinner')).toBeNull();
    // Said once, on the screen, not again in the notices line.
    expect(w.el.querySelector('.pub-wizard__notices')?.textContent).toBe('');
    w.next()!.click();
    await settle();

    expect(w.client.startPublishAnalysis).toHaveBeenCalledWith('p1');
    expect(w.client.publishDraft).toHaveBeenCalledTimes(2);
  });

  it('a Try Again that is refused says why, and the screen stays', async () => {
    const failed = aDraft(ANALYZING, { notices: [{ code: 'analysis_failed', params: { reason: 'no_commit' } }] });
    const refusal = new ApiError(409, 'conflict', 'This project has no commit yet, so there is nothing to publish.', { reason: 'no_commit' });
    const w = mount(failed, { startPublishAnalysis: vi.fn(async () => { throw refusal; }) });
    await w.show();

    w.next()!.click();
    await settle();

    expect(w.el.querySelector('.pub-wizard__alerts')?.textContent).toBe(refusal.message);
    expect(w.title()!.textContent).toBe(m.publish_q_analyzing_title());
  });

  it('a running analysis shows its spinner and no button', async () => {
    const w = mount(aDraft(ANALYZING));
    await w.show();

    expect(w.el.querySelector('.pub-wizard__main .pub-spinner')).not.toBeNull();
    expect(w.next()).toBeNull();
  });
});

describe('one Next on the values screen saves and moves on (Ruling 112)', () => {
  /**
   * The Live sequence of the real run, against a stand-in for the server's draft: calls take turns as
   * the draft lock makes them, a saved value is said on the event stream (`publish.target_changed`),
   * and once the only value is set the values screen no longer applies: the next read makes the plan
   * (slowly, as Vercel does) and raises the draft's version.
   */
  function liveDraftServer(wizard: () => PublishWizard) {
    const FIELD = { name: 'VITE_API_URL', class: 'person' as const, required: true, set: false, sameAsTestAvailable: false };
    let version = 1;
    let valueSet = false;
    let planned = false;
    let turn: Promise<unknown> = Promise.resolve();
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    /** One call at a time, in the order they came; each takes `ms` (decided when its turn comes). */
    const inTurn = <T>(ms: () => number, fn: () => T): Promise<T> => {
      const result = turn.then(() => later(ms())).then(fn);
      turn = result.catch(() => undefined);
      return result;
    };
    const current = (): DraftView => {
      if (!valueSet) return aDraft(aQuestion({ id: 'review.values', kind: 'values', phase: 'review', fields: [FIELD] }), { version, secrets: [{ name: FIELD.name, set: false }] });
      if (!planned) {
        planned = true;
        version += 1;
      }
      return aDraft(PLAN_Q, { version, secrets: [{ name: FIELD.name, set: true }] });
    };
    const planning = () => (valueSet && !planned ? 1500 : 20);
    return {
      publishDraft: vi.fn(() => inTurn(planning, current)),
      setPublishSecret: vi.fn(() => inTurn(() => 20, () => {
        valueSet = true;
        // The project stream says so while the request is answered.
        wizard().onEvent({ projectId: 'p1', type: 'publish.target_changed', payload: { targetId: 'target-live', change: 'values' }, createdAt: '' });
        return { set: [FIELD.name] };
      })),
      answerPublishQuestion: vi.fn((_p: string, _e: string, _c: string, questionId: string, _value: unknown, sent: number) => inTurn(planning, () => {
        const shown = current();
        if (sent !== version || shown.question.id !== questionId) throw new ApiError(409, 'version_conflict', 'changed', null);
        return shown;
      })),
      publishPlan: vi.fn(async () => aPlan()),
      publishOverview: vi.fn(async () => ({ projectId: 'p1', targets: [aTarget()] })),
    };
  }

  it('saving the only value of Live shows the plan, and no answer goes with a version the screen did not see', async () => {
    vi.useFakeTimers();
    let wizard!: PublishWizard;
    const server = liveDraftServer(() => wizard);
    const w = mount(aDraft(VALUES), server);
    wizard = w.wizard;
    const show = w.show();
    await vi.advanceTimersByTimeAsync(100);
    await show;
    expect(w.title()!.textContent).toBe(m.publish_q_values_title());

    w.el.querySelector<HTMLInputElement>('#publish-value-VITE_API_URL')!.value = 'https://api.example.com';
    w.next()!.click();
    await vi.advanceTimersByTimeAsync(5000);

    expect(server.setPublishSecret).toHaveBeenCalledTimes(1);
    expect(w.title()!.textContent).toBe(m.publish_q_plan_title());
    expect(w.el.querySelector('.pub-wizard__notices')?.textContent ?? '').not.toContain(m.publish_wizard_changed_elsewhere());
    // Every answer went with the version the server had then: none was refused.
    for (const result of server.answerPublishQuestion.mock.results) await expect(result.value).resolves.toBeDefined();
  });
});

describe('an existing domain in the wizard (M2-1, Task 9)', () => {
  const CHOICE = aQuestion({ id: 'domain.choice', kind: 'choice', phase: 'domain', options: [{ value: 'test_address' }, { value: 'have_domain' }, { value: 'new_domain', disabled: { code: 'not_yet_available' } }] });
  const NAME = aQuestion({ id: 'domain.name', kind: 'text', phase: 'domain', dependsOn: ['domain.choice'] });

  it('offers "A domain I already have", and asks its name with the domain question’s words', async () => {
    const w = mount(aDraft(CHOICE), { answerPublishQuestion: vi.fn(async () => aDraft(NAME)) });
    await w.show();
    expect(w.radio('have_domain').disabled).toBe(false);
    w.radio('have_domain').click();
    w.radio('have_domain').dispatchEvent(new Event('change', { bubbles: true }));
    w.next()!.click();
    await settle();

    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'domain.choice', 'have_domain', 1);
    expect(w.title()!.textContent).toBe(m.publish_domain_name_title());
    const input = w.el.querySelector<HTMLInputElement>('#publish-text')!;
    expect(w.el.querySelector('label[for="publish-text"]')?.textContent).toBe(m.publish_domain_name_label());
    // A pasted address may be long; the server keeps only the domain.
    expect(input.getAttribute('maxlength')).not.toBe('100');
    expect(document.activeElement).toBe(w.title());
  });

  it('sends the name as typed, and a refused one is said in the server’s words with the name kept', async () => {
    const refusal = new ApiError(400, 'validation_error', 'This is an IP address. Type the domain name instead, such as example.com.', { reason: 'domain_refused', refusal: 'ip_address' });
    const w = mount(aDraft(NAME), { answerPublishQuestion: vi.fn(async () => { throw refusal; }) });
    await w.show();
    const input = w.el.querySelector<HTMLInputElement>('#publish-text')!;
    input.value = '192.168.0.1';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    w.next()!.click();
    await settle();

    expect(w.client.answerPublishQuestion).toHaveBeenCalledWith('p1', 'live', 'app', 'domain.name', '192.168.0.1', 1);
    expect(w.el.querySelector('.pub-wizard__alerts')?.textContent).toContain(refusal.message);
    expect(w.el.querySelector<HTMLInputElement>('#publish-text')!.value).toBe('192.168.0.1');
  });
});

describe('a domain change that runs holds sign-in and values (Task 8, carried to Tasks 9 and 10)', () => {
  const domainRunning = { projectId: 'p1', targets: [aTarget({ domainRun: { ...aTarget().lastRun!, id: 'run-d', state: 'running', finishedAt: null, bindingId: 'bind-1', action: 'connect' } })], domains: [] };

  it('no sign-in starts while it runs; the screen says why, politely', async () => {
    const w = mount(aDraft(LOGIN), { publishOverview: vi.fn(async () => domainRunning), startPublishLogin: vi.fn(async () => session()) });
    await w.show();
    await settle();

    expect(w.client.startPublishLogin).not.toHaveBeenCalled();
    const line = w.el.querySelector<HTMLElement>('.pub-domain-hold')!;
    expect(line.textContent).toBe(m.publish_domain_run_blocks_changes());
    expect(line.closest('[role="status"]')).not.toBeNull();
  });

  it('values cannot be saved while it runs', async () => {
    const w = mount(aDraft(VALUES), { publishOverview: vi.fn(async () => domainRunning), setPublishSecret: vi.fn(async () => ({ set: [] })) });
    await w.show();
    await settle();

    expect(w.el.querySelector('.pub-domain-hold')?.textContent).toBe(m.publish_domain_run_blocks_changes());
    expect(w.next()!.disabled).toBe(true);
    w.next()!.click();
    await settle();
    expect(w.client.setPublishSecret).not.toHaveBeenCalled();
  });

  it('once it ended, the sign-in starts as before', async () => {
    const ended = { ...domainRunning, targets: [aTarget({ domainRun: { ...domainRunning.targets[0]!.domainRun!, state: 'succeeded' } })] };
    const w = mount(aDraft(LOGIN), { publishOverview: vi.fn(async () => ended), startPublishLogin: vi.fn(async () => session()) });
    await w.show();
    await settle();
    expect(w.client.startPublishLogin).toHaveBeenCalledWith('vercel');
    expect(w.el.querySelector('.pub-domain-hold')).toBeNull();
  });
});
