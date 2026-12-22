/**
 * The start sound (assets/startSound.js) on a cold start. It plays in a hidden window of its own:
 * on the start screen it stopped halfway, as soon as the runtime's page replaced that screen.
 */

/** How long the sound and its echo ring; then its window goes. */
export const START_SOUND_MS = 3000;

export interface SoundWindow {
  loadFile(page: string): Promise<unknown>;
  isDestroyed(): boolean;
  destroy(): void;
}

export function playStartSound(open: () => SoundWindow, page: string, later: (fn: () => void, ms: number) => unknown = setTimeout): void {
  const sound = open();
  sound.loadFile(page).catch(() => undefined);
  later(() => {
    if (!sound.isDestroyed()) sound.destroy();
  }, START_SOUND_MS);
}
