import { describe, expect, it } from 'vitest';
import { parseShellState } from '../src/shellState.ts';

describe('what the runtime tells the shell', () => {
  it('reads the language and the agents', () => {
    expect(parseShellState(true, { locale: 'hu', agents: { running: 1, waiting: 2 } })).toEqual({ locale: 'hu', agents: { running: 1, waiting: 2 }, errorReports: null });
  });

  it('reads no language before the person opened a page', () => {
    expect(parseShellState(true, { locale: null, agents: { running: 0, waiting: 0 } })).toEqual({ locale: null, agents: { running: 0, waiting: 0 }, errorReports: null });
  });

  it('reads whether the person lets errors be reported, and the anonymous id only then', () => {
    const id = '0b7c2a4e-1f3d-4c5b-9a8e-7d6f5e4c3b2a';
    expect(parseShellState(true, { locale: 'hu', agents: { running: 0, waiting: 0 }, errorReports: { enabled: true, installationId: id } })?.errorReports).toEqual({ enabled: true, installationId: id });
    expect(parseShellState(true, { locale: 'hu', agents: { running: 0, waiting: 0 }, errorReports: { enabled: false, installationId: null } })?.errorReports).toEqual({ enabled: false, installationId: null });
    // An older runtime does not say: nothing is reported.
    expect(parseShellState(true, { locale: 'hu', agents: { running: 0, waiting: 0 } })?.errorReports).toBeNull();
    expect(parseShellState(true, { locale: 'hu', agents: { running: 0, waiting: 0 }, errorReports: { enabled: 'yes' } })?.errorReports).toBeNull();
  });

  it('reads nothing from an error reply or an answer of another shape', () => {
    expect(parseShellState(false, { error: { code: 'unauthorized', message: 'Unauthorized' } })).toBeNull();
    expect(parseShellState(true, { locale: 'hu' })).toBeNull();
    expect(parseShellState(true, { locale: 'hu', agents: { running: '1', waiting: 0 } })).toBeNull();
    expect(parseShellState(true, null)).toBeNull();
  });
});
