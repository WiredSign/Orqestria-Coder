import { describe, expect, it } from 'vitest';
import { boardMessages, de, en, hu } from '../src/i18n';
import { localizeStatic } from '../src/i18nDom';

describe('localizeStatic', () => {
  it('fills text and attributes from data-i18n keys and sets the page language', () => {
    document.body.innerHTML = '<button data-i18n-aria-label="common_close" data-i18n-title="common_close" aria-label="x"><span data-i18n="common_cancel">x</span></button><input data-i18n-placeholder="common_loading">';
    localizeStatic();
    const button = document.querySelector('button')!;
    expect(button.getAttribute('aria-label')).toBe('Close');
    expect(button.title).toBe('Close');
    expect(button.textContent).toBe('Cancel');
    expect(document.querySelector('input')!.placeholder).toBe('Loading…');
    expect(document.documentElement.lang).toBe('en');
  });

  it('keeps the English in the markup for an unknown key', () => {
    document.body.innerHTML = '<span data-i18n="shell_no_such_key">Agent Hub</span>';
    localizeStatic();
    expect(document.querySelector('span')!.textContent).toBe('Agent Hub');
  });
});

describe('board messages', () => {
  it('render in the locale asked for', () => {
    expect(boardMessages('hu').move.moved('A', 'Kész', 1, 2)).toBe('„A” áthelyezve: Kész, 1. hely a 2-ből');
    expect(de.move.moved('A', 'Erledigt', 1, 2)).toBe('„A“ nach Erledigt verschoben, Position 1 von 2');
    expect(de.states.done).toBe('Erledigt');
  });

  it('keep the chat hint in its own language', () => {
    expect(en.chatHint).toBe('Carried through from the Agent Hub');
    expect(hu.chatHint).toBe('Az Ügynökközpontból indított feladat');
  });

  it('count in English and German, and keep the Hungarian noun singular', () => {
    expect(en.removal.archivedAll(1, 0)).toBe('1 work item archived');
    expect(en.removal.archivedAll(3, 2)).toBe('3 work items archived; 2 stayed on the board (open subtasks or runs)');
    expect(de.removal.archivedAll(3, 0)).toBe('3 Arbeitselemente archiviert');
    expect(hu.removal.archivedAll(3, 0)).toBe('3 munkaelem archiválva');
    expect(en.removal.archiveAllKept(1)).toBe('Nothing was archived: the item has an open subtask or run.');
    expect(en.quickAdd.failed()).toBe('The task could not be added');
    expect(en.quickAdd.failed('offline')).toBe('The task could not be added: offline');
  });
});
