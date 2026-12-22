import { afterEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { OrqestriaClient } from '../src/client/api';
import { applyPhoneSurface, signInAgainOnRemote } from '../app/phoneSurface';

afterEach(() => {
  sessionStorage.clear();
  delete document.documentElement.dataset.surface;
  document.body.replaceChildren();
});

function shell(): void {
  document.body.innerHTML = '<div class="cai-app"><aside class="cai-sidebar"></aside><main class="cai-main"><div class="cai-topbar"><button data-sidebar-toggle></button></div></main></div>';
}

describe('desktop pages opened from the phone app', () => {
  it('a plain desktop window stays as it is', () => {
    shell();
    expect(applyPhoneSurface(document, '')).toBe(false);
    expect(document.documentElement.dataset.surface).toBeUndefined();
    expect(document.querySelector('.cai-phone-back')).toBeNull();
  });

  it('?surface=phone marks the page, remembers it for the tab and puts a way back to the phone app first in the top bar', () => {
    shell();
    expect(applyPhoneSurface(document, '?surface=phone')).toBe(true);
    expect(document.documentElement.dataset.surface).toBe('phone');
    const back = document.querySelector<HTMLAnchorElement>('.cai-topbar > .cai-phone-back')!;
    expect(back.getAttribute('href')).toBe('/');
    expect(back.textContent).toContain('Back');
    expect(document.querySelector('.cai-topbar')!.firstElementChild).toBe(back);
    // A later page of the same tab (hash navigation, reload without the query) keeps it.
    document.body.replaceChildren();
    delete document.documentElement.dataset.surface;
    shell();
    expect(applyPhoneSurface(document, '')).toBe(true);
    expect(document.querySelectorAll('.cai-phone-back')).toHaveLength(1);
  });

  it('?surface=desktop (a computer screen on the phone address) drops the phone look the tab remembered', () => {
    shell();
    applyPhoneSurface(document, '?surface=phone');
    document.body.replaceChildren();
    delete document.documentElement.dataset.surface;
    shell();
    expect(applyPhoneSurface(document, '?surface=desktop')).toBe(false);
    expect(document.documentElement.dataset.surface).toBeUndefined();
    expect(document.querySelector('.cai-phone-back')).toBeNull();
  });

  it('on the phone address an expired session goes back to the passkey sign-in, without the old tokens', async () => {
    sessionStorage.setItem('orqestria.owner-token', 'old');
    sessionStorage.setItem('orqestria.phoneSession', 'old');
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'expired' }), { status: 401 })) as typeof fetch;
    try {
      const client = new OrqestriaClient({ token: 'old' });
      const go = vi.fn();
      signInAgainOnRemote(client, document, go);
      await expect(client.request('GET', '/api/projects')).rejects.toBeTruthy();
      expect(go).toHaveBeenCalledWith('/');
      expect(sessionStorage.getItem('orqestria.owner-token')).toBeNull();
      expect(sessionStorage.getItem('orqestria.phoneSession')).toBeNull();
      expect(sessionStorage.getItem('orqestria.phoneLocked')).toBe('1');
    } finally { globalThis.fetch = original; }
  });
});
