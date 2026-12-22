/**
 * Quitting, or installing a new version, while agents work asks first (Mac app design, "Decisions").
 * Their work is not lost: the runtime requeues interrupted attempts when it starts again.
 */
import type { ShellTexts } from './texts.ts';

export function quitPrompt(t: ShellTexts, agents: { running: number; waiting: number }): { message: string; detail: string; buttons: [string, string] } | null {
  if (agents.running + agents.waiting === 0) return null;
  return { message: t.quitBusyMessage, detail: t.quitBusyDetail, buttons: [t.quitAnyway, t.cancel] };
}
