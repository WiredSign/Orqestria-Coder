/**
 * What the Roadmap page keeps per person and how it saves (Roadmap design C7, §5.4): the open branches
 * of each project's tree in this browser, and a save that retries a lost connection and says so, but
 * never retries what the runtime refused (a version conflict, a validation error).
 */
import { m } from '@orqestria/i18n';
import { ApiError } from '../../src/client/api';
import { h } from '../../src/dom';

export type SaveState = 'saving' | 'saved' | 'retrying' | 'failed';

const openKey = (projectId: string) => `orqestria.roadmap.open.${projectId}`;

/** The parts whose children are shown, as this browser last left them. */
export function openBranches(projectId: string): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(openKey(projectId)) ?? '[]');
    return new Set(Array.isArray(saved) ? saved.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** The open branches, or on the first visit to this project's plan its main parts. */
export function initialOpen(projectId: string, mainPartIds: string[]): Set<string> {
  try {
    if (localStorage.getItem(openKey(projectId)) === null) return new Set(mainPartIds);
  } catch {
    return new Set(mainPartIds);
  }
  return openBranches(projectId);
}

export function rememberOpen(projectId: string, ids: Set<string>): void {
  try {
    localStorage.setItem(openKey(projectId), JSON.stringify([...ids]));
  } catch {
    // storage unavailable: the branches open as the plan's first view next time
  }
}

/** A failure worth trying again: the runtime did not answer, or answered with a server error. */
function retryable(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
}

/** Runs a save, retrying after each wait while the runtime cannot be reached; reports each state. */
export async function saveWithRetry<T>(run: () => Promise<T>, onState: (state: SaveState) => void, waits: number[] = [500, 1500, 4000]): Promise<T> {
  onState('saving');
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await run();
      onState('saved');
      return result;
    } catch (error) {
      if (!retryable(error) || attempt >= waits.length) {
        onState('failed');
        throw error;
      }
      onState('retrying');
      await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
    }
  }
}

/** The line next to a field that says how its save goes. */
export function saveStatus(): { element: HTMLElement; set: (state: SaveState | null) => void } {
  const element = h('span', { class: 'rm-save', role: 'status', 'aria-live': 'polite' });
  const texts: Record<SaveState, () => string> = {
    saving: () => m.roadmap_saving(),
    saved: () => m.roadmap_saved(),
    retrying: () => m.roadmap_save_retrying(),
    failed: () => m.roadmap_save_failed(),
  };
  return {
    element,
    set: (state) => {
      element.textContent = state ? texts[state]() : '';
      element.dataset.state = state ?? '';
    },
  };
}

/** The current version a version conflict names, if it names one. */
export function conflictVersion(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.code !== 'version_conflict') return null;
  const version = (error.details as { currentVersion?: unknown } | null | undefined)?.currentVersion;
  return typeof version === 'number' ? version : null;
}

/**
 * "Közben ez megváltozott.": keeps what the person typed and lets them save it over the newer
 * version or drop it (spec R15).
 */
export function conflictNotice(onKeepMine: () => void, onDiscardMine: () => void): HTMLElement {
  const keep = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_conflict_keep_mine());
  const discard = h('button', { type: 'button', class: 'rm-link' }, m.roadmap_conflict_discard_mine());
  keep.addEventListener('click', onKeepMine);
  discard.addEventListener('click', onDiscardMine);
  return h('p', { class: 'rm-conflict', role: 'alert' }, m.roadmap_conflict(), ' ', keep, ' · ', discard);
}
