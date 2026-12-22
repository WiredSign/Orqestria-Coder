import { afterEach, expect, it, vi } from 'vitest';
import { createRepositoryDemo, createLaunchDemo } from '../feature-demo/startScenes';
afterEach(() => { document.querySelectorAll('dialog').forEach(d => d.close()); document.body.replaceChildren(); vi.restoreAllMocks(); });
it('previews a repository, fills a destination, creates offline and resets', async () => {
 const fetch = vi.spyOn(globalThis, 'fetch'); const demo = await createRepositoryDemo(document.body);
 expect(document.querySelector('.catalog-repository-source')).not.toBeNull();
 await demo.show(1); expect(document.querySelector<HTMLInputElement>('#catalog-repository-parent')?.value).toContain('/Projects');
 await demo.show(2); expect(document.querySelector('form')?.getAttribute('aria-busy')).toBe('true');
 await demo.show(3); expect(document.querySelector('form')?.getAttribute('aria-busy')).toBe('false');
 expect(document.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
 await demo.show(0); expect(document.querySelector<HTMLInputElement>('#catalog-repository-parent')?.value).toBe('');
 expect(fetch).not.toHaveBeenCalled(); demo.destroy();
});
it('renders the real launch plan, preparation, service startup and running states offline', async () => {
 const fetch = vi.spyOn(globalThis, 'fetch'); const demo = await createLaunchDemo(document.body);
 const states: string[] = [];
 for (let phase = 0; phase < 4; phase++) { await demo.show(phase); expect(document.querySelector('dialog.launch[open]')).not.toBeNull(); states.push(document.querySelector('dialog')!.textContent!); }
 expect(new Set(states).size).toBe(4);
 expect(document.querySelector('a[href="http://localhost:4310"]')).not.toBeNull();
 await demo.show(0); expect(document.querySelectorAll('dialog')).toHaveLength(1);
 expect(fetch).not.toHaveBeenCalled(); demo.destroy(); expect(document.querySelector('dialog')).toBeNull();
});
