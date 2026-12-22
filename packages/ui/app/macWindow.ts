/**
 * Inside the Mac app the window has no title bar (packages/mac/src/main.ts): its buttons sit in a
 * strip at the top of the sidebar, which pushes the brand down, and the window moves by that strip
 * and the top bar (sidebar.css, `[data-window="mac"]`). Only when the app says so: an older app, or
 * a browser, keeps the page as it is.
 */
import type { ShellBridge } from './updateActions';

export function followMacWindow(bridge: ShellBridge | undefined, root: HTMLElement = document.documentElement): void {
  if (bridge?.hiddenTitleBar) root.dataset.window = 'mac';
}
