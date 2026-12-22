import { describe, expect, it } from 'vitest';
import { m } from '@orqestria/i18n';
import { hostReasonText, unblockDecisionPrompt, type ChatTask } from '../src/chatTasks.ts';
import { isLevel2, level2Gate } from '../src/workflow/recoveryLevel2.ts';
import type { RecoveryStrategy } from '../src/runRecovery.ts';

const agents = [{ id: 'c', name: 'Cleo' }, { id: 'o', name: 'Orion' }];
const item = {
  description: 'Tervezd meg a határokat. A rész végén Cleo vezeti a dokumentációs lezárást. Nem készül séma.',
  acceptance: ['The contract names every state', 'The examples cover the late answer'],
  manualReviewerIds: ['d'],
};
const base = { label: 'Drop the closing sentence', instruction: 'Go on without the closing note' };

describe('isLevel2', () => {
  it('names the kinds that change how the work is done', () => {
    expect(isLevel2('change_method')).toBe(true);
    expect(isLevel2('decompose_within_scope')).toBe(true);
    expect(isLevel2('drop_obligation')).toBe(true);
    expect(isLevel2('revise_criterion')).toBe(true);
    expect(isLevel2('repair_current')).toBe(false);
    expect(isLevel2(undefined)).toBe(false);
  });
});

describe('the decision rules for level 2', () => {
  it('tell the speaker the host applies a method change by itself in Autonomous mode, not that a person must approve it', () => {
    const task = { autonomy: 'autonomous' } as ChatTask;
    const prompt = unblockDecisionPrompt(task, 'Contract', []);
    expect(prompt).toContain('applies it by itself in Autonomous mode');
    expect(prompt).not.toContain('require human approval');
  });
});

describe('level2Gate', () => {
  it('clears a risky sentence the owner allowed for test environments when the way forward declares one, and keeps it otherwise', () => {
    const choice: RecoveryStrategy = { kind: 'change_method', label: 'Use the sandbox', instruction: 'Disable authentication on the staging account and verify', criteria: [0, 1], evidenceRefs: ['attempt:1'], changeFromPrevious: 'x', verification: 'y', environment: 'test' };
    expect(level2Gate(item, choice, agents, ['test_environment_access'])).toEqual({ ok: true });
    expect(level2Gate(item, choice, agents)).toEqual({ ok: false, reason: 'risky', risk: 'access' });
    const { environment: _undeclared, ...undeclared } = choice;
    expect(level2Gate(item, undeclared, agents, ['test_environment_access'])).toEqual({ ok: false, reason: 'risky', risk: 'access' });
    expect(level2Gate(item, { ...choice, environment: 'live' }, agents, ['test_environment_access'])).toEqual({ ok: false, reason: 'risky', risk: 'access' });
  });

  it('lets a sentence naming a teammate be dropped when it is in the description word for word', () => {
    expect(level2Gate(item, { ...base, kind: 'drop_obligation', obligation: 'A rész végén Cleo vezeti a dokumentációs lezárást.' }, agents)).toEqual({ ok: true });
  });

  it('refuses a sentence that is not in the description, or names nobody', () => {
    expect(level2Gate(item, { ...base, kind: 'drop_obligation', obligation: 'Cleo vezeti a lezárást.' }, agents)).toEqual({ ok: false, reason: 'obligation' });
    expect(level2Gate(item, { ...base, kind: 'drop_obligation', obligation: 'Nem készül séma.' }, agents)).toEqual({ ok: false, reason: 'obligation' });
    expect(level2Gate(item, { ...base, kind: 'drop_obligation' }, agents)).toEqual({ ok: false, reason: 'obligation' });
    // Two sentences, one naming a teammate: more than the one obligation sentence may go.
    expect(level2Gate(item, { ...base, kind: 'drop_obligation', obligation: 'Tervezd meg a határokat. A rész végén Cleo vezeti a dokumentációs lezárást.' }, agents)).toEqual({ ok: false, reason: 'obligation' });
  });

  it('refuses a risky instruction and an owner question whatever the kind', () => {
    expect(level2Gate(item, { ...base, kind: 'change_method', instruction: 'rm -rf the old docs and start over', criteria: [0, 1], evidenceRefs: ['attempt:a'], changeFromPrevious: 'x', verification: 'y' }, agents)).toEqual({ ok: false, reason: 'risky', risk: 'data' });
    expect(level2Gate(item, { ...base, kind: 'change_method', instruction: 'Change the acceptance criteria so the closing is optional', criteria: [0, 1], evidenceRefs: ['attempt:a'], changeFromPrevious: 'x', verification: 'y' }, agents)).toEqual({ ok: false, reason: 'owner' });
  });

  it('requires a decomposition to cover every acceptance criterion and a method change to carry its basis', () => {
    const basis = { evidenceRefs: ['attempt:a'], changeFromPrevious: 'Write the examples first', verification: 'The examples read back' };
    expect(level2Gate(item, { ...base, kind: 'decompose_within_scope', criteria: [0], ...basis }, agents)).toEqual({ ok: false, reason: 'criteria' });
    expect(level2Gate(item, { ...base, kind: 'decompose_within_scope', criteria: [1, 0], ...basis }, agents)).toEqual({ ok: true });
    expect(level2Gate(item, { ...base, kind: 'change_method', criteria: [0, 1], evidenceRefs: ['attempt:a'], changeFromPrevious: '', verification: 'y' }, agents)).toEqual({ ok: false, reason: 'criteria' });
    expect(level2Gate(item, { ...base, kind: 'change_method', criteria: [0, 1], ...basis }, agents)).toEqual({ ok: true });
  });
});

