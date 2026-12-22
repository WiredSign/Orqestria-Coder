import { describe, expect, it } from 'vitest';
import { elapsedText, stepStatuses, phaseStepStatuses } from '../src/runSteps';

describe('run steps', () => {
  // A contract-review workflow: the steps are data, nothing here knows their names.
  it('marks the steps before the current one done and the ones after it pending', () => {
    expect(stepStatuses(4, 2, 'active')).toEqual(['done', 'done', 'active', 'pending']);
  });

  it('gives the current step the run state', () => {
    expect(stepStatuses(3, 1, 'waiting_approval')[1]).toBe('waiting');
    expect(stepStatuses(3, 1, 'blocked')[1]).toBe('blocked');
    expect(stepStatuses(3, 1, 'failed')[1]).toBe('blocked');
    expect(stepStatuses(3, 1, 'paused')[1]).toBe('paused');
    expect(stepStatuses(3, 1, 'cancelled')[1]).toBe('stopped');
    expect(stepStatuses(3, 1, 'something_newer')[1]).toBe('paused');
  });

  it('has every step done once the run completed, and keeps an index past the end on the last step', () => {
    expect(stepStatuses(3, 3, 'completed')).toEqual(['done', 'done', 'done']);
    expect(stepStatuses(3, 7, 'active')).toEqual(['done', 'done', 'active']);
    expect(stepStatuses(0, 0, 'active')).toEqual([]);
  });

  it('keeps the newest data-validation result, independent of phase names and array order', () => {
    const attempts = [
      { phase: 'audit', attempt: 2, checkResult: { result: 'failed', retrying: false } },
      { phase: 'audit', attempt: 1, checkResult: { result: 'passed', retrying: false } },
    ];
    expect(phaseStepStatuses(['import', 'audit'], 1, 'completed', attempts)).toEqual(['done', 'failed']);
    expect(phaseStepStatuses(['import', 'audit'], 1, 'completed', [{ phase: 'audit', attempt: 3, checkResult: { result: 'timed_out', retrying: true } }])).toEqual(['done', 'unverified']);
  });

  it('says the time on a step in its two largest units', () => {
    const now = Date.parse('2026-11-07T12:00:00Z');
    expect(elapsedText('2026-11-07T11:48:45Z', now)).toBe('11m 15s');
    expect(elapsedText('2026-11-07T10:56:00Z', now)).toBe('1h 4m');
    expect(elapsedText('2026-11-07T10:00:00Z', now)).toBe('2h');
    expect(elapsedText('2026-11-07T11:59:58Z', now)).toBe('2s');
    expect(elapsedText('2026-11-07T12:00:05Z', now)).toBeNull();
    expect(elapsedText('not a time', now)).toBeNull();
    expect(elapsedText(null, now)).toBeNull();
  });
});
