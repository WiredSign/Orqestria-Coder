/**
 * The browser instruction a run gets. 2026-11-30: an agent asked the person in English, inside a
 * Hungarian page, to type the project's address into its tab and click its buttons — steps its own
 * tools do, because nothing told it that opening a local address starts the project.
 */
import { describe, expect, it } from 'vitest';
import { browserPromptLine } from '../src/browser/tools.ts';

describe('the browser instruction', () => {
  it('names the language the person reads', () => {
    expect(browserPromptLine('workspace_write', [], 'hu')).toContain('in Hungarian');
    expect(browserPromptLine('read_only', [], 'de')).toContain('in German');
  });

  it('lets the agent open the project itself and keeps the person for what only they can do', () => {
    const line = browserPromptLine('workspace_write', [], 'en');
    expect(line).toContain('starts the project');
    expect(line).toContain('Never hand the person a step');
  });

  it('tells every run how to see a page at a size and keep a picture, instead of building its own tools', () => {
    for (const line of [browserPromptLine('workspace_write'), browserPromptLine('read_only'), browserPromptLine('workspace_write', [], 'en', true)]) {
      expect(line).toContain('browser_resize');
      expect(line).toContain('keep');
      expect(line).toContain('never build');
    }
  });
});
