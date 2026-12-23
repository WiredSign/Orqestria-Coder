/**
 * Settings › Remote › Phone access (packages/server/src/remote/phone/access.ts), on the Orqestria Legal model:
 * one switch, then "Add a phone" shows a QR code; the phone shows a 6-digit code, the person compares it here
 * and accepts; the phone finishes with Face ID or a fingerprint. Paired phones are listed with Remove.
 */
import { getLocale, m } from '@orqestria/i18n';
import { mountDiscussion } from '../../remote-ui/src/phone/workspace';
import type { OrqestriaClient, PhonePairingState, PhoneView, TeamMember } from '../src/client/api';
import { h, icon } from '../src/dom';
import { errorMessage } from './mcpClis';
import { planPrice } from './planBadge';

const POLL_MS = 2500;

function formatMoment(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function statusCopy(view: PhoneView): { text: string; pillClass: string } {
  if (!view.enabled) return { text: m.remote_phone_status_off(), pillClass: 'kb-pill kb-pill--gray' };
  if (view.state === 'ready') return { text: m.remote_phone_status_ready(), pillClass: 'kb-pill kb-pill--green' };
  if (view.state === 'error') {
    // A plan that is not there is no fault: it does not look like one.
    if (view.error === 'licence_ineligible') return { text: m.remote_phone_status_licence(), pillClass: 'kb-pill kb-pill--gray' };
    return { text: m.remote_phone_status_error(), pillClass: 'kb-pill kb-pill--red' };
  }
  return { text: m.remote_phone_status_preparing(), pillClass: 'kb-pill kb-pill--blue' };
}

function deviceDetails(info: PhonePairingState['info']): HTMLElement | null {
  if (!info) return null;
  const parts = [info.device, info.os, info.browser].filter((p): p is string => !!p);
  const place = info.peer ? [info.peer.city, info.peer.country].filter(Boolean).join(', ') : '';
  const lines = [parts.join(' · '), place].filter(Boolean);
  return lines.length ? h('p', { class: 'dash-muted rm-phone-details' }, lines.join(' — ')) : null; // i18n-ignore: separators
}

/** `openPlans` shows the plans and the activation code; it calls back once a plan is active. */
export function renderPhoneCard(client: OrqestriaClient, initial: PhoneView, openPlans?: (after: () => void) => void): HTMLElement {
  let view = initial;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The pairing shown, while adding a phone. */
  let discussion: ReturnType<typeof mountDiscussion> | undefined;
  let pairing: { invite?: { name: string; ids: string[] }; id: string; url: string; qrSvg: string; expiresAt: string; state: PhonePairingState | null } | null = null;

  const enableSwitch = h('input', { type: 'checkbox', role: 'switch', class: 'int-switch', 'aria-label': m.remote_phone_title() });
  const statusPill = h('span', { class: 'kb-pill' });
  const errorBox = h('p', { class: 'cai-error', role: 'alert' });
  const liveBox = h('p', { class: 'dash-muted rm-live', 'aria-live': 'polite' });
  const body = h('div', { class: 'rm-phone-body' });
  const card = h('section', { class: 'int-card rm-card rm-phone-card' },
    h('div', { class: 'rm-row' },
      h('div', { class: 'rm-row__copy' },
        h('div', { class: 'rm-title-line' }, h('h2', { class: 'rm-row__title' }, m.remote_phone_title()), statusPill),
        h('p', { class: 'dash-muted rm-row__hint' }, m.remote_phone_hint())),
      enableSwitch),
    errorBox, liveBox, body,
    h('p', { class: 'dash-muted rm-e2ee-note' }, icon('bx-lock-alt'), ' ', m.remote_phone_e2ee_note()));

  // The host keeps its own records, including after sharing is disabled or the plan expires.
  if (initial.historyProjects?.length) {
    const project = h('select', { 'aria-label': m.remote_team_history_project() },
      ...initial.historyProjects.map(p => h('option', { value: p.id }, p.name)));
    const save = h('button', { type: 'button', class: 'cai-button cai-button--small' }, m.remote_team_export());
    save.addEventListener('click', async () => {
      if (save.disabled || !project.value) return;
      project.disabled = save.disabled = true;
      errorBox.textContent = '';
      try {
        const history = await client.teamHistory(project.value);
        const url = URL.createObjectURL(new Blob([JSON.stringify(history, null, 2)], { type: 'application/json' }));
        const link = h('a', { href: url, download: `team-${history.projectId}.json`, hidden: true });
        document.body.append(link);
        try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
      } catch (e) {
        errorBox.textContent = errorMessage(e);
      } finally {
        project.disabled = save.disabled = false;
      }
    });
    card.append(h('div', { class: 'kb-actions' }, project, save));
  }

  const stop = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  const schedule = () => {
    stop();
    if (!card.isConnected) return;
    const preparing = view.enabled && view.state === 'preparing';
    const waiting = pairing !== null && !['done', 'rejected', 'expired'].includes(pairing.state?.state ?? 'waiting');
    if (!preparing && !waiting) return;
    timer = setTimeout(() => void refresh(), POLL_MS);
  };

  async function refresh(): Promise<void> {
    timer = null;
    if (busy || !card.isConnected) return;
    try {
      if (pairing) {
        const st = await client.phonePairing(pairing.id);
        // Polling must not interrupt editing the name.
        const same = pairing.state?.state === st.state;
        pairing.state = st;
        if (st.state === 'done') view = await client.phone();
        if (!same) draw();
      } else {
        view = await client.phone();
        draw();
      }
    } catch {
      /* the next poll tries again */
    }
    schedule();
  }

  async function run(action: () => Promise<unknown>, announcement?: string): Promise<void> {
    stop();
    busy = true;
    errorBox.textContent = '';
    liveBox.textContent = '';
    draw();
    try {
      await action();
      if (announcement) liveBox.textContent = announcement;
    } catch (err) {
      errorBox.textContent = errorMessage(err);
    } finally {
      busy = false;
      draw();
    }
  }

  function pairingPanel(): HTMLElement {
    const p = pairing!;
    const st = p.state;
    const panel = h('div', { class: 'rm-phone-pairing' });
    if (p.invite) panel.append(h('strong', {}, m.remote_team_inviting({ name: p.invite.name })), h('p', {}, m.remote_team_instructions()));
    const close = h('button', { type: 'button', class: 'cai-button' }, m.remote_phone_close());
    close.addEventListener('click', () => { pairing = null; draw(); });
    if (!st || st.state === 'waiting') {
      const img = h('img', { class: 'rm-phone-qr', alt: m.remote_phone_qr_alt(), src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(p.qrSvg), width: 220, height: 220 });
      // The same link pairs another computer: its browser finishes with Touch ID, Windows Hello or a phone.
      const link = h('input', { class: 'rm-name-input rm-phone-link', type: 'text', value: p.url, readOnly: true, 'aria-label': m.remote_phone_link_label() });
      link.addEventListener('focus', () => link.select());
      const copy = h('button', { type: 'button', class: 'cai-button' }, icon('bx-copy'), ' ', m.remote_phone_copy_link());
      copy.addEventListener('click', () => {
        void navigator.clipboard?.writeText(p.url).then(() => { liveBox.textContent = m.remote_phone_link_copied(); }, () => undefined);
      });
      panel.append(img, h('p', {}, m.remote_phone_scan()),
        h('p', { class: 'dash-muted' }, m.remote_phone_link_hint()),
        h('div', { class: 'rm-phone-link-row' }, link, copy),
        h('p', { class: 'dash-muted' }, m.remote_phone_expires({ time: formatMoment(p.expiresAt) })),
        h('div', { class: 'kb-actions' }, close));
    } else if (st.state === 'claimed' && st.comparisonCode && /^\d{6}$/.test(st.comparisonCode)) {
      const code = st.comparisonCode;
      const name = h('input', { class: 'rm-name-input', type: 'text', value: st.deviceName ?? '', maxLength: 80, autocomplete: 'off', 'aria-label': m.remote_phone_device_name() });
      if (p.invite) { name.value = p.invite.name; name.readOnly = true; }
      const no = h('button', { type: 'button', class: 'cai-button' }, m.remote_phone_reject());
      const yes = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.remote_phone_accept());
      const valid = () => { yes.disabled = busy || !name.value.trim(); };
      name.addEventListener('input', valid);
      valid();
      const decide = (accept: boolean) => void run(async () => {
        view = await client.decidePhonePairing(p.id, accept ? { accept, name: name.value.trim(), comparisonCode: code } : { accept });
        p.state = { ...st, state: accept ? 'confirmed' : 'rejected' };
      });
      no.addEventListener('click', () => decide(false));
      yes.addEventListener('click', () => decide(true));
      panel.append(
        h('p', { class: 'rm-phone-question' }, icon('bx-mobile'), ' ', m.remote_phone_question()),
        h('p', { class: 'rm-phone-code', dir: 'ltr' }, `${code.slice(0, 3)} ${code.slice(3)}`), // i18n-ignore: digits
        h('p', { class: 'dash-muted' }, m.remote_phone_question_hint()),
        h('label', { class: 'rm-field-label' }, m.remote_phone_device_name(), name),
        ...[deviceDetails(st.info)].filter((x): x is HTMLElement => x !== null),
        h('div', { class: 'kb-actions' }, no, yes));
    } else if (st.state === 'confirmed' || st.state === 'claimed') {
      panel.append(h('p', {}, m.remote_phone_waiting_phone()), h('div', { class: 'kb-actions' }, close));
    } else if (st.state === 'done') {
      panel.append(h('p', { class: 'rm-phone-success', role: 'status' }, icon('bx-check-circle'), ' ', m.remote_phone_done({ name: st.deviceName ?? '' })),
        h('p', { class: 'dash-muted' }, m.remote_phone_install_hint()), h('div', { class: 'kb-actions' }, close));
    } else {
      const again = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.remote_phone_again());
      again.addEventListener('click', () => void startPairing(p.invite));
      panel.append(h('p', { role: 'alert' }, st.state === 'rejected' ? m.remote_phone_rejected() : m.remote_phone_expired()),
        h('div', { class: 'kb-actions' }, close, again));
    }
    return panel;
  }

  function startPairing(invite?: { name: string; ids: string[] }): Promise<void> {
    return run(async () => {
      const p = invite ? await client.teamInvite(invite.name, invite.ids) : await client.createPhonePairing();
      pairing = { invite, id: p.id, url: p.url, qrSvg: p.qrSvg, expiresAt: p.expiresAt, state: null };
    });
  }

  function devicesList(): HTMLElement {
    const list = h('div', { class: 'rm-phone-devices' }, h('h3', { class: 'rm-row__title' }, m.remote_phone_devices_title()));
    if (!view.devices.length) {
      list.append(h('p', { class: 'dash-muted' }, m.remote_phone_devices_empty()));
      return list;
    }
    const ul = h('ul', { class: 'rm-session-items' });
    for (const d of view.devices) {
      const remove = h('button', { type: 'button', class: 'cai-button', 'aria-label': m.remote_phone_remove_named({ name: d.name }) }, m.remote_phone_remove());
      remove.disabled = busy;
      remove.addEventListener('click', () => void run(async () => { view = await client.removePhone(d.id); }, m.remote_phone_removed()));
      ul.append(h('li', { class: 'rm-session-item' },
        h('span', { class: 'rm-session-item__name' }, icon('bx-mobile-alt'), ' ', d.name),
        h('span', { class: 'dash-muted' }, d.lastUsedAt ? m.remote_phone_last_used({ time: formatMoment(d.lastUsedAt) }) : m.remote_phone_never_used()),
        remove));
    }
    list.append(ul);
    if (view.devices.length > 1) {
      const all = h('button', { type: 'button', class: 'cai-button' }, m.remote_phone_remove_all());
      all.disabled = busy;
      all.addEventListener('click', () => void run(async () => { view = await client.removeAllPhones(); }, m.remote_phone_removed()));
      list.append(h('div', { class: 'kb-actions' }, all));
    }
    return list;
  }

  async function renderMembers(container: HTMLElement) {
    try {
      const [members, { projects }] = await Promise.all([client.teamMembers(), client.workspace({ action: 'read' })]);
      if (!body.contains(container)) return;
      const form = (member?: TeamMember) => {
        const name = h('input', { type: 'text', maxlength: 80, required: true, 'aria-label': m.remote_team_name(), placeholder: m.remote_team_name() });
        const row = h('form', { class: member ? 'team-member' : 'team-invite' },
          member ? h('strong', {}, member.name) : name, member && !member.active && h('small', {}, m.remote_team_pending()));
        const boxes = projects.map(project => {
          const box = h('input', { type: 'checkbox', value: project.id, checked: member?.projectIds.includes(project.id) });
          row.append(h('label', {}, box, project.name));
          return box;
        });
        row.append(h('button', { type: 'submit', disabled: busy }, member ? m.remote_team_save() : m.remote_team_invite()));
        row.addEventListener('submit', event => {
          event.preventDefault();
          const ids = boxes.filter(box => box.checked).map(box => box.value);
          if (!ids.length || (!member && !name.value.trim())) { errorBox.textContent = m.remote_team_choose(); return; }
          if (member) void run(() => client.teamAccess(member.id, ids));
          else void startPairing({ name: name.value.trim(), ids });
        });
        if (member) {
          const revoke = h('button', { type: 'button', disabled: busy }, m.remote_team_remove());
          revoke.addEventListener('click', () => void run(() => client.teamRevoke(member.id)));
          row.append(revoke);
        }
        return row;
      };
      container.append(h('h3', {}, m.remote_team_members()), form(), ...members.map(form));
    } catch (e) {
      if (body.contains(container)) errorBox.textContent = errorMessage(e);
    }
  }

  function draw(): void {
    enableSwitch.checked = view.enabled;
    enableSwitch.disabled = busy;
    const status = statusCopy(view);
    statusPill.className = status.pillClass;
    statusPill.textContent = status.text;
    discussion?.destroy();
    body.replaceChildren();
    if (view.enabled && view.state === 'ready') {
      if (pairing) {
        body.append(pairingPanel());
      } else {
        const add = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, icon('bx-qr'), ' ', m.remote_phone_add());
        add.disabled = busy;
        add.addEventListener('click', () => void startPairing());
        body.append(h('p', { class: 'dash-muted' }, m.remote_team_owner()), h('div', { class: 'kb-actions' }, add));
        if (view.team && !busy) {
          const members = h('section', { class: 'team-access' });
          const chat = h('div');
          body.append(members, chat);
          void renderMembers(members);
          discussion = mountDiscussion(chat, command => client.workspace(command));
        }
      }
    } else if (view.enabled && view.state === 'error' && view.error === 'licence_ineligible') {
      body.append(h('p', { class: 'dash-muted' }, m.remote_phone_plan_text({ price: planPrice('remote') })));
      if (openPlans) {
        const plans = h('button', { type: 'button', class: 'cai-button cai-button--dark' }, m.remote_phone_plans());
        plans.addEventListener('click', () => openPlans(() => void run(async () => { view = await client.setPhoneEnabled(true); })));
        body.append(h('div', { class: 'kb-actions' }, plans));
      }
    } else if (view.enabled && view.state === 'error') {
      body.append(h('p', { class: 'dash-muted' }, m.remote_phone_retry_hint()));
    }
    if (view.devices.length || (view.enabled && view.error !== 'licence_ineligible')) body.append(devicesList());
    schedule();
  }

  enableSwitch.addEventListener('change', () => {
    const next = enableSwitch.checked;
    pairing = null;
    void run(async () => { view = await client.setPhoneEnabled(next); });
  });

  window.addEventListener('hashchange', () => { if (!location.hash.startsWith('#/remote')) stop(); });
  draw();
  // The first draw runs before the card is on the page; start polling once it is.
  setTimeout(schedule, 0);
  return card;
}
