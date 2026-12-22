/** Browser credentials stay outside the UI; an API token exists only in its protected input until submission. */
import { getLocale, m } from '@orqestria/i18n';
import { ApiError, type GitConnectionPreview, type GitHostingAuthSession, type GitHostingRepository, type GitHostingWorkspace, type OrqestriaClient } from '../src/client/api';
import { h, icon } from '../src/dom';
import { BITBUCKET_TOKEN_SETTINGS, BITBUCKET_WORKSPACE_ADMIN, bitbucketScopeGroups, bitbucketScreenshot, type BitbucketScreenshot, type BitbucketTokenStep } from './bitbucketGuide';

type Provider = GitHostingRepository['provider'];
type ProviderState = Awaited<ReturnType<OrqestriaClient['gitHostingProviders']>>[number];
type Step = 'provider' | 'auth' | 'repository' | 'create' | 'review' | 'success' | 'method' | 'token-purpose' | 'workspace' | BitbucketTokenStep;
export interface GitConnectDialog {
  readonly el: HTMLDialogElement;
  close(): void;
}
interface Options {
  client: OrqestriaClient;
  projectId: string;
  onConnected: () => void;
}
const providerName = (provider: Provider) => provider === 'github' ? 'GitHub' : provider === 'gitlab' ? 'GitLab' : 'Bitbucket'; // i18n-ignore: product names
function providerIcon(provider: Provider): HTMLElement | SVGSVGElement {
  if (provider !== 'bitbucket') return icon(provider === 'github' ? 'bxl-github' : 'bxl-gitlab');
  // Boxicons has no Bitbucket glyph. Brand path: Simple Icons (CC0), icons/bitbucket.svg.
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '-2 -2 28 28');
  svg.setAttribute('class', 'git-connect__brand');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M.778 1.213a.768.768 0 00-.768.892l3.263 19.81c.084.5.515.868 1.022.873H19.95a.772.772 0 00.77-.646l3.27-20.03a.768.768 0 00-.768-.891zM14.52 15.53H9.522L8.17 8.466h7.561z');
  svg.append(path);
  return svg;
}
// Unknown failures use localized copy; only the API's already localized, sanitized error is displayed.
const message = (error: unknown) => error instanceof ApiError ? error.message : m.gitconnect_error();
function verificationLink(value: string): string | null {
  try {
    const uri = new URL(value);
    return uri.protocol === 'https:' && ['github.com', 'gitlab.com', 'bitbucket.org'].includes(uri.hostname) && !uri.username && !uri.password ? uri.href : null;
  } catch { return null; }
}
const POLL_MS = 1500;
let opened = 0;

