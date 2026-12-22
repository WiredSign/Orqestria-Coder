import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiPresence } from '../src/presence/ai-presence';

const agent = { id: 'leo', name: 'Leo' };
const presences: AiPresence[] = [];
const enoughData = Object.getOwnPropertyDescriptor(HTMLMediaElement, 'HAVE_ENOUGH_DATA');

// happy-dom omits the browser's media readiness constants.
beforeAll(() => { Object.defineProperty(HTMLMediaElement, 'HAVE_ENOUGH_DATA', { configurable: true, value: 4 }); });
afterAll(() => {
  if (enoughData) Object.defineProperty(HTMLMediaElement, 'HAVE_ENOUGH_DATA', enoughData);
  else Reflect.deleteProperty(HTMLMediaElement, 'HAVE_ENOUGH_DATA');
});

function fixture(reducedMotion = false) {
  const page = document.body.appendChild(document.createElement('section'));
  const board = page.appendChild(document.createElement('div'));
  const from = board.appendChild(document.createElement('div'));
  const to = board.appendChild(document.createElement('div'));
  const card = from.appendChild(document.createElement('article'));
  card.className = 'kanban-card';
  card.dataset.taskId = 'task';
  vi.spyOn(board, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 600));
  vi.spyOn(card, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 50, 250, 160));
  const presence = new AiPresence({ board, reducedMotion: () => reducedMotion });
  presences.push(presence);
  return { page, board, card, to, presence };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  // happy-dom has no decoder. Exercise the real media element with a loaded sample.
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4);
});

afterEach(() => {
  for (const presence of presences.splice(0)) presence.destroy();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('agent task pickup sound', () => {
  it('plays the selected sample quietly once at pickup, not on approach or drop', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { presence, card, to } = fixture();
    const approach = presence.moveToCard(agent, card);
    await vi.advanceTimersByTimeAsync(1500);
    await approach;
    expect(play).not.toHaveBeenCalled();

    const move = presence.dragCardTo(agent, card, to);
    expect(play).toHaveBeenCalledOnce();
    const audio = play.mock.instances[0] as HTMLMediaElement;
    expect(audio.src).toMatch(/\/eger-valodi-halkabb\.mp3$/);
    expect(audio.volume).toBeGreaterThan(0);
    expect(audio.volume).toBeLessThanOrEqual(0.08);
    expect(document.querySelector('.ai-cursor.is-visible.is-dragging')).not.toBeNull();
    expect(card.parentElement).toBe(to);
    await vi.advanceTimersByTimeAsync(1600);
    await move;
    expect(play).toHaveBeenCalledOnce();
  });

  it.each(['other page', 'hidden tab', 'unfocused window', 'reduced motion', 'detached board', 'hidden card', 'offscreen card', 'collapsed board'])
  ('keeps %s silent while still applying the move', async (condition) => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { presence, page, board, card, to } = fixture(condition === 'reduced motion');
    if (condition === 'other page') page.hidden = true;
    if (condition === 'hidden tab') vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    if (condition === 'unfocused window') vi.mocked(document.hasFocus).mockReturnValue(false);
    if (condition === 'detached board') page.remove();
    if (condition === 'hidden card') card.hidden = true;
    if (condition === 'offscreen card') vi.mocked(card.getBoundingClientRect).mockReturnValue(new DOMRect(1200, 50, 250, 160));
    if (condition === 'collapsed board') vi.mocked(board.getBoundingClientRect).mockReturnValue(new DOMRect());
    const move = presence.dragCardTo(agent, card, to);
    await vi.advanceTimersByTimeAsync(1600);
    await move;
    expect(play).not.toHaveBeenCalled();
    expect(card.parentElement).toBe(to);
  });

  it('does not queue a click while the sample is still loading', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const ready = vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(0);
    const { presence, card, to } = fixture();
    const move = presence.dragCardTo(agent, card, to);
    await vi.advanceTimersByTimeAsync(100);
    ready.mockReturnValue(4);
    await vi.advanceTimersByTimeAsync(1500);
    await move;
    expect(play).not.toHaveBeenCalled();
    const nextMove = presence.dragCardTo(agent, card, to);
    expect(play).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1600);
    await nextMove;
  });

  it('does not layer concurrent agent clicks on top of each other', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { presence, card, to } = fixture();
    const second = card.parentElement!.appendChild(card.cloneNode(true)) as HTMLElement;
    vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(50, 250, 250, 160));
    const moves = [presence.dragCardTo(agent, card, to), presence.dragCardTo({ id: 'maya', name: 'Maya' }, second, to)];
    expect(play).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1600);
    await Promise.all(moves);
    expect(card.parentElement).toBe(to);
    expect(second.parentElement).toBe(to);
  });

  it.each(['other page', 'hidden tab', 'window blur', 'destroy'])('stops the sound on %s and does not replay it on return', async (condition) => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { presence, page, card, to } = fixture();
    const move = presence.dragCardTo(agent, card, to);
    expect(play).toHaveBeenCalledOnce();
    const audio = play.mock.instances[0] as HTMLMediaElement;
    expect(audio.paused).toBe(false);
    if (condition === 'other page') page.hidden = true;
    if (condition === 'hidden tab') {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
    }
    if (condition === 'window blur') window.dispatchEvent(new Event('blur'));
    if (condition === 'destroy') presence.destroy();
    await vi.advanceTimersByTimeAsync(32);
    expect(audio.paused).toBe(true);
    page.hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(1600);
    await move;
    expect(play).toHaveBeenCalledOnce();
  });

  it('keeps the board move working when audio playback is blocked', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockRejectedValue(new DOMException('Autoplay blocked', 'NotAllowedError'));
    const { presence, card, to } = fixture();
    const move = presence.dragCardTo(agent, card, to);
    await vi.advanceTimersByTimeAsync(1600);
    await move;
    expect(play).toHaveBeenCalledOnce();
    expect(card.parentElement).toBe(to);
    expect(card.classList.contains('kanban-ghost')).toBe(false);
  });

  it('keeps working-presence movements and new-card reveals silent', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play');
    const { presence, card } = fixture();
    presence.startWorking(agent, 'task');
    await vi.advanceTimersByTimeAsync(2000);
    presence.stopWorking(agent.id, 'task');
    const reveal = presence.revealCard(agent, null, card);
    await vi.advanceTimersByTimeAsync(1800);
    await reveal;
    expect(play).not.toHaveBeenCalled();
  });
});
