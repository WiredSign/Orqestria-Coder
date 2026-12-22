import { overwriteGetLocale } from '@orqestria/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderDocumentsTile } from '../app/documentsSettings';
import { ApiError, type DocumentsView, type OrqestriaClient } from '../src/client/api';

const ready: DocumentsView = { enabled: true, state: 'ready', engine: 'typst.ts 0.7.0' };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
afterEach(() => { document.body.replaceChildren(); overwriteGetLocale(() => 'en'); });
function tile(view: DocumentsView | null = ready, save = vi.fn(async ({ enabled }) => ({ ...ready, enabled }))) {
  const card = document.body.appendChild(renderDocumentsTile({ saveDocuments: save } as unknown as OrqestriaClient, view));
  return { card, save, toggle: card.querySelector<HTMLInputElement>('[role="switch"]')! };
}
describe('PDF Studio integration tile', () => {
  it('shows enabled readiness and saves the switch', async () => {
    const f = tile(); expect(f.toggle.checked).toBe(true);
    expect(f.card.querySelector('.kb-pill--green')).not.toBeNull();
    f.toggle.checked = false; f.toggle.dispatchEvent(new Event('change'));
    expect(f.toggle.disabled).toBe(true); await tick();
    expect(f.save).toHaveBeenCalledWith({ enabled: false }); expect(f.toggle.checked).toBe(false);
    expect(f.card.classList.contains('is-inactive')).toBe(true);
  });
  it('restores the saved state and focus when a save fails', async () => {
    const f = tile(ready, vi.fn(async () => { throw new ApiError(500, 'internal', 'Disk full', undefined); })); f.toggle.focus();
    f.toggle.checked = false; f.toggle.dispatchEvent(new Event('change')); f.toggle.blur(); await tick();
    expect(f.toggle.checked).toBe(true); expect(f.toggle.disabled).toBe(false);
    expect(f.card.querySelector('[role="alert"]')?.textContent).toBe('Disk full'); expect(document.activeElement).toBe(f.toggle);
  });
  it('never marks missing resources, preview or an unavailable API as ready', () => {
    for (const view of [{ ...ready, state: 'resources_missing' as const }, { ...ready, state: 'preview_unavailable' as const }, null]) {
      const f = tile(view); expect(f.card.querySelector('.kb-pill--green')).toBeNull(); expect(f.toggle.disabled).toBe(view === null);
      expect(f.card.querySelector('.int-tile__detail')?.textContent).not.toBe('');
    }
  });
  it('uses English, Hungarian and German strings, including the switch label', () => {
    const labels: string[] = [];
    for (const locale of ['en', 'hu', 'de'] as const) { overwriteGetLocale(() => locale); const f = tile(); labels.push(f.toggle.getAttribute('aria-label')!); }
    expect(new Set(labels).size).toBe(3); expect(labels.every(Boolean)).toBe(true);
  });
});
