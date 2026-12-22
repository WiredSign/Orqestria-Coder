/** The phone's "More" panel: install guide, "My devices" with revoke, and sign-out. */
import { getLocale, m } from '@orqestria/i18n';
import { h } from './dom.ts';
import { installActions } from './install.ts';
import { PhoneError, call, phoneToken } from './session.ts';

type Device = { id: string; name: string; createdAt?: string; lastUsedAt?: string | null; current?: boolean };

export interface MoreOptions {
  onUnauthorized: () => void;
  onLogout: () => void;
}

export function phoneMore(options: MoreOptions): HTMLElement {
  const list = h('ul', { class: 'phone-devices__list' });
  const note = h('p', { class: 'phone-gate__msg is-error', role: 'alert', hidden: true });
  const fail = (e: unknown) => {
    if (e instanceof PhoneError && e.status === 401) { options.onUnauthorized(); return; }
    note.textContent = e instanceof PhoneError ? e.message : m.phone_unreachable();
    note.hidden = false;
  };

  const draw = (devices: Device[]) => {
    if (devices.length === 0) {
      list.replaceChildren(h('li', { class: 'rui-muted' }, m.phone_devices_empty()));
      return;
    }
    list.replaceChildren(...devices.map((d) => {
      const revoke = h('button', { type: 'button', class: 'rui-btn' }, m.phone_device_revoke());
      revoke.addEventListener('click', () => {
        if (!window.confirm(m.phone_device_revoke_confirm({ name: d.name }))) return;
        revoke.disabled = true;
        note.hidden = true;
        void call('/remote/devices/revoke', { id: d.id }, phoneToken() ?? undefined)
          .then(() => { if (d.current) options.onUnauthorized(); else void load(); })
          .catch((e) => { revoke.disabled = false; fail(e); });
      });
      const when = d.lastUsedAt ? new Date(d.lastUsedAt).toLocaleString(getLocale()) : '';
      return h('li', { class: 'rui-card rui-card--row', 'data-device': d.id },
        h('div', {},
          h('h3', {}, d.name),
          h('p', { class: 'rui-muted' }, d.current ? m.phone_device_current() : when ? m.phone_device_last_used({ date: when }) : '')),
        revoke);
    }));
  };

  async function load(): Promise<void> {
    try {
      const out = await call<{ devices?: Device[] }>('/remote/devices', undefined, phoneToken() ?? undefined, 'GET');
      draw(Array.isArray(out.devices) ? out.devices : []);
    } catch (e) { fail(e); }
  }
  void load();

  const logout = h('button', { type: 'button', class: 'phone-button' }, m.phone_logout());
  logout.addEventListener('click', () => { logout.disabled = true; options.onLogout(); });
  return h('section', { class: 'phone-more' },
    h('h2', {}, m.phone_devices_title()), note, list, installActions(), logout);
}
