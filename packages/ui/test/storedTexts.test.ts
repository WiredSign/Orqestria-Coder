/**
 * Orqestria's texts that the runtime stores in English (task notes, why a task failed, why a run is
 * blocked) said in the page's language from their kind and fields, and the English they were
 * stored with for records without one. The cases are the runtime's own
 * (packages/server/test/fixtures/storedTexts.json): in English the UI says exactly what it stored.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { failureText, noteText, taskError } from '../app/agentHub';
import { holdReason } from '../app/dashboard';
import { blockParts, blockText } from '../app/runText';
import type { BlockDetail, TaskFailure, TaskNote } from '../src/client/api';

interface Case<T> {
  stored: string;
  en?: string;
  hu: string;
  de: string;
  note?: T;
  failure?: T;
  detail?: T;
}

const fixture = JSON.parse(Object.values(import.meta.glob('../../server/test/fixtures/storedTexts.json', { query: '?raw', import: 'default', eager: true }))[0] as string) as {
  notes: Array<Case<TaskNote>>;
  failures: Array<Case<TaskFailure>>;
  blocks: Array<Case<BlockDetail>>;
};

const LOCALES = ['en', 'hu', 'de'] as const;
const said = (c: Case<unknown>, locale: (typeof LOCALES)[number]) => (locale === 'en' ? c.en ?? c.stored : c[locale]);
const inLocale = <T>(locale: string, fn: () => T): T => {
  localStorage.setItem('orqestria.locale', locale);
  return fn();
};

afterEach(() => localStorage.clear());

describe('task notes', () => {
  for (const c of fixture.notes) {
    it(`says ${c.note!.kind} in English, Hungarian and German`, () => {
      for (const locale of LOCALES) expect(inLocale(locale, () => noteText({ content: c.stored, note: c.note! })), locale).toBe(said(c, locale));
    });
  }

  it('shows a note stored before notes had a kind, or of a kind it does not know, as it was stored', () => {
    localStorage.setItem('orqestria.locale', 'hu');
    expect(noteText({ content: '✓ "Health" is done.' })).toBe('✓ "Health" is done.');
    expect(noteText({ content: '✓ "Health" is done.', note: null })).toBe('✓ "Health" is done.');
    expect(noteText({ content: 'Something new.', note: { kind: 'from_the_future' } as unknown as TaskNote })).toBe('Something new.');
  });
});

describe('task failures', () => {
  for (const c of fixture.failures) {
    it(`says ${c.failure!.kind} in English, Hungarian and German`, () => {
      for (const locale of LOCALES) expect(inLocale(locale, () => failureText(c.failure!)), locale).toBe(said(c, locale));
    });
  }

  it('shows the English error of a task that failed before failures had a kind', () => {
    localStorage.setItem('orqestria.locale', 'de');
    expect(taskError({ error: 'The specification block was missing or not valid JSON. Give the task again to retry.' }))
      .toBe('The specification block was missing or not valid JSON. Give the task again to retry.');
    expect(taskError({ error: 'Old text', failure: { kind: 'spec_invalid' } })).toBe('Der Spezifikationsblock fehlte oder war kein gültiges JSON. Gib die Aufgabe noch einmal, um es erneut zu versuchen.');
    expect(taskError({ error: null, failure: null })).toBeNull();
  });
});

describe('block reasons', () => {
  it('explains recovery reconciliation and recorded error classes in every language', () => {
    const detail: BlockDetail = { code: 'recovery_required', phase: 'implementation', executions: [{ state: 'failed', errorClass: 'permission_denied' }] };
    const texts = LOCALES.map(locale => inLocale(locale, () => blockText('Legacy reason', detail)));
    expect(new Set(texts).size).toBe(3);
    for (const text of texts) {
      expect(text).toContain('permission_denied');
      expect(text).not.toContain('Legacy reason');
    }
    expect(texts[0]).toContain('Check its results and any remaining process');
  });

  it.each(['review_stagnation', 'review_repeated'] as const)('explains %s in the selected language', (code) => {
    const detail = { code, phase: 'implementation', findings: ['src/auth.ts: missing authorization'] } as BlockDetail;
    const texts = LOCALES.map(locale => inLocale(locale, () => blockText('Legacy reason', detail)));
    expect(new Set(texts).size).toBe(3);
    for (const text of texts) {
      expect(text).toContain('src/auth.ts: missing authorization');
      expect(text).not.toContain('Legacy reason');
    }
  });

  for (const c of fixture.blocks) {
    it(`says ${c.detail!.code} in English, Hungarian and German`, () => {
      for (const locale of LOCALES) expect(inLocale(locale, () => blockText(c.stored, c.detail!)), locale).toBe(said(c, locale));
    });
  }

  it('says which CLIs the run waits for and until when, in the page language', () => {
    const detail: BlockDetail = {
      code: 'waiting_providers',
      providers: [
        { provider: 'claude-code', hold: '5h window at 97% (hold at 95%)', until: '2026-10-19T12:00:00.000Z' },
        { provider: 'codex', hold: null, until: null },
      ],
    };
    const stored = 'Waiting for providers — claude-code: 5h window at 97% (hold at 95%), until 2026-10-19T12:00:00.000Z; codex: its output stopped parsing, retried after a while';
    const time = (locale: string) => new Date('2026-10-19T12:00:00.000Z').toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    // 2026-12-09: the limit's percentages and thresholds read as noise; a person needs who waits and until when.
    expect(inLocale('en', () => blockText(stored, detail)))
      .toBe(`No AI provider is free right now, so the work waits. Claude Code: usage limit reached, goes on at ${time('en')}. Codex CLI: not answering properly, tried again shortly.`);
    expect(inLocale('hu', () => blockText(stored, detail)))
      .toBe(`Most egyik AI-szolgáltató sem szabad, ezért a munka vár. Claude Code: elérte a keretét, folytatás: ${time('hu')}. Codex CLI: akadozik, kicsit később újra próbálja.`);
    expect(inLocale('de', () => blockText(stored, { code: 'waiting_providers', providers: [{ provider: 'codex', hold: null, until: '2026-10-19T12:00:00.000Z' }] })))
      .toBe(`Gerade ist kein KI-Anbieter frei, deshalb wartet die Arbeit. Codex CLI: antwortet nicht richtig, neuer Versuch: ${time('de')}.`);
    expect(inLocale('hu', () => blockText(stored, { code: 'waiting_providers', providers: [{ provider: 'claude-code', hold: null, until: null, paused: true }, { provider: 'codex', hold: 'weekly window at 100% (hold at 70%)', until: null }] })))
      .toBe('Most egyik AI-szolgáltató sem szabad, ezért a munka vár. Claude Code: szüneteltetve, indítsd újra a folytatáshoz. Codex CLI: elérte a keretét, a visszaállás után folytatja.');
  });

  it('formats a follow-up instant and reason in all three languages', () => {
    const detail: BlockDetail = { code: 'scheduled_followup', until: '2026-11-02T12:00:00Z', reason: 'Remote job check', requestId: 'once', agent: 'Leo' };
    const texts = LOCALES.map(locale => inLocale(locale, () => blockText('Legacy text', detail)));
    expect(new Set(texts).size).toBe(3);
    for (const text of texts) { expect(text).toContain('Remote job check'); expect(text).not.toContain('Legacy text'); }
  });

  it('says which CLIs cannot run an agent and why, with the CLIs’ names and in the page language', () => {
    const detail: BlockDetail = {
      code: 'no_engine',
      agent: 'Cleo',
      engines: [
        { provider: 'claude-code', state: 'not_installed' },
        { provider: 'codex', state: 'held' },
        { provider: 'antigravity', state: 'signed_out' },
      ],
    };
    const stored = 'No CLI can run Cleo now — claude-code: not_installed; codex: held; antigravity: signed_out';
    expect(inLocale('en', () => blockText(stored, detail)))
      .toBe('No available AI provider can run Cleo now — Claude Code: not installed; Codex CLI: out of quota; Antigravity: signed out. Your task and choices are kept. Check the providers on System; if a model is unavailable, choose an available one in the agent settings, then retry this task.');
    expect(inLocale('hu', () => blockText(stored, detail)))
      .toBe('Most egyik elérhető AI-szolgáltatóval sem tud dolgozni Cleo — Claude Code: nincs telepítve; Codex CLI: elfogyott a kvóta; Antigravity: kijelentkezve. A feladatod és döntéseid megmaradtak. Ellenőrizd a szolgáltatókat a Rendszer oldalon; hiányzó modellnél válassz elérhetőt az ügynök beállításaiban, majd próbáld újra a feladatot.');
    expect(inLocale('de', () => blockText(stored, detail)))
      .toBe('Im Moment kann Cleo mit keinem verfügbaren KI-Anbieter arbeiten — Claude Code: nicht installiert; Codex CLI: Kontingent aufgebraucht; Antigravity: abgemeldet. Deine Aufgabe und Entscheidungen bleiben erhalten. Prüfe die Anbieter unter System; falls ein Modell fehlt, wähle ein verfügbares Modell in den Agenteneinstellungen und versuche die Aufgabe erneut.');
  });

  it('says every state a CLI can be in, and shows one it does not know as it came', () => {
    const states = ['not_installed', 'signed_out', 'held', 'degraded', 'model_unsupported', 'auth'];
    const detail: BlockDetail = { code: 'no_engine', agent: 'Cleo', engines: states.map((state) => ({ provider: 'codex', state })) };
    expect(inLocale('en', () => blockText('stored', detail)))
      .toBe('No available AI provider can run Cleo now — Codex CLI: not installed; Codex CLI: signed out; Codex CLI: out of quota; Codex CLI: not answering properly; Codex CLI: model not available; Codex CLI: not signed in. Your task and choices are kept. Check the providers on System; if a model is unavailable, choose an available one in the agent settings, then retry this task.');
    const unknown: BlockDetail = { code: 'no_engine', agent: 'Cleo', engines: [{ provider: 'gemini', state: 'on_fire' }] };
    expect(inLocale('hu', () => blockText('stored', unknown))).toBe('Most egyik elérhető AI-szolgáltatóval sem tud dolgozni Cleo — gemini: on fire. A feladatod és döntéseid megmaradtak. Ellenőrizd a szolgáltatókat a Rendszer oldalon; hiányzó modellnél válassz elérhetőt az ügynök beállításaiban, majd próbáld újra a feladatot.');
  });

  it('shows a reason without a code (an older run, an agent’s or a tool’s text), or with a code it does not know, as it was stored', () => {
    localStorage.setItem('orqestria.locale', 'hu');
    expect(blockText('Tests still fail after 3 fix rounds', null)).toBe('Tests still fail after 3 fix rounds');
    expect(blockText('Tests still fail after 3 fix rounds', undefined)).toBe('Tests still fail after 3 fix rounds');
    expect(blockText('Something new', { code: 'from_the_future' } as unknown as BlockDetail)).toBe('Something new');
  });

  it('says the holds a CLI reported for a rate limit or a used-up quota', () => {
    localStorage.setItem('orqestria.locale', 'en');
    expect(holdReason('rate limited (reported by the CLI)')).toBe('Rate limited (reported by the CLI).');
    expect(holdReason('quota exhausted (reported by the CLI)')).toBe('Quota exhausted (reported by the CLI).');
    localStorage.setItem('orqestria.locale', 'hu');
    expect(holdReason('rate limited (reported by the CLI)')).toBe('Sebességkorlát, a CLI jelentése szerint.');
    localStorage.setItem('orqestria.locale', 'de');
    expect(holdReason('quota exhausted (reported by the CLI)')).toBe('Kontingent erschöpft, laut Meldung der CLI.');
  });

  it('gives recovery_required its own interrupted-run summary instead of claiming an automated check failed, and keeps a plain-language Project Lead why up to 600 characters', () => {
    const detail: BlockDetail = {
      code: 'recovery_required',
      phase: 'implementation',
      executions: [{ state: 'failed', errorClass: 'permission_denied' }],
    };
    const stored = 'Recovery is paused in Implementation. Recorded execution diagnostics: failed: permission_denied.';
    const huParts = inLocale('hu', () => blockParts(stored, detail));
    expect(huParts.summary).not.toContain('automatikus ellenőrzést');
    expect(huParts.summary).toContain('félbeszakadt');
    const enParts = inLocale('en', () => blockParts(stored, detail));
    expect(enParts.summary).not.toContain('automated check');
    expect(enParts.summary).toContain('interrupted');
    const deParts = inLocale('de', () => blockParts(stored, detail));
    expect(deParts.summary).not.toContain('automatische Prüfung');
    expect(deParts.summary).toContain('unterbrochen');

    const leadWhy = 'A kivitelezési lépés közben egy háttérfolyamat jogosultsági korlátba ütközött (permission_denied), ezért az automatikus futás biztonsági okokból megállt. A munkamappában azonban már elkészültek és a helyi teszteken is átmentek a kulcsmodulok, így semmilyen munka nem veszett el. Kérlek, döntsd el, hogy a már felépített helyi modulok megtartásával fejezzük-e be a kiadást.';
    expect(leadWhy.length).toBeGreaterThan(320);
    expect(leadWhy.length).toBeLessThanOrEqual(600);
    expect(inLocale('hu', () => blockParts(stored, detail, leadWhy)).summary).toBe(leadWhy);
  });
});
