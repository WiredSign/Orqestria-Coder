import { describe, expect, it } from 'vitest';
import { namedTeammates, sentenceNaming } from '../src/workflow/namedTeammates.ts';

const team = [{ id: 'c', name: 'Cleo' }, { id: 'd', name: 'Dex' }, { id: 'l', name: 'Leo' }, { id: 'p', name: 'Cleopatra' }];
const description = 'Tervezd meg a határokat. A rész végén Cleo vezeti a lezárást; Dex ellenőrzi. Nem készül séma.';

describe('namedTeammates', () => {
  it('finds the teammates the description names as whole words, in order of first mention', () => {
    expect(namedTeammates(description, team)).toEqual([{ id: 'c', name: 'Cleo' }, { id: 'd', name: 'Dex' }]);
  });

  it('does not match a name inside another word, and lists a name once', () => {
    expect(namedTeammates('Cleopatra és Leopold döntenek; Cleopatra zár.', team)).toEqual([{ id: 'p', name: 'Cleopatra' }]);
    expect(namedTeammates('Dex, majd Dex újra.', team)).toEqual([{ id: 'd', name: 'Dex' }]);
  });
});

describe('sentenceNaming', () => {
  it('returns the first sentence that names the teammate, trimmed', () => {
    expect(sentenceNaming(description, 'Cleo')).toBe('A rész végén Cleo vezeti a lezárást; Dex ellenőrzi.');
    expect(sentenceNaming(description, 'Leo')).toBeNull();
  });
});
