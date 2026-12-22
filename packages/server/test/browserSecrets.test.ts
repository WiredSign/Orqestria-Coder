import { m } from '@orqestria/i18n';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserSecrets } from '../src/browser/secrets.ts';
import { parseTotp, totpCode } from '../src/browser/totp.ts';
import { DomainError } from '../src/errors.ts';
import { fileKeySource, keychainKeySource, SecretCipher } from '../src/secretCipher.ts';
import { SecretStore } from '../src/secrets.ts';
import { cleanup, scratchDir } from './helpers.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) cleanup(d); });

// RFC 6238 appendix B: the ASCII key "12345678901234567890" in base32.
const RFC_KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

function setup(now = () => 59_000) {
  const dir = scratchDir();
  dirs.push(dir);
  const store = new SecretStore(join(dir, 'secrets'), { cipher: new SecretCipher([fileKeySource(join(dir, 'secrets.key'))]) });
  const file = join(dir, 'browser', 'passwords.json');
  return { secrets: new BrowserSecrets({ file, store, now }), file, store, dir };
}

function storedFiles(dir: string): string[] {
  const at = join(dir, 'secrets');
  return readdirSync(at).map((f) => readFileSync(join(at, f), 'utf8'));
}

describe('stored site sign-ins', () => {
  it('save, list and remove', () => {
    const f = setup();
    f.secrets.save('do', { site: 'https://cloud.digitalocean.com/login', username: 'me@example.com', password: 'pw1' });
    expect(f.secrets.list()).toEqual([{ name: 'do', site: 'cloud.digitalocean.com', username: 'me@example.com', totp: false }]);
    expect(f.secrets.value('do')).toBe('pw1');
    const first = JSON.parse(readFileSync(f.file, 'utf8')).do.password as string;
    f.secrets.save('do', { password: 'pw2' });
    expect(f.secrets.value('do')).toBe('pw2');
    expect(f.store.get(first)).toBeNull();
    expect(f.secrets.list()[0]!.username).toBe('me@example.com');
    f.secrets.remove('do');
    expect(f.secrets.names()).toEqual([]);
    expect(storedFiles(f.dir)).toEqual([]);
    expect(() => f.secrets.value('do')).toThrow(new DomainError('not_found', m.srv_mcp_browser_no_secret({ name: 'do' })));
  });

  it('the file holds only refs and the secrets are encrypted', () => {
    const f = setup();
    f.secrets.save('bitbucket', { site: 'bitbucket.org', password: 'very-secret', totp: RFC_KEY });
    const text = readFileSync(f.file, 'utf8');
    expect(text).not.toContain('very-secret');
    expect(JSON.parse(text).bitbucket.password).toMatch(/^file:[0-9a-f-]{36}$/);
    const raw = storedFiles(f.dir).join('\n');
    expect(raw).not.toContain('very-secret');
    expect(raw).not.toContain(RFC_KEY);
    expect(raw).toContain('orqenc1:file:');
  });

  it('a new sign-in needs a name, a site and a password', () => {
    const f = setup();
    for (const name of ['', '../x', 'a b', 'x'.repeat(65)]) {
      expect(() => f.secrets.save(name, { site: 'a.com', password: 'v' })).toThrow(new DomainError('validation_error', m.srv_mcp_browser_bad_secret_name()));
    }
    expect(() => f.secrets.save('ok', { password: 'v' })).toThrow(new DomainError('validation_error', m.srv_mcp_browser_bad_site()));
    expect(() => f.secrets.save('ok', { site: 'not a site', password: 'v' })).toThrow(new DomainError('validation_error', m.srv_mcp_browser_bad_site()));
    expect(() => f.secrets.save('ok', { site: 'a.com' })).toThrow(new DomainError('validation_error', m.srv_mcp_browser_empty_secret()));
    expect(() => f.secrets.save('ok', { site: 'a.com', password: 'v', totp: 'not-a-key' })).toThrow(new DomainError('validation_error', m.srv_mcp_browser_bad_totp()));
    expect(f.secrets.names()).toEqual([]);
    expect(() => storedFiles(f.dir)).toThrow();
  });

  it('a password and a code are typed only on the sign-in’s own site', () => {
    const f = setup();
    f.secrets.save('stripe', { site: 'www.stripe.com', username: 'ops', password: 'pw1', totp: RFC_KEY });
    expect(f.secrets.fill('stripe', 'password', 'https://dashboard.stripe.com/login')).toBe('pw1');
    expect(f.secrets.fill('stripe', 'username', 'https://stripe.com/')).toBe('ops');
    expect(f.secrets.fill('stripe', 'totp', 'https://stripe.com/2fa')).toBe('287082');
    for (const page of ['https://stripe.com.evil.example/', 'https://notstripe.com/', 'not a url']) {
      expect(() => f.secrets.fill('stripe', 'password', page)).toThrow(new DomainError('validation_error', m.srv_mcp_browser_wrong_site({ name: 'stripe', site: 'stripe.com' })));
    }
  });

  it('a missing user name or key is named', () => {
    const f = setup();
    f.secrets.save('do', { site: 'digitalocean.com', password: 'pw1' });
    expect(() => f.secrets.fill('do', 'username', 'https://digitalocean.com')).toThrow(new DomainError('not_found', m.srv_mcp_browser_no_username({ name: 'do' })));
    expect(() => f.secrets.fill('do', 'totp', 'https://digitalocean.com')).toThrow(new DomainError('not_found', m.srv_mcp_browser_no_totp({ name: 'do' })));
  });

  it('an authenticator key can be taken away and the user name cleared', () => {
    const f = setup();
    f.secrets.save('do', { site: 'digitalocean.com', username: 'me', password: 'pw1', totp: RFC_KEY });
    f.secrets.save('do', { totp: null, username: '' });
    expect(f.secrets.list()).toEqual([{ name: 'do', site: 'digitalocean.com', username: null, totp: false }]);
    expect(storedFiles(f.dir)).toHaveLength(1);
  });

  it('a password stored before sites existed still works anywhere until a site is added', () => {
    const f = setup();
    const ref = f.store.put('old-pw');
    mkdirSync(dirname(f.file), { recursive: true });
    writeFileSync(f.file, JSON.stringify({ legacy: ref }));
    expect(f.secrets.list()).toEqual([{ name: 'legacy', site: null, username: null, totp: false }]);
    expect(f.secrets.fill('legacy', 'password', 'https://anything.example')).toBe('old-pw');
    f.secrets.save('legacy', { site: 'example.org' });
    expect(f.secrets.value('legacy')).toBe('old-pw');
    expect(() => f.secrets.fill('legacy', 'password', 'https://anything.example')).toThrow(DomainError);
  });

  it('a later store sees what an earlier one saved', () => {
    const f = setup();
    f.secrets.save('do', { site: 'digitalocean.com', password: 'pw1' });
    expect(new BrowserSecrets({ file: f.file, store: f.store }).value('do')).toBe('pw1');
  });
});

