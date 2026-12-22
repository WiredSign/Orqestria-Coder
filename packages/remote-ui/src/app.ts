/**
 * Shared E2EE Remote Control companion UI (`@orqestria/remote-ui`).
 * Runs identically in `orqestria.com/account/remote/devices/:id` and in the iOS/Android mobile app.
 */
import { getLocale, m, setLocale } from '@orqestria/i18n';
import { RemoteOrqestriaClient, type RemoteProjectSummary } from '@orqestria/remote-protocol';
import { readHashCredentials, type RemoteAppEntry, type RemoteClientLike, type RemoteHostAdapter } from './host.ts';
import type { PhoneStatus } from './phone/brand.ts';
import type { DesktopGroup } from './phone/desktopMenu.ts';
import { renderBoard, type BoardColumn } from './board.ts';
import { createBrowserView } from './phone/browserView.ts';
import { createPhoneNav } from './phone/nav.ts';
import { standalone } from './phone/pairInfo.ts';

export type RemoteTab = 'hub' | 'inbox' | 'board' | 'changes' | 'more' | 'devices';

export interface MountRemoteAppOptions {
  /** Relay path (orqestria.com, native app): the paired device. Not needed with a ready `client`. */
  deviceId?: string;
  deviceName: string;
  hintedPublicKey?: string | null;
  locale?: 'en' | 'hu' | 'de';
  /** Relay path only: ticket, key pinning and unlock. Not needed with a ready `client`. */
  adapter?: RemoteHostAdapter;
  /**
   * A ready client (the phone's direct, same-origin one): the ticket, relay and key steps are skipped.
   * When it offers `apps()` the app shows a "More" area with the running apps.
   */
  client?: RemoteClientLike;
  /** Look of the shell; defaults to the adapter's platform, or `web`. */
  platform?: 'web' | 'ios' | 'android' | 'phone';
  /** Extra content for the "More" area (the phone's devices, install guide and sign-out). */
  moreContent?: () => HTMLElement;
  /** The screen before the workspace (connecting, offline); the phone shows its brand screen (phone/brand.ts). */
  statusScreen?: (status: PhoneStatus) => HTMLElement;
  /** The desktop's pages for the phone's More sheet (phone/desktopMenu.ts). */
  desktopMenu?: { load(): Promise<DesktopGroup[]>; open(route: string, projectId: string): void };
  connectClient?: (params: {
    wsUrl: string;
    ticket: string;
    sid: string;
    expectedDevicePublicKey: string;
    psk?: string | null;
    locale: string;
  }) => Promise<RemoteClientLike>;
}

export interface RemoteAppHandle {
  destroy(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  ...children: Array<Node | string | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export async function mountRemoteApp(
  root: HTMLElement,
  options: MountRemoteAppOptions,
): Promise<RemoteAppHandle> {
  // A ready client follows the language of the page; the relay path keeps its explicit default.
  const locale = options.locale ?? (options.client ? getLocale() : 'en');
  if (options.locale || !options.client) {
    if (locale === 'en' || locale === 'hu' || locale === 'de') {
      setLocale(locale, { reload: false });
    }
  }
  const adapter = options.adapter;

  let destroyed = false;
  let client: RemoteClientLike | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  let activeTab: RemoteTab = 'hub';
  let projects: RemoteProjectSummary[] = [];
  let activeProjectId = '';
  let conversations: Array<Record<string, unknown>> = [];
  let activeConversationId = '';
  let messages: Array<Record<string, unknown>> = [];
  let tasks: Array<Record<string, unknown>> = [];
  let approvals: Array<Record<string, unknown>> = [];
  let boardCards: Array<Record<string, unknown>> = [];
  let boardColumn: BoardColumn | null = null;
  let changedFiles: Array<{ scope: string; status: string; path: string }> = [];
  let selectedDiff: { scope: string; path: string; patch: string } | null = null;
  let apps: RemoteAppEntry[] = [];
  let desktopGroups: DesktopGroup[] = [];
  let appsError = false;

  function parseChangedFiles(raw: unknown): Array<{ scope: string; status: string; path: string }> {
    const out: Array<{ scope: string; status: string; path: string }> = [];
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        const scope = typeof rec.scope === 'string' && rec.scope ? rec.scope : 'checkout'; // i18n-ignore: git scope id
        const files = Array.isArray(rec.files) ? (rec.files as Array<Record<string, unknown>>) : [];
        for (const f of files) {
          const p = String(f.path ?? '');
          if (p) out.push({ scope, status: String(f.status ?? ''), path: p });
        }
      }
      return out;
    }
    if (raw && typeof raw === 'object') {
      const files = Array.isArray((raw as Record<string, unknown>).files)
        ? ((raw as Record<string, unknown>).files as Array<Record<string, unknown>>)
        : [];
      for (const f of files) {
        const p = String(f.path ?? '');
        if (p) out.push({ scope: 'checkout', status: String(f.status ?? ''), path: p }); // i18n-ignore: git scope id
      }
    }
    return out;
  }

