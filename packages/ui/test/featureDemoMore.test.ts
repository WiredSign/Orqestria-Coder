import { afterEach, expect, it, vi } from 'vitest';
import { createTeamDemo, createIntegrationsDemo, createErrorsDemo, createCatalogDemo } from '../feature-demo/moreScenes';
afterEach(() => { document.querySelectorAll('dialog').forEach(d => d.close()); document.body.replaceChildren(); vi.restoreAllMocks(); });
it('shows real team cards, model settings, personality and goals with bundled portraits', async () => {
 const fetch = vi.spyOn(globalThis, 'fetch'); const demo = await createTeamDemo(document.body);
 expect(document.querySelectorAll('.team-card')).toHaveLength(2);
 await demo.show(1); expect(document.querySelector('dialog.agent-editor[open]')).not.toBeNull();
 await demo.show(2); expect(document.querySelector<HTMLTextAreaElement>('[name=expertise]')?.value).toContain('booking');
 await vi.waitFor(() => expect(document.querySelector('.identity-preview pre')?.textContent).toContain('booking'));
 await demo.show(3); expect(document.querySelector<HTMLTextAreaElement>('[name=primaryObjective]')?.value).toContain('booking');
 await demo.show(0); expect(document.querySelector('dialog')).toBeNull(); expect(document.querySelector('img[src*="maya.webp"]')).not.toBeNull();
 expect(fetch).not.toHaveBeenCalled(); demo.destroy();
});
it('shows MCP servers and a real assignment dialog before the assigned state', async () => {
 const fetch = vi.spyOn(globalThis, 'fetch'); const demo = await createIntegrationsDemo(document.body);
 expect(document.querySelector('.int-mcp__table')).not.toBeNull();
 await demo.show(1); expect(document.querySelector('dialog.int-assign[open]')).not.toBeNull();
 await demo.show(2); expect(document.querySelector<HTMLTextAreaElement>('dialog textarea')?.value).toContain('read');
 await demo.show(3); expect(document.querySelector('dialog')).toBeNull(); expect(document.body.textContent).toContain('Orion');
 await demo.show(0); expect(document.querySelector('.int-mcp__table')).not.toBeNull(); expect(fetch).not.toHaveBeenCalled(); demo.destroy();
});
it('groups error occurrences, links a task and keeps resolved tickets in All', async () => {
 const fetch = vi.spyOn(globalThis, 'fetch'); const demo = await createErrorsDemo(document.body);
 expect(document.querySelectorAll('.err-row--open')).toHaveLength(2);
 await demo.show(1); expect(document.querySelector('.err-row--open .err-row__count')?.textContent).toBe('12');
 await demo.show(2); expect(document.querySelector('button.err-row__main')).not.toBeNull();
 await demo.show(3); expect(document.querySelector('.err-row--resolved')).not.toBeNull();
 await demo.show(0); expect(document.querySelector('.err-row--resolved')).toBeNull(); expect(fetch).not.toHaveBeenCalled(); demo.destroy();
});
it('browses sample catalog packages, filters teams, previews and shows the installed library offline', async () => {
 const fetch = vi.spyOn(globalThis, 'fetch'); const demo = await createCatalogDemo(document.body);
 expect(document.querySelectorAll('.catalog-browser-card')).toHaveLength(3);
 await demo.show(1); expect(document.querySelectorAll('.catalog-browser-card')).toHaveLength(1);
 await demo.show(2); expect(document.querySelector('dialog[open] .catalog-counts')).not.toBeNull();
 await demo.show(3); expect(document.querySelector<HTMLElement>('#catalog-panel-library')?.hidden).toBe(false);
 expect(document.querySelector('#catalog-panel-library')?.textContent).toContain('Booking');
 await demo.show(0); expect(document.querySelector('dialog')).toBeNull(); expect(fetch).not.toHaveBeenCalled(); demo.destroy();
});
