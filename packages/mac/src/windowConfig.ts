import type { BrowserWindowConstructorOptions } from 'electron';

/**
 * Where the window's buttons sit on macOS: centred in the 28-point strip at the top of the sidebar,
 * with 15 points on both sides of them in the folded, 82-point sidebar (packages/ui/src/sidebar.css).
 */
export const WINDOW_BUTTONS = { x: 15, y: 7 } as const;

/**
 * Platform-specific window frame options: macOS uses a hidden title bar with inset traffic lights
 * and the system's frosted sidebar glass behind a transparent page (the sidebar lets it through,
 * packages/ui/src/sidebar.css); Windows uses the native OS window frame.
 */
export function windowChromeOptions(
  platform: NodeJS.Platform = process.platform,
): Pick<BrowserWindowConstructorOptions, 'titleBarStyle' | 'trafficLightPosition' | 'vibrancy' | 'visualEffectState' | 'backgroundColor'> {
  if (platform === 'darwin') {
    return {
      titleBarStyle: 'hidden',
      trafficLightPosition: WINDOW_BUTTONS,
      vibrancy: 'fullscreen-ui',
      visualEffectState: 'active',
      backgroundColor: '#00000000',
    };
  }
  return {};
}
