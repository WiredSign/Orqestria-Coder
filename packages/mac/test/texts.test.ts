import { describe, expect, it } from 'vitest';
import { shellTexts } from '../src/texts.ts';

describe('the shell’s texts', () => {
  it('has every text in English, Hungarian and German', () => {
    for (const locale of ['en', 'hu', 'de']) {
      const t = shellTexts(locale);
      for (const [key, value] of Object.entries(t)) expect(value, `${locale} ${key}`).toBeTruthy();
    }
    expect(shellTexts('hu').quit).toBe('Kilépés az Orqestriából');
    expect(shellTexts('de').move).toBe('In „Programme“ verschieben');
    expect(shellTexts('hu').recheck).toBe('Újraellenőrzés');
    expect(shellTexts('de').recheck).toBe('Erneut prüfen');
  });

  it('falls back to English for a language it does not know', () => {
    // The texts that take a version, written out.
    const plain = (language: string) => {
      const t = shellTexts(language);
      return { ...t, version: t.version('0.5.760'), updateAvailable: t.updateAvailable('0.5.760'), renewAvailable: t.renewAvailable('0.5.760'), updateReadyTitle: t.updateReadyTitle('0.5.760'), updateRestarting: t.updateRestarting('0.5.760'), updateSavedMessage: t.updateSavedMessage('0.5.760'), updateSavedDetail: t.updateSavedDetail('Orqestria-0.5.760-x64.AppImage'), remoteConnected: t.remoteConnected(1), reportFixedBody: t.reportFixedBody('0.5.760'), reportFixedUpdate: t.reportFixedUpdate('0.5.760'), report: { ...t.report, reference: t.report.reference('r') }, menu: { ...t.menu, downloadUpdate: t.menu.downloadUpdate('0.5.760') } };
    };
    expect(plain('fr')).toEqual(plain('en'));
    expect(plain('hu').version).toBe('Verzió 0.5.760');
  });
});
