import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { windowChromeOptions } from '../src/windowConfig.ts';

const pkg = join(import.meta.dirname, '..');

describe('the window without a title bar', () => {
  it('moves by the start screen too', () => {
    expect(readFileSync(join(pkg, 'assets', 'splash.html'), 'utf8')).toContain('<link rel="stylesheet" href="window.css" />');
    expect(readFileSync(join(pkg, 'assets', 'window.css'), 'utf8')).toMatch(/html \{[^}]*-webkit-app-region: drag/);
  });

  it('tells its page that the title bar is hidden', () => {
    expect(readFileSync(join(pkg, 'src', 'preload.ts'), 'utf8')).toMatch(/hiddenTitleBar: true/);
  });

  it('uses hidden inset traffic lights and frosted glass on macOS and standard native frame on Windows', () => {
    expect(windowChromeOptions('darwin')).toEqual({
      titleBarStyle: 'hidden',
      trafficLightPosition: { x: 15, y: 7 },
      vibrancy: 'fullscreen-ui',
      visualEffectState: 'active',
      backgroundColor: '#00000000',
    });
    expect(windowChromeOptions('win32')).toEqual({});
    expect(readFileSync(join(pkg, 'src', 'main.ts'), 'utf8')).toMatch(/nativeTheme\.themeSource = 'light'/);
  });
});
