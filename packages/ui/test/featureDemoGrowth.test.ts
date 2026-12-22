import { afterEach, expect, it, vi } from 'vitest';
import { createIntakeDemo, createWorkflowDemo, createCapacityDemo } from '../feature-demo/growthScenes';
afterEach(() => { document.querySelectorAll('dialog').forEach(d => d.close()); document.body.replaceChildren(); vi.restoreAllMocks(); });
for (const [name, create, selector] of [
 ['intake', createIntakeDemo, '#project-intake'], ['workflow', createWorkflowDemo, '.wf-card'], ['capacity', createCapacityDemo, '.quota-chip'],
] as const) it(`${name}: shows four distinct actual UI states without network and resets`, async () => {
 const fetch = vi.spyOn(globalThis, 'fetch'); const host = document.createElement('div'); document.body.append(host);
 const demo = await create(host); expect(document.querySelector(selector)).not.toBeNull();
 const snapshots = new Set<string>();
 for (let phase=0;phase<4;phase++) { await demo.show(phase); snapshots.add(document.body.textContent + ':' + document.querySelectorAll('input:checked').length); }
 expect(snapshots.size).toBe(4);
 if(name==='intake') expect(document.querySelector('[data-intake-create]')).not.toBeNull();
 if(name==='workflow') expect(document.querySelector('[data-card="testing"]')?.textContent).toContain('Waits for your approval');
 if(name==='capacity') expect(document.querySelector('.quota-panel [aria-label="Orion"]')).not.toBeNull();
 await demo.show(0); expect(document.querySelector(selector)).not.toBeNull(); expect(fetch).not.toHaveBeenCalled(); demo.destroy();
 expect(document.querySelector('dialog')).toBeNull();
});