describe('authenticator codes', () => {
  it('match the RFC 6238 vectors', () => {
    const key = parseTotp(RFC_KEY);
    expect(key).toEqual({ secret: RFC_KEY, algorithm: 'SHA1', digits: 6, period: 30 });
    expect(totpCode({ ...key, digits: 8 }, 59_000)).toBe('94287082');
    expect(totpCode({ ...key, digits: 8 }, 1_111_111_109_000)).toBe('07081804');
    expect(totpCode({ ...key, digits: 8 }, 20_000_000_000_000)).toBe('65353130');
  });

  it('read an otpauth address, spaces and lower case', () => {
    expect(parseTotp(`otpauth://totp/Acme:me?secret=${RFC_KEY.toLowerCase()}&issuer=Acme&digits=8&period=60&algorithm=sha256`))
      .toEqual({ secret: RFC_KEY, algorithm: 'SHA256', digits: 8, period: 60 });
    expect(parseTotp('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').secret).toBe(RFC_KEY);
    for (const bad of ['', 'short', 'otpauth://hotp/x?secret=' + RFC_KEY, 'otpauth://totp/x?secret=' + RFC_KEY + '&digits=9', '1111111111111111']) {
      expect(() => parseTotp(bad)).toThrow(new DomainError('validation_error', m.srv_mcp_browser_bad_totp()));
    }
  });
});

describe('the secret cipher', () => {
  function cipherDir() {
    const dir = scratchDir();
    dirs.push(dir);
    return dir;
  }

  it('reads plain values written before encryption', () => {
    const dir = cipherDir();
    const plain = new SecretStore(join(dir, 'secrets'));
    const ref = plain.put('plain-old');
    const sealed = new SecretStore(join(dir, 'secrets'), { cipher: new SecretCipher([fileKeySource(join(dir, 'k'))]) });
    expect(sealed.get(ref)).toBe('plain-old');
    expect(plain.get(sealed.put('new'))).toBeNull();
  });

  it('a tampered value or a lost key reads as missing', () => {
    const dir = cipherDir();
    const cipher = new SecretCipher([fileKeySource(join(dir, 'k'))]);
    const text = cipher.seal('x');
    expect(cipher.open(text)).toBe('x');
    expect(cipher.open(text.slice(0, -2) + 'AA')).toBeNull();
    expect(new SecretCipher([fileKeySource(join(dir, 'other'))]).open(text)).toBeNull();
  });

  it('uses the Keychain, creates the key only when it is missing, and falls back to the file key', () => {
    const dir = cipherDir();
    const calls: string[][] = [];
    let stored: string | null = null;
    const keychain = keychainKeySource('/home/x', (args) => {
      calls.push(args);
      if (args[0] === 'find-generic-password') {
        if (stored) return `${stored}\n`;
        throw Object.assign(new Error('missing'), { status: 44 });
      }
      stored = args[args.indexOf('-w') + 1]!;
      return '';
    });
    const cipher = new SecretCipher([keychain, fileKeySource(join(dir, 'k'))]);
    const sealed = cipher.seal('pw');
    expect(sealed.startsWith('orqenc1:keychain:')).toBe(true);
    expect(calls.map((c) => c[0])).toEqual(['find-generic-password', 'add-generic-password']);
    expect(calls[1]).not.toContain('-U');
    expect(new SecretCipher([keychain]).open(sealed)).toBe('pw');

    const locked = keychainKeySource('/home/x', () => { throw Object.assign(new Error('locked'), { status: 51 }); });
    const fallback = new SecretCipher([locked, fileKeySource(join(dir, 'k'))]);
    expect(fallback.seal('pw').startsWith('orqenc1:file:')).toBe(true);
    expect(fallback.open(sealed)).toBeNull();
  });
});
