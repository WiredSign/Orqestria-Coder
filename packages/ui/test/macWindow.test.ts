// @vitest-environment happy-dom
/**
 * Inside the Mac app the window has no title bar: its buttons sit at the top of the sidebar, so the
 * page makes room for them and lets the window be moved by its top. Only when the app says so: an
 * older app, or a browser, keeps the page as it is.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { followMacWindow } from '../app/macWindow';
import type { ShellBridge } from '../app/updateActions';

const bridge = (extra: Partial<ShellBridge> = {}): ShellBridge => ({ canInstallUpdates: () => false, installUpdate: () => undefined, downloadUpdate: () => undefined, ...extra });

describe('the page inside the Mac app', () => {
  it('makes room for the window buttons when the app hides its title bar', () => {
    const root = document.createElement('html');
    followMacWindow(bridge({ hiddenTitleBar: true }), root);
    expect(root.dataset.window).toBe('mac');
  });

  it('stays as it is in a browser and in an app that keeps its title bar', () => {
    const browser = document.createElement('html');
    followMacWindow(undefined, browser);
    expect(browser.dataset.window).toBeUndefined();
    const older = document.createElement('html');
    followMacWindow(bridge(), older);
    expect(older.dataset.window).toBeUndefined();
  });

  it('keeps the sidebar header as tall as the top bar, and leaves every control clickable', () => {
    const css = readFileSync(join(import.meta.dirname, '..', 'src', 'sidebar.css'), 'utf8');
    expect(css).toMatch(/:root\[data-window="mac"\] \.cai-brand \{[^}]*height: calc\(var\(--cai-topbar-height\) - var\(--cai-window-buttons\)\)/);
    // The project switcher keeps the same distance below the logo as in a browser.
    expect(css).toMatch(/:root\[data-window="mac"\] \.cai-brand \{[^}]*margin-bottom: 14px/);
    // Folded, the sidebar leaves 15 points on both sides of the 52-point window buttons (packages/mac/src/main.ts WINDOW_BUTTONS).
    expect(css).toMatch(/:root\[data-window="mac"\] \{[^}]*--cai-sidebar-collapsed-width: 82px/);
    // Its parts grow with it, and a hovered item still opens its wide flyout.
    expect(css).toMatch(/:root\[data-window="mac"\] \.cai-app\[data-sidebar-size="sm"\] \.cai-brand__mark \{[^}]*width: 38px/);
    expect(css).toMatch(/:root\[data-window="mac"\] \.cai-app\[data-sidebar-size="sm"\] \.cai-nav li:hover > a,[^{]*\{[^}]*width: 220px/);
    // So does New task: opened out, its icon stays where it was.
    expect(css).toMatch(/:root\[data-window="mac"\] \.cai-app\[data-sidebar-size="sm"\] \.cai-cta:hover \.cai-cta__button,[^{]*\{[^}]*padding: 13px;/);
    expect(css).toMatch(/:root\[data-window="mac"\] \.cai-topbar > :not\(\.cai-topbar__spacer\) \{[^}]*-webkit-app-region: no-drag/);
  });
});
