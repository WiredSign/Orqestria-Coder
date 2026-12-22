import { getLocale, setLocale } from '@orqestria/i18n';
import { expect, it } from 'vitest';
import { noteText } from '../app/agentHub';

it.each([
  ['en', 'time limit reached'],
  ['hu', 'elérte az időkorlátot'],
  ['de', 'Zeitlimit erreicht'],
] as const)('describes a timed-out engine in %s without exposing its error code', (locale, reason) => {
  const previous = getLocale();
  const saved = localStorage.getItem('orqestria.locale');
  try {
    localStorage.setItem('orqestria.locale', locale);
    setLocale(locale, { reload: false });
    const text = noteText({ content: '', note: { kind: 'engine_skipped', agent: 'Yara', skipped: [{ provider: 'antigravity', state: 'turn_timeout' }], ranOn: 'codex' } });
    expect(text).toContain(reason);
    expect(text).not.toContain('turn_timeout');
  } finally {
    if (saved === null) localStorage.removeItem('orqestria.locale');
    else localStorage.setItem('orqestria.locale', saved);
    setLocale(previous, { reload: false });
  }
});