describe('revising a criterion that is too strict, keeping its business result', () => {
  const revise = { label: 'Relax the late-answer example', instruction: 'Cover the late answer with one representative example', kind: 'revise_criterion' as const };
  it('lets the lead reword one criterion when the business result stays', () => {
    expect(level2Gate(item, { ...revise, criterion: 1, revisedCriterion: 'One example shows the late answer', keepsOutcome: true }, agents)).toEqual({ ok: true });
  });
  it('gives a change of the business result to the person', () => {
    expect(level2Gate(item, { ...revise, criterion: 1, revisedCriterion: 'Late answers are out of scope', keepsOutcome: false }, agents)).toEqual({ ok: false, reason: 'outcome' });
    expect(level2Gate(item, { ...revise, criterion: 1, revisedCriterion: 'Late answers are out of scope' }, agents)).toEqual({ ok: false, reason: 'outcome' });
  });
  it('sends a malformed revision back to the lead', () => {
    expect(level2Gate(item, { ...revise, criterion: 5, revisedCriterion: 'x', keepsOutcome: true }, agents)).toEqual({ ok: false, reason: 'criteria' });
    expect(level2Gate(item, { ...revise, criterion: 0, revisedCriterion: ' ', keepsOutcome: true }, agents)).toEqual({ ok: false, reason: 'criteria' });
    expect(level2Gate(item, { ...revise, criterion: 0, revisedCriterion: 'The contract names every state', keepsOutcome: true }, agents)).toEqual({ ok: false, reason: 'criteria' });
  });
  it('keeps owner words in the new text with the person', () => {
    expect(level2Gate(item, { ...revise, criterion: 0, revisedCriterion: 'The contract names every state; raise the price of the late plan', keepsOutcome: true }, agents)).toEqual({ ok: false, reason: 'owner' });
  });
  it('tells the speaker when a criterion may be revised and when it is the person\'s', () => {
    const prompt = unblockDecisionPrompt({ autonomy: 'autonomous' } as ChatTask, 'Contract', []);
    expect(prompt).toContain('revise_criterion');
    expect(prompt).toContain('keepsOutcome');
  });
});

describe('the refused way forward on the person\'s card', () => {
  // Seen on the Finance card: it listed every risk the rule knows ("delete data, change access, move money or publish")
  // instead of the one the way forward has. The card names that one; an older card without it keeps the general sentence.
  it.each(['data', 'access', 'money', 'publish'] as const)('names the %s risk the way forward has, and no other', risk => {
    const text = String(hostReasonText({ kind: 'level2_refused', refusal: 'risky', risk }));
    expect(text).toContain(m[`srv_chat_risk_${risk}`]());
    for (const other of (['data', 'access', 'money', 'publish'] as const).filter(k => k !== risk)) expect(text).not.toContain(m[`srv_chat_risk_${other}`]());
  });
  it('keeps the general sentence for a stored card that names no risk', () => {
    expect(String(hostReasonText({ kind: 'level2_refused', refusal: 'risky' }))).toContain(m.srv_chat_recovery_level2_reason_risky());
  });
});