  const connectImpl =
    options.connectClient ??
    ((params) =>
      RemoteOrqestriaClient.connect({
        wsUrl: params.wsUrl,
        ticket: params.ticket,
        sid: params.sid,
        expectedDevicePublicKey: params.expectedDevicePublicKey,
        ...(params.psk ? { psk: params.psk } : {}),
        locale: params.locale,
      }));

  const shell = el('div', { class: 'rui-shell', 'data-platform': options.platform ?? adapter?.platform ?? 'web' });
  root.replaceChildren(shell);

  function closeConnection(): void {
    unsubscribeEvents?.();
    unsubscribeEvents = null;
    client?.close();
    client = null;
  }

  function renderBiometricGate(): void {
    const unlockBtn = el('button', { type: 'button', class: 'rui-btn rui-btn--primary rui-unlock-btn' }, m.remote_ui_unlock_biometric());
    unlockBtn.addEventListener('click', () => {
      void boot();
    });
    shell.replaceChildren(
      el('div', { class: 'rui-center-card' },
        el('h2', {}, options.deviceName),
        el('p', { class: 'rui-muted' }, m.remote_ui_e2ee_badge()),
        unlockBtn),
    );
  }

  function renderMissingKey(): void {
    const scanBtn = adapter?.scanPairingQr
      ? el('button', { type: 'button', class: 'rui-btn rui-btn--primary' }, m.remote_ui_scan_qr())
      : null;
    scanBtn?.addEventListener('click', () => {
      void (async () => {
        const scanned = await adapter!.scanPairingQr!();
        if (scanned) {
          try {
            const url = new URL(scanned);
            const creds = readHashCredentials(url.hash);
            if (creds.pk) {
              await adapter!.pinDevicePublicKey(options.deviceId ?? '', creds.pk, creds.psk);
              await boot();
            }
          } catch {
            // Invalid QR URL ignored
          }
        }
      })();
    });
    shell.replaceChildren(
      el('div', { class: 'rui-center-card' },
        el('h2', {}, options.deviceName),
        el('p', { class: 'rui-muted' }, m.remote_ui_companion_hint()),
        scanBtn),
    );
  }

  function renderOffline(detail?: string): void {
    if (options.statusScreen) {
      shell.replaceChildren(options.statusScreen({ kind: 'offline', ...(detail ? { detail } : {}), retry: () => void boot() }));
      return;
    }
    const retryBtn = el('button', { type: 'button', class: 'rui-btn rui-btn--primary' }, m.remote_ui_reconnect());
    retryBtn.addEventListener('click', () => void boot());
    shell.replaceChildren(
      el('div', { class: 'rui-center-card' },
        el('h2', {}, options.deviceName),
        el('p', { class: 'rui-muted' }, detail || m.remote_ui_offline()),
        retryBtn),
    );
  }

  async function refreshActiveConversation(): Promise<void> {
    if (!client || !activeConversationId) {
      messages = [];
      tasks = [];
      return;
    }
    const detail = await client.conversation(activeConversationId);
    messages = Array.isArray(detail.messages) ? (detail.messages as Array<Record<string, unknown>>) : [];
    tasks = Array.isArray(detail.tasks) ? (detail.tasks as Array<Record<string, unknown>>) : [];
  }

