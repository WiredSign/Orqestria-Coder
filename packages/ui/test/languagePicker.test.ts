import { describe, expect, it, vi } from 'vitest';
import { languageCard } from '../app/languagePicker';

describe('languageCard', () => {
  it('lists each language in its own name with the current one selected', () => {
    const card = languageCard(() => undefined);
    const options = [...card.querySelectorAll('option')];
    expect(options.map((o) => [o.value, o.textContent])).toEqual([['en', 'English'], ['hu', 'Magyar'], ['de', 'Deutsch']]);
    expect(card.querySelector('select')!.value).toBe('en');
    expect(card.querySelector('h2')!.textContent).toBe('Language');
  });

  it('switches to the language picked', () => {
    const change = vi.fn();
    const card = languageCard(change);
    const select = card.querySelector('select')!;
    select.value = 'de';
    select.dispatchEvent(new Event('change'));
    expect(change).toHaveBeenCalledWith('de');
  });
});
