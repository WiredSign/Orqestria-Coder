/**
 * Site sign-ins the person stored for agents to type: a name, the site it belongs to, an optional
 * user name, the password and an optional authenticator key. Password and key stay in the secret
 * store (by reference, encrypted, outside every run's reach); this file maps the name the person
 * chose to the site, the user name and those references, so a task can say "sign in with `do`" and
 * the model never sees a password or a key. A password or a code goes only to a page of the
 * sign-in's own site.
 *
 * An entry stored before sites existed is a bare reference: its password is still typed anywhere,
 * as before, until the person adds the site.
 */
import { m } from '@orqestria/i18n';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DomainError } from '../errors.ts';
import type { SecretStore } from '../secrets.ts';
import { parseTotp, totpCode, type TotpKey } from './totp.ts';

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const USERNAME_MAX = 320;

export type LoginField = 'username' | 'password' | 'totp';
export const LOGIN_FIELDS: readonly LoginField[] = ['username', 'password', 'totp'];

/** What the person and the agent may see of a sign-in. */
export interface LoginView {
  name: string;
  site: string | null;
  username: string | null;
  totp: boolean;
}

/** `undefined` keeps what is stored; `null` or an empty text takes it away (not the password). */
export interface LoginInput {
  password?: string;
  site?: string | null;
  username?: string | null;
  totp?: string | null;
}

interface Entry {
  password: string;
  site?: string;
  username?: string;
  totp?: string;
}

/** The host a sign-in belongs to, from an address or a bare host; `www.` is dropped. */
export function siteOf(input: string): string {
  const given = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(given) ? given : `https://${given}`); // keyword-ok: URL scheme, machine text
  } catch {
    throw new DomainError('validation_error', m.srv_mcp_browser_bad_site());
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !host || (!host.includes('.') && host !== 'localhost')) {
    throw new DomainError('validation_error', m.srv_mcp_browser_bad_site());
  }
  return host;
}

function onSite(site: string, pageUrl: string): boolean {
  let host: string;
  try {
    host = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === site || host.endsWith(`.${site}`);
}

export class BrowserSecrets {
  private readonly file: string;
  private readonly store: SecretStore;
  private readonly now: () => number;

  constructor(o: { file: string; store: SecretStore; now?: () => number }) {
    this.file = o.file;
    this.store = o.store;
    this.now = o.now ?? Date.now;
  }

  names(): string[] {
    return Object.keys(this.read()).sort();
  }

  list(): LoginView[] {
    const entries = this.read();
    return Object.keys(entries).sort().map((name) => {
      const e = entries[name]!;
      return { name, site: e.site ?? null, username: e.username ?? null, totp: Boolean(e.totp) };
    });
  }

  save(name: string, input: LoginInput): void {
    if (!NAME.test(name)) throw new DomainError('validation_error', m.srv_mcp_browser_bad_secret_name());
    const entries = this.read();
    const old = entries[name];
    const next: Entry = { ...(old ?? { password: '' }) };
    if (input.site !== undefined) {
      if (input.site === null || !input.site.trim()) delete next.site;
      else next.site = siteOf(input.site);
    }
    if (!old && !next.site) throw new DomainError('validation_error', m.srv_mcp_browser_bad_site());
    if (input.username !== undefined) {
      const username = input.username?.trim() ?? '';
      if (username.length > USERNAME_MAX) throw new DomainError('validation_error', m.srv_mcp_browser_bad_username());
      if (username) next.username = username;
      else delete next.username;
    }
    if (!input.password && !old) throw new DomainError('validation_error', m.srv_mcp_browser_empty_secret());
    // Every check is done before anything is written, so a refusal leaves no stray secret behind.
    const totp = input.totp ? parseTotp(input.totp) : undefined;
    const replaced: (string | undefined)[] = [];
    if (input.password) {
      replaced.push(old?.password);
      next.password = this.store.put(input.password);
    }
    if (input.totp !== undefined) {
      replaced.push(old?.totp);
      if (totp) next.totp = this.store.put(JSON.stringify(totp));
      else delete next.totp;
    }
    entries[name] = next;
    this.write(entries);
    for (const ref of replaced) this.store.delete(ref);
  }

  remove(name: string): void {
    const entries = this.read();
    const old = entries[name];
    if (!old) return;
    delete entries[name];
    this.write(entries);
    this.store.delete(old.password);
    this.store.delete(old.totp);
  }

  /** The stored password itself; only the runtime reads it. */
  value(name: string): string {
    const value = this.store.get(this.entry(name).password);
    if (value === null) throw new DomainError('not_found', m.srv_mcp_browser_no_secret({ name }));
    return value;
  }

  /** What an agent types into a field of `pageUrl`; a password or a code only on the sign-in's own site. */
  fill(name: string, field: LoginField, pageUrl: string): string {
    const entry = this.entry(name);
    if (entry.site && !onSite(entry.site, pageUrl)) throw new DomainError('validation_error', m.srv_mcp_browser_wrong_site({ name, site: entry.site }));
    if (field === 'username') {
      if (!entry.username) throw new DomainError('not_found', m.srv_mcp_browser_no_username({ name }));
      return entry.username;
    }
    if (field === 'password') return this.value(name);
    const key = entry.totp ? this.store.get(entry.totp) : null;
    if (key === null) throw new DomainError('not_found', m.srv_mcp_browser_no_totp({ name }));
    return totpCode(JSON.parse(key) as TotpKey, this.now());
  }

  private entry(name: string): Entry {
    const entry = this.read()[name];
    if (!entry) throw new DomainError('not_found', m.srv_mcp_browser_no_secret({ name }));
    return entry;
  }

  private read(): Record<string, Entry> {
    if (!existsSync(this.file)) return {};
    const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, Entry> = {};
    for (const [name, raw] of Object.entries(parsed)) {
      if (typeof raw === 'string') out[name] = { password: raw };
      else if (raw && typeof raw === 'object' && typeof (raw as Entry).password === 'string') {
        const e = raw as Entry;
        out[name] = {
          password: e.password,
          ...(typeof e.site === 'string' ? { site: e.site } : {}),
          ...(typeof e.username === 'string' ? { username: e.username } : {}),
          ...(typeof e.totp === 'string' ? { totp: e.totp } : {}),
        };
      }
    }
    return out;
  }

  private write(entries: Record<string, Entry>): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const next = `${this.file}.${process.pid}.tmp`;
    writeFileSync(next, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, this.file);
  }
}