  async function loadProjectData(projectId: string): Promise<void> {
    if (!client || !projectId) return;
    unsubscribeEvents?.();
    activeProjectId = projectId;
    selectedDiff = null;

    const [convs, apprs, brd, git] = await Promise.all([
      client.conversations(projectId).catch(() => []),
      client.approvals(projectId, 'pending').catch(() => []),
      client.board(projectId).catch(() => ({ lastEventId: 0, cards: [] })),
      client.gitChanges(projectId).catch(() => ({ files: [] })),
    ]);

    conversations = convs;
    approvals = apprs;
    boardCards = Array.isArray(brd.cards) ? (brd.cards as Array<Record<string, unknown>>) : [];
    changedFiles = parseChangedFiles(git);

    if (!activeConversationId || !conversations.some((c) => String(c.id) === activeConversationId)) {
      activeConversationId = conversations[0] ? String(conversations[0].id) : '';
    }
    await refreshActiveConversation();

    const lastEventId = typeof brd.lastEventId === 'number' ? brd.lastEventId : 0;
    unsubscribeEvents = client.subscribeProjectEvents(
      projectId,
      lastEventId,
      () => {
        void refreshActiveTab();
      },
      () => {
        if (!destroyed) renderOffline();
      },
    );
  }

  /** The "More" area exists only for a ready client that has apps or extra content. */
  const hasMore = Boolean(options.client && (options.client.apps || options.moreContent));
  let moreEl: HTMLElement | null = null;
  /** The phone's frame (Legal's mobile frame): header, floating bar and sheets; other shells keep the tab row. */
  const phoneNav = (options.platform ?? adapter?.platform) === 'phone'
    ? createPhoneNav({
      area: (area) => {
        activeTab = area;
        void refreshActiveTab();
      },
      newChat: () => {
        activeTab = 'hub';
        activeConversationId = '';
        messages = [];
        drawWorkspace();
        shell.querySelector<HTMLTextAreaElement>('.rui-composer textarea')?.focus(); // i18n-ignore: CSS selector
      },
      project: (id) => {
        void loadProjectData(id).then(() => drawWorkspace());
      },
      desktop: (route) => options.desktopMenu?.open(route, activeProjectId),
    })
    : null;
  /** The agents' live browsers, to look at only (phone/browserView.ts); it floats under the header. */
  const browserSource = options.client;
  const browserView = phoneNav && browserSource?.browserSessions && browserSource.browserPreview
    ? createBrowserView({ browserSessions: () => browserSource.browserSessions!(), browserPreview: (id) => browserSource.browserPreview!(id) })
    : null;
  if (phoneNav && browserView) phoneNav.layer.insertBefore(browserView.el, phoneNav.layer.lastElementChild);
  if (phoneNav && options.desktopMenu) {
    void options.desktopMenu.load().then((groups) => {
      desktopGroups = groups;
      // Redraw only a workspace that is already on screen.
      if (groups.length && phoneNav.head.isConnected) drawWorkspace();
    });
  }

  async function loadApps(): Promise<void> {
    if (!client?.apps) return;
    try {
      apps = await client.apps();
      appsError = false;
    } catch {
      appsError = true;
    }
  }

  /** The app opens on its own subdomain; the window is opened first so the tap still counts on iOS. */
  function openApp(entry: RemoteAppEntry, button: HTMLButtonElement, note: HTMLElement): void {
    if (!client?.openApp) return;
    button.disabled = true;
    note.hidden = true;
    const target = standalone() ? null : window.open('', '_blank');
    if (target) target.opener = null;
    void client
      .openApp(entry.id)
      .then((url) => {
        if (target) target.location.href = url;
        else window.location.href = url;
      })
      .catch(() => {
        target?.close();
        note.textContent = m.phone_apps_open_failed();
        note.hidden = false;
      })
      .finally(() => {
        button.disabled = false;
      });
  }