export function openGitConnectDialog(options: Options): GitConnectDialog {
  const { client, projectId } = options;
  const prefix = `git-connect-${++opened}`;
  const previousFocus = document.activeElement;
  const title = h('h2', { id: `${prefix}-title`, tabindex: '-1' }, m.gitconnect_title());
  const progress = h('p', { class: 'git-connect__step' });
  const content = h('div', { class: 'git-connect__body' });
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const actions = h('div', { class: 'cai-dialog__actions git-connect__actions' });
  const el = h('dialog', { class: 'cai-dialog git-connect', 'aria-labelledby': title.id }, progress, title, content, error, actions);
  let step: Step = 'provider';
  let providers: ProviderState[] = [];
  let selected: ProviderState | null = null;
  let auth: GitHostingAuthSession | null = null;
  let repositories: GitHostingRepository[] = [];
  let preview: GitConnectionPreview | null = null;
  let nextPage: number | null = null;
  let page = 1;
  let search = '';
  let name = '';
  let workspaces: GitHostingWorkspace[] = [];
  let workspace: GitHostingWorkspace | null = null;
  let workspacePage = 1;
  let workspaceNextPage: number | null = null;
  let refreshAccount = false;
  let authMethod: 'browser' | 'token' = 'browser';
  let tokenPurpose: 'existing' | 'create' = 'existing';
  let scopeGroup = 0;
  let tokenUpgrade = false;
  let busy = false;
  let closed = false;
  let generation = 0;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let expired: ReturnType<typeof setTimeout> | undefined;
  let createUncertain = false;
  let connectUncertain = false;
  let success: Awaited<ReturnType<OrqestriaClient['gitConnectionConnect']>> | null = null;

  const button = (label: string, action: () => void, primary = false, disabled = false) => {
    const element = h('button', { type: 'button', class: `cai-button${primary ? ' cai-button--dark' : ''}`, disabled }, label);
    element.addEventListener('click', action);
    return element;
  };
  const note = (text: string) => h('p', { class: 'git-connect__note' }, text);
  const clearToken = () => { content.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((input) => { input.value = ''; }); };
  const stopPolling = () => { clearTimeout(poll); clearTimeout(expired); };
  const cancelAuth = () => {
    stopPolling();
    const active = auth; auth = null;
    if (active?.status === 'pending') void client.gitHostingCancel(active.id).catch(() => undefined);
  };
  const close = () => {
    if (closed) return;
    closed = true; generation += 1; cancelAuth(); clearToken(); el.close(); el.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
  };
  const current = (request: number) => !closed && generation === request;
  const move = (next: Step) => {
    clearToken(); generation += 1; busy = false; step = next; error.textContent = ''; render(); content.scrollTop = 0; title.focus();
  };
  const back = () => {
    if (busy && (step === 'create' || step === 'review')) return;
    if (selected?.provider === 'bitbucket') {
      if (step === 'method') { selected = null; move('provider'); return; }
      if (step === 'auth' || step === 'token-purpose' || step === 'workspace') { cancelAuth(); move('method'); return; }
      if (step === 'repository') { move('workspace'); void loadWorkspaces(1); return; }
      if (step === 'token-start') { move('token-purpose'); return; }
      if (step === 'token-details') { move('token-start'); return; }
      if (step === 'token-app') { move('token-details'); return; }
      if (step === 'token-scope-entry') { move('token-app'); return; }
      if (step === 'token-scopes') {
        if (scopeGroup > 0) { scopeGroup -= 1; move('token-scopes'); }
        else move('token-scope-entry');
        return;
      }
      if (step === 'token-review') { scopeGroup = bitbucketScopeGroups(tokenPurpose === 'create').length - 1; move('token-scopes'); return; }
      if (step === 'token-paste') { move('token-review'); return; }
    }
    if (step === 'auth' || step === 'repository') { cancelAuth(); selected = null; move('provider'); }
    else { move('repository'); void loadRepositories(1); }
  };

  async function loadProviders() {
    const request = ++generation; busy = true; error.textContent = ''; render();
    try {
      const loaded = await client.gitHostingProviders();
      if (!current(request)) return;
      providers = loaded;
    } catch (cause) { if (current(request)) error.textContent = message(cause); }
    finally { if (current(request)) { busy = false; render(); } }
  }

  async function startAuth() {
    if (!selected?.configured) return;
    cancelAuth(); move('auth'); busy = true; render();
    const request = generation;
    try {
      const started = await (selected.provider === 'bitbucket' ? client.gitHostingStart(selected.provider, getLocale()) : client.gitHostingStart(selected.provider));
      if (!current(request)) {
        if (started.status === 'pending') void client.gitHostingCancel(started.id).catch(() => undefined);
        return;
      }
      auth = started; busy = false;
      if (started.status === 'authorized') { await afterAuthorization(); return; }
      render(); schedulePoll(request);
    } catch (cause) { if (current(request)) { busy = false; error.textContent = message(cause); render(); } }
  }

  function schedulePoll(request: number) {
    stopPolling();
    if (!auth || auth.status !== 'pending' || !current(request)) return;
    const remaining = auth.expiresAt - Date.now();
    if (remaining <= 0) { auth = { ...auth, status: 'expired' }; render(); return; }
    expired = setTimeout(() => {
      if (!current(request) || !auth || auth.status !== 'pending') return;
      clearTimeout(poll); auth = { ...auth, status: 'expired' }; render();
    }, remaining);
    poll = setTimeout(() => void pollAuth(request), POLL_MS);
  }

  async function pollAuth(request: number) {
    if (!auth || auth.status !== 'pending' || !current(request)) return;
    const id = auth.id;
    try {
      const checked = await client.gitHostingSession(id);
      if (!current(request)) return;
      auth = checked;
      if (checked.status === 'authorized') {
        stopPolling(); auth = null; await afterAuthorization();
      } else if (checked.status === 'pending') schedulePoll(request);
      else { stopPolling(); render(); }
    } catch (cause) {
      if (!current(request)) return;
      stopPolling(); error.textContent = message(cause); render();
      // A failed status request is safe to retry explicitly; do not create a second login.
      actions.prepend(button(m.gitconnect_retry(), () => { error.textContent = ''; void pollAuth(request); }));
    }
  }

  async function afterAuthorization() {
    if (selected?.provider === 'bitbucket') {
      refreshAccount = authMethod === 'browser';
      // A previous account must not survive a new browser grant while metadata is loading.
      if (refreshAccount) selected = { ...selected, account: null };
      providers = providers.map((provider) => provider.provider === selected!.provider ? selected! : provider);
      move('workspace'); await loadWorkspaces(1);
    }
    else { move('repository'); await loadRepositories(1); }
  }

  async function loadWorkspaces(wantedPage: number) {
    const request = ++generation; busy = true; error.textContent = ''; render();
    try {
      if (refreshAccount) {
        const latest = await client.gitHostingProviders();
        if (!current(request)) return;
        const active = latest.find((provider) => provider.provider === 'bitbucket');
        if (!active) throw new Error();
        providers = latest; selected = active;
        authMethod = active.account?.authMethod ?? 'browser'; tokenPurpose = active.account?.tokenPurpose ?? 'existing'; refreshAccount = false;
      }
      const loaded = await client.gitHostingWorkspaces(wantedPage);
      if (!current(request)) return;
      workspaces = loaded.workspaces; workspaceNextPage = loaded.nextPage; workspacePage = wantedPage;
    } catch (cause) { if (current(request)) { workspaces = []; workspaceNextPage = null; error.textContent = message(cause); } }
    finally { if (current(request)) { busy = false; render(); } }
  }

  async function validateToken(input: HTMLInputElement) {
    if (busy || !input.value.trim()) return;
    const token = input.value.trim(); clearToken();
    const request = ++generation; busy = true; error.textContent = ''; render();
    try {
      const account = await client.gitHostingToken(token, tokenPurpose);
      if (!current(request)) return;
      if (selected) selected = { ...selected, account: { ...account, authMethod: 'token', tokenPurpose } };
      tokenUpgrade = false; await afterAuthorization();
    } catch (cause) { if (current(request)) { busy = false; error.textContent = message(cause); render(); } }
  }

  async function loadRepositories(wantedPage: number) {
    if (!selected) return;
    const request = ++generation; const provider = selected.provider;
    busy = true; error.textContent = ''; render();
    try {
      const loaded = await (provider === 'bitbucket' && workspace ? client.gitHostingRepositories(provider, search || undefined, wantedPage, workspace.id) : client.gitHostingRepositories(provider, search || undefined, wantedPage));
      if (!current(request)) return;
      repositories = loaded.repositories; nextPage = loaded.nextPage; page = wantedPage;
    } catch (cause) { if (current(request)) { repositories = []; nextPage = null; error.textContent = message(cause); } }
    finally { if (current(request)) { busy = false; render(); } }
  }

  async function review(repositoryId: string) {
    if (!selected) return;
    move('review'); busy = true; preview = null; connectUncertain = false; render();
    const request = generation;
    try {
      const checked = await client.gitConnectionPreview(projectId, selected.provider, repositoryId);
      if (!current(request)) return;
      preview = checked;
    } catch (cause) { if (current(request)) error.textContent = message(cause); }
    finally { if (current(request)) { busy = false; render(); title.focus(); } }
  }

  async function createRepository() {
    if (!selected || !name.trim() || busy || createUncertain) return;
    const request = ++generation; busy = true; error.textContent = ''; render();
    try {
      const created = await (selected.provider === 'bitbucket' && workspace ? client.gitHostingCreateRepository(selected.provider, name.trim(), workspace.id) : client.gitHostingCreateRepository(selected.provider, name.trim()));
      if (!current(request)) return;
      await review(created.id);
    } catch (cause) {
      if (!current(request)) return;
      createUncertain = true; busy = false; error.textContent = message(cause); render();
    }
  }

  async function connect() {
    if (!preview?.canPush || busy || connectUncertain) return;
    const request = ++generation; busy = true; error.textContent = ''; render();
    try {
      const connected = await client.gitConnectionConnect(projectId, preview.reviewId);
      // Refresh the originating page even if the person has closed this modal during upload.
      options.onConnected();
      if (!current(request)) return;
      success = connected; busy = false; move('success');
    } catch (cause) {
      if (!current(request)) return;
      connectUncertain = true; busy = false; error.textContent = message(cause); render();
    }
  }

  const externalLink = (href: string, label: string) => h('a', { class: 'cai-button', href, target: '_blank', rel: 'noopener noreferrer' }, icon('bx-link-external'), label); // i18n-ignore: external link attributes
  const instructions = (...items: string[]) => h('ol', { class: 'git-connect__instructions' }, ...items.map((item) => h('li', {}, item)));
  const splitGuide = (screenshot: BitbucketScreenshot, ...items: HTMLElement[]) => {
    el.classList.add('git-connect--guided');
    content.classList.add('git-connect__body--split');
    const guide = h('div', { class: 'git-connect__guide' }, ...items);
    content.append(guide, bitbucketScreenshot(screenshot));
    return guide;
  };

  function bitbucketProgress(): [number, number] {
    if (step === 'method') return [2, 7];
    if (authMethod === 'browser') return [step === 'auth' ? 3 : step === 'workspace' ? 4 : step === 'repository' ? 5 : step === 'create' ? 6 : 7, 7];
    const groups = bitbucketScopeGroups(tokenPurpose === 'create').length;
    const sequence: Step[] = ['provider', 'method', 'token-purpose', 'token-start', 'token-details', 'token-app', 'token-scope-entry',
      ...Array.from({ length: groups }, () => 'token-scopes' as const), 'token-review', 'token-paste', 'workspace', 'repository',
      ...(tokenPurpose === 'create' ? ['create' as const] : []), 'review'];
    const index = sequence.indexOf(step);
    return [index + 1 + (step === 'token-scopes' ? scopeGroup : 0), sequence.length];
  }

  function renderBitbucket(): boolean {
    if (selected?.provider !== 'bitbucket') return false;
    if (step === 'method') {
      title.textContent = m.gitconnect_bitbucket_method_title();
      content.append(note(m.gitconnect_bitbucket_method_note()));
      content.append(button(m.gitconnect_bitbucket_browser(), () => { authMethod = 'browser'; void startAuth(); }, true, !selected.configured));
      if (!selected.configured) content.append(note(m.gitconnect_bitbucket_browser_unavailable()));
      content.append(button(m.gitconnect_bitbucket_token(), () => { authMethod = 'token'; tokenUpgrade = false; move('token-purpose'); }));
      return true;
    }
    if (step === 'token-purpose') {
      title.textContent = m.gitconnect_bitbucket_token_purpose_title();
      content.append(note(tokenUpgrade ? m.gitconnect_bitbucket_token_upgrade() : m.gitconnect_bitbucket_token_purpose_note()));
      const choose = (purpose: 'existing' | 'create') => { tokenPurpose = purpose; scopeGroup = 0; move('token-start'); };
      content.append(button(m.gitconnect_bitbucket_token_existing(), () => choose('existing')),
        button(m.gitconnect_bitbucket_token_create(), () => choose('create')));
      return true;
    }
    if (step === 'auth') {
      title.textContent = m.gitconnect_auth_title({ provider: providerName(selected.provider) });
      const guide = splitGuide('oauth-approve');
      if (busy) guide.append(h('p', { role: 'status' }, m.gitconnect_loading()));
      else if (auth?.status === 'pending') {
        guide.append(instructions(m.gitconnect_bitbucket_browser_open(), m.gitconnect_bitbucket_browser_approve()));
        const uri = verificationLink(auth.verificationUri);
        if (uri) guide.append(externalLink(uri, m.gitconnect_open_browser()));
        guide.append(h('p', { class: 'git-connect__note', role: 'status' }, m.gitconnect_waiting()));
      } else {
        guide.append(h('p', { role: 'status' }, auth?.status === 'expired' ? m.gitconnect_bitbucket_browser_expired() : auth?.status === 'cancelled' ? m.gitconnect_auth_cancelled() : auth?.error || m.gitconnect_auth_failed()));
        actions.append(button(m.gitconnect_retry(), () => void startAuth(), true));
      }
      guide.append(button(m.gitconnect_bitbucket_token(), () => { cancelAuth(); authMethod = 'token'; move('token-purpose'); }));
      return true;
    }
    if (step === 'workspace') {
      title.textContent = m.gitconnect_bitbucket_workspace_title();
      content.append(note(m.gitconnect_bitbucket_workspace_note()));
      if (busy) content.append(h('p', { role: 'status' }, m.gitconnect_loading()));
      else {
        const list = h('div', { class: 'git-connect__repositories' });
        for (const item of workspaces) {
          const choose = button(item.name, () => { workspace = item; search = ''; move('repository'); void loadRepositories(1); });
          choose.classList.add('git-connect__repository'); choose.dataset.workspaceId = item.id; list.append(choose);
        }
        content.append(list);
        if (!workspaces.length && !error.textContent) content.append(note(m.gitconnect_bitbucket_workspace_empty()), note(m.gitconnect_bitbucket_workspace_help()), externalLink(BITBUCKET_WORKSPACE_ADMIN, m.gitconnect_bitbucket_workspace_admin()));
        const pages = h('div', { class: 'git-connect__pages' });
        if (workspacePage > 1) pages.append(button(m.gitconnect_previous(), () => void loadWorkspaces(workspacePage - 1)));
        if (workspaceNextPage !== null) pages.append(button(m.gitconnect_next(), () => void loadWorkspaces(workspaceNextPage!)));
        content.append(pages);
        if (!workspaces.length || error.textContent) actions.append(button(error.textContent ? m.gitconnect_retry() : m.gitconnect_bitbucket_workspace_reload(), () => void loadWorkspaces(1)));
      }
      return true;
    }
    if (!step.startsWith('token-')) return false;
    let image: BitbucketScreenshot = 'token-start';
    let items: string[] = [];
    let next: Step = 'token-details';
    if (step === 'token-start') {
      title.textContent = m.gitconnect_bitbucket_token_start_title();
      items = [m.gitconnect_bitbucket_token_start_open(), m.gitconnect_bitbucket_token_start_create()];
    } else if (step === 'token-details') {
      title.textContent = m.gitconnect_bitbucket_token_details_title(); image = 'token-details'; next = 'token-app';
      items = [m.gitconnect_bitbucket_token_details_name(), m.gitconnect_bitbucket_token_details_expiry()];
    } else if (step === 'token-app') {
      title.textContent = m.gitconnect_bitbucket_token_app_title(); image = 'token-app'; next = 'token-scope-entry';
      items = [m.gitconnect_bitbucket_token_app_next(), m.gitconnect_bitbucket_token_app_select()];
    } else if (step === 'token-scope-entry') {
      title.textContent = m.gitconnect_bitbucket_token_scope_entry_title(); image = 'token-scopes'; next = 'token-scopes';
      items = [m.gitconnect_bitbucket_token_scope_entry()];
    } else if (step === 'token-scopes') {
      title.textContent = m.gitconnect_bitbucket_token_scopes_title(); image = 'token-scopes'; next = 'token-review';
      items = bitbucketScopeGroups(tokenPurpose === 'create')[scopeGroup]!.map((scope) => m.gitconnect_bitbucket_token_scope({ scope }));
    } else if (step === 'token-review') {
      title.textContent = m.gitconnect_bitbucket_token_review_title(); image = tokenPurpose === 'create' ? 'token-review-create' : 'token-review'; next = 'token-paste';
      items = [m.gitconnect_bitbucket_token_review_next(), m.gitconnect_bitbucket_token_review_create()];
    } else {
      title.textContent = m.gitconnect_bitbucket_token_paste_title(); image = tokenPurpose === 'create' ? 'token-review-create' : 'token-review';
      items = [m.gitconnect_bitbucket_token_copy(), m.gitconnect_bitbucket_token_paste()];
    }
    const guide = splitGuide(image, instructions(...items));
    if (step === 'token-scopes') guide.append(note(m.gitconnect_bitbucket_token_scope_note()));
    guide.append(externalLink(BITBUCKET_TOKEN_SETTINGS, m.gitconnect_bitbucket_token_settings()));
    if (step === 'token-paste') {
      const input = h('input', { id: `${prefix}-token`, type: 'password', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', disabled: busy });
      const validate = button(busy ? m.gitconnect_bitbucket_token_validating() : m.gitconnect_bitbucket_token_validate(), () => void validateToken(input), true, true);
      input.addEventListener('input', () => { validate.disabled = busy || !input.value.trim(); });
      const form = h('form', { class: 'git-connect__token-form' }, h('label', { class: 'cai-field', for: input.id }, m.gitconnect_bitbucket_token_label(), input));
      form.addEventListener('submit', (event) => { event.preventDefault(); void validateToken(input); });
      guide.append(form, note(m.gitconnect_bitbucket_token_private()), note(m.gitconnect_bitbucket_token_activation())); actions.append(validate);
    } else actions.append(button(m.gitconnect_continue(), () => {
      if (step === 'token-scopes' && scopeGroup + 1 < bitbucketScopeGroups(tokenPurpose === 'create').length) { scopeGroup += 1; move('token-scopes'); }
      else { if (next === 'token-scopes') scopeGroup = 0; move(next); }
    }, true));
    return true;
  }

  function render() {
    if (closed) return;
    content.replaceChildren(); actions.replaceChildren();
    content.classList.remove('git-connect__body--split'); el.classList.remove('git-connect--guided');
    const number = step === 'provider' ? 1 : step === 'auth' ? 2 : step === 'repository' || step === 'create' ? 3 : 4;
    progress.textContent = m.gitconnect_step({ step: new Intl.NumberFormat(getLocale()).format(number) });
    if (selected?.provider === 'bitbucket') {
      const [stepNumber, total] = bitbucketProgress();
      const format = new Intl.NumberFormat(getLocale());
      progress.textContent = m.gitconnect_steps({ step: format.format(stepNumber), total: format.format(total) });
    }
    progress.hidden = step === 'success';
    el.dataset.step = step;
    if (step !== 'provider' && step !== 'success') actions.append(button(m.gitconnect_back(), back, false, busy && (step === 'create' || step === 'review')));
    const mutating = busy && (step === 'create' || (step === 'review' && preview !== null));
    actions.append(button(step === 'success' || mutating ? m.gitconnect_close() : m.gitconnect_cancel(), close));
    if (renderBitbucket()) return;
    if (step === 'provider') {
      title.textContent = m.gitconnect_provider_title(); content.append(note(m.gitconnect_provider_note()));
      if (busy) content.append(h('p', { role: 'status' }, m.gitconnect_loading()));
      else if (!providers.length) actions.prepend(button(m.gitconnect_retry(), () => void loadProviders()));
      for (const provider of providers) {
        const choose = button(providerName(provider.provider), () => {
          selected = provider;
          search = ''; repositories = []; nextPage = null; page = 1;
          if (provider.provider === 'bitbucket') {
            authMethod = provider.account?.authMethod ?? 'browser'; tokenPurpose = provider.account?.tokenPurpose ?? 'existing'; workspace = null; tokenUpgrade = false;
            if (provider.account) { move('workspace'); void loadWorkspaces(1); }
            else move('method');
          } else if (!provider.configured) move('auth');
          else if (provider.account) { move('repository'); void loadRepositories(1); }
          else void startAuth();
        });
        choose.classList.add('git-connect__provider');
        choose.prepend(providerIcon(provider.provider));
        content.append(choose);
      }
      return;
    }
    if (step === 'auth') {
      title.textContent = m.gitconnect_auth_title({ provider: providerName(selected!.provider) });
      if (!selected!.configured) { content.append(note(m.gitconnect_unconfigured({ provider: providerName(selected!.provider) }))); return; }
      if (busy) { content.append(h('p', { role: 'status' }, m.gitconnect_loading())); return; }
      if (!auth || auth.status !== 'pending') {
        const status = auth?.status;
        content.append(h('p', { role: 'status' }, status === 'expired' ? m.gitconnect_auth_expired() : status === 'cancelled' ? m.gitconnect_auth_cancelled() : auth?.error || m.gitconnect_auth_failed()));
        actions.append(button(m.gitconnect_retry(), () => void startAuth(), true)); return;
      }
      content.append(note(m.gitconnect_auth_note()));
      const code = h('code', { class: 'git-connect__code', 'aria-label': m.gitconnect_code(), tabindex: '0' }, auth.userCode ?? '');
      const copy = button(m.gitconnect_copy(), () => {
        if (!navigator.clipboard) { error.textContent = m.gitconnect_copy_failed(); return; }
        void navigator.clipboard.writeText(auth!.userCode ?? '').then(() => {
          if (copy.isConnected) copy.textContent = m.gitconnect_copied();
        }).catch(() => { if (copy.isConnected) error.textContent = m.gitconnect_copy_failed(); });
      });
      content.append(h('div', { class: 'git-connect__authorization' }, code, copy));
      const uri = verificationLink(auth.verificationUri);
      if (uri) {
        content.append(h('a', { class: 'cai-button cai-button--dark', href: uri, target: '_blank', rel: 'noopener noreferrer' }, icon('bx-link-external'), m.gitconnect_open_browser())); // i18n-ignore: external link attributes
      }
      content.append(h('p', { class: 'git-connect__note', role: 'status' }, m.gitconnect_waiting())); return;
    }
    if (step === 'repository') {
      title.textContent = m.gitconnect_repository_title(); content.append(note(m.gitconnect_repository_note()));
      if (selected?.provider === 'bitbucket' && workspace) content.append(note(m.gitconnect_bitbucket_workspace_selected({ workspace: workspace.name })));
      const account = h('div', { class: 'git-connect__account' });
      if (selected?.account) account.append(note(m.gitconnect_account({ login: selected.account.login })));
      account.append(button(m.gitconnect_sign_in_again(), () => { if (selected?.provider === 'bitbucket') move('method'); else void startAuth(); }, false, busy));
      content.append(account);
      const input = h('input', { type: 'search', value: search, placeholder: m.gitconnect_search(), 'aria-label': m.gitconnect_search(), disabled: busy });
      input.addEventListener('input', () => { search = input.value; });
      const form = h('form', { class: 'git-connect__search' }, input, h('button', { type: 'submit', class: 'cai-button', disabled: busy }, m.gitconnect_search_button()));
      form.addEventListener('submit', (event) => { event.preventDefault(); if (!busy) void loadRepositories(1); });
      content.append(form);
      if (busy) content.append(h('p', { role: 'status' }, m.gitconnect_loading()));
      else {
        const list = h('div', { class: 'git-connect__repositories' });
        for (const repo of repositories) {
          const item = button('', () => void review(repo.id));
          item.classList.add('git-connect__repository'); item.dataset.repositoryId = repo.id;
          item.append(h('span', {}, repo.fullName), h('small', {}, repo.private ? m.gitconnect_private() : m.gitconnect_public())); list.append(item);
        }
        content.append(list);
        if (!repositories.length) content.append(note(m.gitconnect_empty()));
        const pages = h('div', { class: 'git-connect__pages' });
        if (page > 1) pages.append(button(m.gitconnect_previous(), () => void loadRepositories(page - 1)));
        if (nextPage !== null) pages.append(button(m.gitconnect_next(), () => void loadRepositories(nextPage!)));
        content.append(pages);
      }
      actions.append(button(m.gitconnect_new(), () => {
        if (selected?.provider === 'bitbucket' && authMethod === 'token' && tokenPurpose === 'existing') { tokenUpgrade = true; move('token-purpose'); return; }
        name = ''; createUncertain = false; move('create');
      }, false, busy)); return;
    }
    if (step === 'create') {
      title.textContent = m.gitconnect_new_title(); content.append(note(selected?.provider === 'bitbucket' && workspace ? m.gitconnect_bitbucket_new_note({ workspace: workspace.name }) : m.gitconnect_new_note()));
      const input = h('input', { id: `${prefix}-name`, value: name, maxlength: '100', autocomplete: 'off', disabled: busy || createUncertain });
      const create = button(busy ? m.gitconnect_creating() : m.gitconnect_create(), () => void createRepository(), true, busy || createUncertain || !name.trim());
      input.addEventListener('input', () => { name = input.value; create.disabled = !name.trim(); });
      content.append(h('label', { class: 'cai-field', for: input.id }, m.gitconnect_name(), input));
      if (busy) content.append(note(m.gitconnect_operation_continues()));
      if (createUncertain) {
        content.append(note(m.gitconnect_create_uncertain()));
        actions.append(button(m.gitconnect_check_repositories(), () => { move('repository'); void loadRepositories(1); }));
      }
      actions.append(create); return;
    }
    if (step === 'review') {
      title.textContent = m.gitconnect_review_title();
      if (busy) content.append(h('p', { role: 'status' }, preview ? m.gitconnect_uploading() : m.gitconnect_loading()));
      if (!preview) return;
      if (busy) content.append(note(m.gitconnect_operation_continues()));
      content.append(note(m.gitconnect_review_note()));
      const fact = (label: string, value: string) => h('div', {}, h('dt', {}, label), h('dd', {}, value));
      content.append(h('dl', { class: 'git-connect__facts' },
        fact(m.gitconnect_review_repository(), preview.repository.fullName),
        fact(m.gitconnect_review_branch(), preview.branch),
        fact(m.gitconnect_review_remote(), preview.remoteName),
        fact(m.gitconnect_review_visibility(), preview.repository.private ? m.gitconnect_private() : m.gitconnect_public())));
      content.append(note(preview.existingRemote ? m.gitconnect_reuse() : m.gitconnect_preserve()));
      if (!preview.canPush) content.append(h('p', { role: 'status' }, preview.reason || m.gitconnect_blocked()));
      if (connectUncertain) {
        content.append(note(m.gitconnect_connect_uncertain()));
        actions.append(button(m.gitconnect_check_again(), () => void review(preview!.repositoryId)));
      }
      actions.append(button(busy ? m.gitconnect_uploading() : m.gitconnect_upload(), () => void connect(), true, busy || !preview.canPush || connectUncertain)); return;
    }
    title.textContent = m.gitconnect_success_title();
    content.append(h('p', { role: 'status' }, success?.pushed && success.upstream ? m.gitconnect_success_note({ upstream: success.upstream }) : m.gitconnect_success_no_push()));
  }

  el.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  el.addEventListener('close', close);
  document.body.append(el); el.showModal(); void loadProviders();
  return { el, close };
}
