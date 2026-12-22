import { describe, expect, it } from 'vitest';
import { responsibilityTable } from '../app/hub/responsibilities';

describe('the responsibility table of a plan', () => {
  it('shows each area with its owner, reviewer and evidence as text, and nothing without areas', () => {
    const box = document.createElement('div');
    box.append(...responsibilityTable([{ area: '<b>Dosage rules</b>', owner: 'Aria', reviewer: 'Maya', evidence: 'Worked examples' }]));
    expect([...box.querySelectorAll('tbody tr > *')].map((cell) => cell.textContent)).toEqual(['<b>Dosage rules</b>', 'Aria', 'Maya', 'Worked examples']);
    expect(box.querySelectorAll('thead th')).toHaveLength(4);
    expect(responsibilityTable(undefined)).toEqual([]);
  });
});
