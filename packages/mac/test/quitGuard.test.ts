import { describe, expect, it } from 'vitest';
import { quitPrompt } from '../src/quitGuard.ts';
import { shellTexts } from '../src/texts.ts';

const t = shellTexts('en');

describe('quitting while agents work', () => {
  it('asks nothing when no agent works', () => {
    expect(quitPrompt(t, { running: 0, waiting: 0 })).toBeNull();
  });

  it('asks first while agents work, and says their work goes on later', () => {
    expect(quitPrompt(t, { running: 2, waiting: 0 })).toEqual({
      message: 'Agents are still working.',
      detail: 'Their work continues the next time Orqestria starts.',
      buttons: ['Quit anyway', 'Cancel'],
    });
  });

  it('asks too while an agent waits for its turn', () => {
    expect(quitPrompt(t, { running: 0, waiting: 1 })).not.toBeNull();
  });
});