  function renderMorePane(): HTMLElement {
    const wrap = el('div', { class: 'rui-stack' });
    // On the phone, running apps and My devices are two areas of their own (More › tiles).
    const showApps = !phoneNav || activeTab === 'more';
    const showExtra = !phoneNav || activeTab === 'devices';
    if (client?.apps && showApps) {
      const list = el('div', { class: 'rui-stack', 'data-apps': true });
      if (appsError) list.append(el('p', { class: 'rui-muted' }, m.phone_unreachable()));
      else if (apps.length === 0) list.append(el('p', { class: 'rui-muted' }, m.phone_apps_empty()));
      for (const entry of apps) {
        const open = el('button', { type: 'button', class: 'rui-btn rui-btn--primary', 'data-app': entry.id }, m.phone_apps_open());
        const note = el('p', { class: 'rui-muted', role: 'alert', hidden: true });
        open.addEventListener('click', () => openApp(entry, open, note));
        list.append(
          el('article', { class: 'rui-card rui-card--row' },
            el('div', {},
              el('h3', {}, entry.label || entry.projectName),
              entry.label && entry.label !== entry.projectName ? el('p', { class: 'rui-muted' }, entry.projectName) : null,
              note),
            open),
        );
      }
      wrap.append(el('h2', { class: 'rui-section-title' }, m.phone_apps_title()), list);
    }
    if (options.moreContent && showExtra) {
      moreEl ??= options.moreContent();
      wrap.append(moreEl);
    }
    return el('section', { class: 'rui-pane' }, wrap);
  }

  async function refreshActiveTab(): Promise<void> {
    if (!client || !activeProjectId || destroyed) return;
    if (activeTab === 'hub') {
      conversations = await client.conversations(activeProjectId).catch(() => conversations);
      await refreshActiveConversation();
    } else if (activeTab === 'inbox') {
      approvals = await client.approvals(activeProjectId, 'pending').catch(() => approvals);
      await refreshActiveConversation();
    } else if (activeTab === 'board') {
      const brd = await client.board(activeProjectId).catch(() => ({ cards: boardCards }));
      boardCards = Array.isArray(brd.cards) ? (brd.cards as Array<Record<string, unknown>>) : [];
    } else if (activeTab === 'changes') {
      const git = await client.gitChanges(activeProjectId).catch(() => null);
      if (git !== null) changedFiles = parseChangedFiles(git);
    } else if (activeTab === 'more') {
      await loadApps();
    }
    // 'devices': My devices loads itself.
    drawWorkspace();
  }

