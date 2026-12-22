import { describe, expect, it } from 'vitest';
import { redact } from '../src/index.ts';

describe('redact', () => {
  it.each([
    ['ghp_' + 'a'.repeat(36), '<github-token>'],
    ['github_pat_' + 'B'.repeat(50), '<github-token>'],
    ['glpat-' + 'c'.repeat(20), '<gitlab-token>'],
    ['AKIA' + 'ABCDEFGHIJKLMNOP', '<aws-key>'],
    ['xoxb-' + '1234567890-abcdef', '<slack-token>'],
    ['sntrys_' + 'x'.repeat(30), '<sentry-token>'],
    ['AIza' + 'd'.repeat(35), '<google-key>'],
    ['sk_live_' + 'e'.repeat(24), '<stripe-key>'],
    ['sk-ant-' + 'f'.repeat(30), '<secret>'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', '<jwt>'],
    ['someone@example.com', '<email>'],
  ])('removes %s', (secret, replacement) => {
    const out = redact(`value: ${secret} end`);
    expect(out).toBe(`value: ${replacement} end`);
  });

  it('removes URL credentials, bearer tokens and private keys but keeps the rest', () => {
    expect(redact('git clone https://user:hunter2@github.com/acme/app.git')).toBe('git clone https://<credentials>@github.com/acme/app.git');
    expect(redact('postgres://app:s3cret@db:5432/x')).toBe('postgres://<credentials>@db:5432/x');
    expect(redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345')).toBe('Authorization: Bearer <token>');
    expect(redact('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----')).toBe('<private-key>');
    expect(redact('src/status.ts:12 TypeError at handler')).toBe('src/status.ts:12 TypeError at handler');
  });

  it('keeps a Vercel address: its long host label is no credential', () => {
    const host = 'orqestria-m1-check-7eqt9uvnw-lgabors-projects.vercel.app';
    expect(redact(`Production https://${host} [4s]`)).toBe(`Production https://${host} [4s]`);
    expect(redact(`rolled back to ${host}`)).toBe(`rolled back to ${host}`);
    expect(redact(`https://preview.${'x'.repeat(45)}.vercel.app/`)).toBe(`https://preview.${'x'.repeat(45)}.vercel.app/`);
    // The same token anywhere else, or before another host, is still taken out.
    const token = 'orqestria-m1-check-7eqt9uvnw-lgabors-projects';
    expect(redact(`value ${token} end`)).toBe('value <token> end');
    expect(redact(`https://${token}.vercel.app.evil.example`)).toBe('https://<token>.vercel.app.evil.example');
    expect(redact(`https://${token}.example.com`)).toBe('https://<token>.example.com');
  });
});
