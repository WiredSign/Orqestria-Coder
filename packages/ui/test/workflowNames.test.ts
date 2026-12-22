import { afterEach, describe, expect, it } from 'vitest';
import type { ServerWorkflow } from '../src/client/api';
import { workflowName, workflowNameByKey } from '../src/workflowNames';

const builtIn = (key: string, name: string) => ({ key, name, builtIn: true });
const inLanguage = (locale: string, read: () => string) => {
  localStorage.setItem('orqestria.locale', locale);
  return read();
};
afterEach(() => localStorage.removeItem('orqestria.locale'));

describe('workflowName', () => {
  it('shows a built-in workflow under its seeded name in the language of the page', () => {
    const all = [['task', 'Full workflow'], ['small', 'Small task'], ['bug', 'Bug fix'], ['spike', 'Spike'], ['epic', 'Epic planning']] as const;
    expect(all.map(([key, name]) => workflowName(builtIn(key, name)))).toEqual(['Full workflow', 'Small task', 'Bug fix', 'Spike', 'Epic planning']);
    expect(inLanguage('hu', () => workflowName(builtIn('task', 'Full workflow')))).toBe('Teljes munkafolyamat');
    expect(inLanguage('hu', () => workflowName(builtIn('epic', 'Epic planning')))).toBe('Epik tervezése');
    expect(inLanguage('de', () => workflowName(builtIn('small', 'Small task')))).toBe('Kleine Aufgabe');
    expect(inLanguage('de', () => workflowName(builtIn('bug', 'Bug fix')))).toBe('Bugfix');
  });

  it('keeps the name a person gave, also on a built-in workflow', () => {
    expect(inLanguage('hu', () => workflowName(builtIn('task', 'Everything')))).toBe('Everything');
    // A custom workflow is never translated, whatever it is called.
    expect(inLanguage('hu', () => workflowName({ key: 'wf_1a2b3c4d', name: 'Full workflow', builtIn: false }))).toBe('Full workflow');
    expect(inLanguage('de', () => workflowName({ key: 'wf_1a2b3c4d', name: 'Docs only', builtIn: false }))).toBe('Docs only');
  });
});

describe('workflowNameByKey', () => {
  const list = [
    { id: 'i1', key: 'task', name: 'Everything', builtIn: true },
    { id: 'i2', key: 'wf_1a2b3c4d', name: 'Docs only', builtIn: false },
  ] as ServerWorkflow[];

  it('names the listed workflow', () => {
    expect(workflowNameByKey(list, 'task')).toBe('Everything');
    expect(workflowNameByKey(list, 'wf_1a2b3c4d')).toBe('Docs only');
  });

  it('names a built-in that is not listed, and reads anything else as its key', () => {
    expect(workflowNameByKey(undefined, 'bug')).toBe('Bug fix');
    expect(workflowNameByKey(list, 'small')).toBe('Small task');
    expect(inLanguage('de', () => workflowNameByKey(undefined, 'spike'))).toBe('Spike');
    expect(workflowNameByKey(list, 'wf_gone0000')).toBe('wf_gone0000');
  });
});