  function renderHubPane(): HTMLElement {
    const convList = el('div', { class: 'rui-conv-strip' });
    const newChatBtn = el('button', { type: 'button', class: 'rui-chip' }, m.remote_ui_new_chat());
    newChatBtn.addEventListener('click', () => {
      activeConversationId = '';
      messages = [];
      drawWorkspace();
    });
    convList.append(newChatBtn);
    for (const conv of conversations) {
      const id = String(conv.id ?? '');
      const btn = el(
        'button',
        { type: 'button', 'data-conversation': id, class: `rui-chip${id === activeConversationId ? ' is-active' : ''}` }, // i18n-ignore: CSS class
        String(conv.title ?? id),
      );
      btn.addEventListener('click', () => {
        activeConversationId = id;
        void refreshActiveConversation().then(() => drawWorkspace());
      });
      convList.append(btn);
    }

    const feed = el('div', { class: 'rui-messages' });
    for (const msg of messages) {
      const role = String(msg.role ?? 'assistant') === 'user' ? 'user' : 'assistant'; // i18n-ignore: message role enum
      const text = String(msg.content ?? msg.text ?? '');
      // A reply carries the team's mark on the phone (Legal's chat); the person's own message does not.
      const avatar = role === 'assistant' && phoneNav
        ? el('img', { class: 'rui-msg-row__avatar', src: '/remote/splash.png', width: '30', height: '30', alt: '' })
        : null;
      feed.append(el('div', { class: `rui-msg-row rui-msg-row--${role}` }, avatar, el('article', { class: `rui-msg rui-msg--${role}` }, text))); // i18n-ignore: CSS class
    }
    if (messages.length === 0) {
      feed.append(el('div', { class: 'rui-chat-empty' },
        phoneNav ? el('img', { class: 'rui-chat-empty__mark', src: '/remote/splash.png', width: '64', height: '64', alt: '' }) : null,
        el('h2', {}, m.phone_chat_empty_title()),
        el('p', { class: 'rui-muted' }, m.phone_chat_empty_hint())));
    }

    const textarea = el('textarea', {
      rows: '1',
      placeholder: m.remote_ui_message_placeholder(),
      'aria-label': m.remote_ui_message_placeholder(),
    });
    const sendBtn = el('button', { type: 'submit', class: 'rui-send', 'aria-label': m.remote_ui_send(), title: m.remote_ui_send() });
    sendBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>'; // i18n-ignore: icon markup
    // The send button wakes up once there is something to send; the box grows with the text.
    const sync = () => {
      sendBtn.classList.toggle('is-active', textarea.value.trim().length > 0);
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
    };
    textarea.addEventListener('input', sync);
    textarea.addEventListener('focus', () => form.classList.add('is-focused'));
    textarea.addEventListener('blur', () => form.classList.remove('is-focused'));
    const form = el('form', { class: 'rui-composer' }, textarea, el('div', { class: 'rui-composer__bar' }, sendBtn));
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const text = textarea.value.trim();
      if (!text || !client || !activeProjectId) return;
      sendBtn.disabled = true;
      void client
        .sendChatMessage(activeProjectId, {
          ...(activeConversationId ? { conversationId: activeConversationId } : {}),
          message: text,
        })
        .then(async (res) => {
          textarea.value = '';
          sync();
          const conv = res.conversation as Record<string, unknown> | undefined;
          if (conv?.id) activeConversationId = String(conv.id);
          if (Array.isArray(res.messages)) {
            messages = res.messages as Array<Record<string, unknown>>;
          } else {
            await refreshActiveConversation();
          }
          drawWorkspace();
        })
        .finally(() => {
          sendBtn.disabled = false;
        });
    });

    return el('section', { class: 'rui-pane rui-pane--hub' }, convList, feed, form);
  }

  function renderInboxPane(): HTMLElement {
    const list = el('div', { class: 'rui-stack' });
    const waitingTasks = tasks.filter((t) => t.status === 'waiting' || t.status === 'blocked'); // i18n-ignore: protocol status

    if (approvals.length === 0 && waitingTasks.length === 0) {
      list.append(el('p', { class: 'rui-muted' }, m.remote_ui_inbox_empty()));
      return el('section', { class: 'rui-pane' }, list);
    }

    for (const appr of approvals) {
      const id = String(appr.id ?? '');
      const reasonInput = el('input', {
        type: 'text',
        class: 'rui-input',
        placeholder: m.remote_ui_reason_placeholder(),
      });
      const approveBtn = el('button', { type: 'button', class: 'rui-btn rui-btn--primary rui-approve-btn' }, m.remote_ui_approve());
      const changesBtn = el('button', { type: 'button', class: 'rui-btn' }, m.remote_ui_request_changes());

      approveBtn.addEventListener('click', () => {
        if (!client) return;
        void client.decideApproval(id, 'approve', reasonInput.value.trim() || undefined).then(() => refreshActiveTab());
      });
      changesBtn.addEventListener('click', () => {
        if (!client) return;
        void client
          .decideApproval(id, 'request_changes', reasonInput.value.trim() || undefined)
          .then(() => refreshActiveTab());
      });

      const linkedCard = boardCards.find((c) => c.pendingApprovalId === id);
      const heading = appr.title
        ? String(appr.title)
        : linkedCard?.title
          ? `${String(linkedCard.title)}${appr.phase ? ` · ${String(appr.phase)}` : ''}` // i18n-ignore: separator
          : String(appr.phase ?? id);
      list.append(
        el('article', { class: 'rui-card' },
          el('h3', {}, heading),
          appr.summary ? el('p', { class: 'rui-muted' }, String(appr.summary)) : null,
          reasonInput,
          el('div', { class: 'rui-actions' }, approveBtn, changesBtn)),
      );
    }

    for (const task of waitingTasks) {
      const taskId = String(task.id ?? '');
      const answerInput = el('input', {
        type: 'text',
        class: 'rui-input',
        placeholder: m.remote_ui_answer_placeholder(),
      });
      const sendAnswerBtn = el('button', { type: 'button', class: 'rui-btn rui-btn--primary' }, m.remote_ui_answer_send());
      sendAnswerBtn.addEventListener('click', () => {
        if (!client || !answerInput.value.trim()) return;
        void client.unblockChatTask(taskId, { instruction: answerInput.value.trim() }).then(() => refreshActiveTab());
      });
      list.append(
        el('article', { class: 'rui-card' },
          el('h3', {}, String(task.title ?? taskId)),
          el('div', { class: 'rui-actions' }, answerInput, sendAnswerBtn)),
      );
    }

    return el('section', { class: 'rui-pane' }, list);
  }

  function renderBoardPane(): HTMLElement {
    if (boardCards.length === 0) {
      return el('section', { class: 'rui-pane' }, el('div', { class: 'rui-stack' }, el('p', { class: 'rui-muted' }, m.remote_ui_board_empty())));
    }
    const open = options.desktopMenu;
    return renderBoard(boardCards, {
      selected: boardColumn,
      onSelect: (column) => { boardColumn = column; },
      open: open ? (id) => open.open(`/board/item/${encodeURIComponent(id)}`, activeProjectId) : null,
    });
  }

  function renderChangesPane(): HTMLElement {
    const wrap = el('div', { class: 'rui-stack' });
    if (changedFiles.length === 0) {
      wrap.append(el('p', { class: 'rui-muted' }, m.remote_ui_changes_empty()));
      return el('section', { class: 'rui-pane' }, wrap);
    }
    const filesBox = el('div', { class: 'rui-files' });
    for (const f of changedFiles) {
      const isSelected = selectedDiff?.scope === f.scope && selectedDiff?.path === f.path;
      const btn = el(
        'button',
        { type: 'button', class: `rui-file-btn${isSelected ? ' is-active' : ''}` }, // i18n-ignore: CSS class
        el('code', {}, f.status.trim() || 'M'), // i18n-ignore: git porcelain code
        el('span', {}, f.path),
      );
      btn.addEventListener('click', () => {
        if (!client || !activeProjectId) return;
        void client.gitChangesDiff(activeProjectId, f.scope, f.path).then((diff) => {
          selectedDiff = { scope: f.scope, path: f.path, patch: String(diff.patch ?? '') };
          drawWorkspace();
        });
      });
      filesBox.append(btn);
    }
    wrap.append(filesBox);
    if (selectedDiff) {
      wrap.append(el('pre', { class: 'rui-diff' }, selectedDiff.patch));
    }
    return el('section', { class: 'rui-pane' }, wrap);
  }

  function drawWorkspace(): void {
    if (!client || destroyed) return;
    if (phoneNav) {
      phoneNav.update({
        area: activeTab,
        counts: { inbox: approvals.length, board: boardCards.length, changes: changedFiles.length, apps: apps.length },
        projects: projects.map((p) => ({ id: p.id, name: p.name })),
        projectId: activeProjectId,
        hasApps: Boolean(client.apps),
        hasDevices: Boolean(options.moreContent),
        desktop: desktopGroups,
      });
      shell.replaceChildren(phoneNav.head, renderActivePane(), phoneNav.layer);
      return;
    }

    const projectSelect = el('select', { class: 'rui-select', 'aria-label': m.remote_ui_project_label() });
    for (const p of projects) {
      const opt = el('option', { value: p.id }, p.name);
      if (p.id === activeProjectId) opt.selected = true;
      projectSelect.append(opt);
    }
    projectSelect.addEventListener('change', () => {
      void loadProjectData(projectSelect.value).then(() => drawWorkspace());
    });

    const header = el('header', { class: 'rui-header' },
      el('div', { class: 'rui-header__device' },
        el('strong', {}, options.deviceName),
        client.fingerprint
          ? el('span', { class: 'rui-e2ee-pill' }, `${m.remote_ui_e2ee_badge()} · ${client.fingerprint}`) // i18n-ignore: separator
          : null),
      projectSelect);

    const tabs: Array<[RemoteTab, string, number]> = [
      ['hub', m.remote_ui_tab_hub(), 0],
      ['inbox', m.remote_ui_tab_inbox(), approvals.length],
      ['board', m.remote_ui_tab_board(), boardCards.length],
      ['changes', m.remote_ui_tab_changes(), changedFiles.length],
      ...(hasMore ? [['more', m.phone_tab_more(), apps.length] as [RemoteTab, string, number]] : []),
    ];

    const nav = el('nav', { class: 'rui-tabs', 'aria-label': m.remote_ui_title() });
    for (const [id, label, count] of tabs) {
      const btn = el(
        'button',
        {
          type: 'button',
          'data-tab': id,
          class: `rui-tab${activeTab === id ? ' is-active' : ''}`, // i18n-ignore: CSS class
        },
        label,
        count > 0 ? el('span', { class: 'rui-tab__count' }, String(count)) : null,
      );
      btn.addEventListener('click', () => {
        activeTab = id;
        void refreshActiveTab();
      });
      nav.append(btn);
    }

    shell.replaceChildren(header, renderActivePane(), nav);
  }

  function renderActivePane(): HTMLElement {
    return activeTab === 'hub'
      ? renderHubPane()
      : activeTab === 'inbox'
        ? renderInboxPane()
        : activeTab === 'board'
          ? renderBoardPane()
          : activeTab === 'more' || activeTab === 'devices'
            ? renderMorePane()
            : renderChangesPane();
  }

  async function loadWorkspace(): Promise<void> {
    if (!client) return;
    projects = await client.projects();
    if (projects[0]) {
      await loadProjectData(projects[0].id);
    }
    await loadApps();
    drawWorkspace();
  }

  /** A ready (direct) client: no ticket, relay or key steps. */
  async function bootDirect(ready: RemoteClientLike): Promise<void> {
    shell.replaceChildren(options.statusScreen?.({ kind: 'connecting' }) ?? el('div', { class: 'rui-center-card' },
      el('h2', {}, options.deviceName),
      el('p', { class: 'rui-muted' }, m.remote_ui_connecting())));
    client = ready;
    try {
      await loadWorkspace();
      if (!destroyed) browserView?.start();
    } catch (err) {
      if (destroyed) return;
      renderOffline((err as { code?: string })?.code === 'unreachable' ? m.phone_unreachable() : undefined); // i18n-ignore: protocol code
    }
  }

  async function boot(): Promise<void> {
    if (destroyed) return;
    closeConnection();
    if (options.client) {
      await bootDirect(options.client);
      return;
    }
    const relay = options.adapter;
    const deviceId = options.deviceId;
    if (!relay || deviceId === undefined) {
      renderOffline();
      return;
    }

    const unlocked = await relay.unlockSession();
    if (!unlocked) {
      renderBiometricGate();
      return;
    }

    shell.replaceChildren(
      el('div', { class: 'rui-center-card' },
        el('h2', {}, options.deviceName),
        el('p', { class: 'rui-muted' }, m.remote_ui_connecting())),
    );

    try {
      const ticket = await relay.fetchRelayTicket(deviceId);
      const resolvedKey = await relay.resolveDevicePublicKey(
        deviceId,
        options.hintedPublicKey ?? ticket.devicePublicKey ?? null,
      );
      if (!resolvedKey || resolvedKey.keyChanged) {
        renderMissingKey();
        return;
      }

      let activeTicket = ticket;
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        if (destroyed) return;
        try {
          if (attempt > 0) {
            await new Promise((r) => setTimeout(r, 900));
            if (destroyed) return;
            activeTicket = await relay.fetchRelayTicket(deviceId);
          }
          client = await connectImpl({
            wsUrl: activeTicket.wsUrl,
            ticket: activeTicket.ticket,
            sid: activeTicket.sid,
            expectedDevicePublicKey: resolvedKey.publicKey,
            ...(resolvedKey.psk ? { psk: resolvedKey.psk } : {}),
            locale,
          });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if ((err as { code?: string })?.code === 'invalid_pairing_key') {
            renderMissingKey();
            return;
          }
        }
      }
      if (!client) throw lastErr ?? new Error('device_offline'); // i18n-ignore: internal retry sentinel

      await loadWorkspace();
    } catch {
      renderOffline();
    }
  }

  await boot();

  return {
    destroy() {
      destroyed = true;
      browserView?.stop();
      closeConnection();
      root.replaceChildren();
    },
  };
}
