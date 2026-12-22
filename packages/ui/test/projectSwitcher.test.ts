import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n';
import { ProjectSwitcher } from '../src/render/projectSwitcher';
import type { Project } from '../src/types';

const many: Project[] = [
  { id: 'p1', name: 'billing-api', runningCount: 2, blockedCount: 1 },
  { id: 'p2', name: 'content-studio' },
  { id: 'p3', name: 'Orqestria workspace' },
  { id: 'p4', name: 'orqestria' },
  { id: 'p5', name: 'case-finder' },
  { id: 'p6', name: 'hibabejelentő' },
];

let switcher: ProjectSwitcher | null = null;
afterEach(() => {
  switcher?.destroy();
  switcher = null;
});

function mount(projects: Project[], onSelect = vi.fn()) {
  switcher = new ProjectSwitcher({ projects, activeId: 'p1', messages: en, onSelect, onCreate: vi.fn() });
  document.body.appendChild(switcher.el);
  return { el: switcher.el, onSelect };
}

const key = (target: Element, k: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));

describe('ProjectSwitcher', () => {
  it('shows the active project with live status instead of a member count', () => {
    const { el } = mount(many);
    expect(el.querySelector('.project-switcher__name')?.textContent).toBe('billing-api');
    expect(el.querySelector('.project-switcher__status')?.textContent).toBe('2 running1 blocked');
    expect(el.querySelector('[aria-current="true"]')?.getAttribute('data-project-id')).toBe('p1');
  });

  it('shows the search box only from six projects', () => {
    expect(mount(many.slice(0, 5)).el.querySelector('.project-switcher__search')).toBeNull();
    switcher?.destroy();
    expect(mount(many).el.querySelector('.project-switcher__search input')?.getAttribute('aria-label')).toBe('Search projects…');
  });

  it('opens, filters accent-insensitively and selects the first match with Enter', () => {
    const { el, onSelect } = mount(many);
    const button = el.querySelector<HTMLButtonElement>('.project-switcher__button')!;
    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const input = el.querySelector<HTMLInputElement>('.project-switcher__search input')!;
    input.value = 'HIBABEJELENTO';
    input.dispatchEvent(new Event('input'));
    const visible = Array.from(el.querySelectorAll('.project-switcher__list li')).filter((li) => !(li as HTMLElement).hidden);
    expect(visible).toHaveLength(1);
    key(input, 'Enter');
    expect(onSelect).toHaveBeenCalledWith('p6');
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('Escape clears a non-empty search first, then closes', () => {
    const { el } = mount(many);
    el.querySelector<HTMLButtonElement>('.project-switcher__button')!.click();
    const input = el.querySelector<HTMLInputElement>('.project-switcher__search input')!;
    input.value = 'zzz';
    input.dispatchEvent(new Event('input'));
    expect(el.querySelector<HTMLElement>('.project-switcher__empty')?.hidden).toBe(false);
    key(input, 'Escape');
    expect(input.value).toBe('');
    expect(el.querySelector<HTMLElement>('.project-switcher__menu')?.hidden).toBe(false);
    key(input, 'Escape');
    expect(el.querySelector<HTMLElement>('.project-switcher__menu')?.hidden).toBe(true);
  });

  it('does not call onSelect for the already active project', () => {
    const { el, onSelect } = mount(many);
    el.querySelector<HTMLButtonElement>('.project-switcher__button')!.click();
    el.querySelector<HTMLButtonElement>('[data-project-id="p1"]')!.click();
    expect(onSelect).not.toHaveBeenCalled();
  });
});
