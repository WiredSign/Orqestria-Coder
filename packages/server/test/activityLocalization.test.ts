import { describe, expect, it } from 'vitest';
import { describeActivity } from '../src/execution/backend.ts';
import { withLocale } from '../src/locale.ts';

const toolEvent = (name: string) => JSON.stringify({ step_update: { step_type: 'tool', tool_name: name } });
describe('localized provider activity', () => {
  it.each([
    ['en', 'Running a command', 'Reading files', 'Searching the web', 'Editing files', 'Using a tool: custom tool'],
    ['hu', 'Parancs futtatása', 'Fájlok olvasása', 'Keresés az interneten', 'Fájlok szerkesztése', 'Eszköz használata: custom tool'],
    ['de', 'Befehl wird ausgeführt', 'Dateien werden gelesen', 'Web wird durchsucht', 'Dateien werden bearbeitet', 'Tool wird verwendet: custom tool'],
  ] as const)('%s translates native activity from all providers', (locale, command, read, search, edit, other) => {
    withLocale(locale, () => {
      expect(describeActivity(toolEvent('run_command'))).toBe(command);
      expect(describeActivity(toolEvent('read_file'))).toBe(read);
      expect(describeActivity(toolEvent('search_web'))).toBe(search);
      expect(describeActivity(toolEvent('custom_tool'))).toBe(other);
      expect(describeActivity(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }))).toBe(read);
      expect(describeActivity(JSON.stringify({ type: 'item.started', item: { type: 'file_change' } }))).toBe(edit);
      expect(describeActivity(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } }))).toBe(command);
    });
  });

  it.each([
    ['en', 'Creating an image', 'Using a tool: create issue'],
    ['hu', 'Kép készítése', 'Eszköz használata: create issue'],
    ['de', 'Bild wird erstellt', 'Tool wird verwendet: create issue'],
  ] as const)('%s shows MCP tools by a readable name', (locale, image, other) => {
    withLocale(locale, () => {
      expect(describeActivity(toolEvent('mcp__orqestria_images__generate_image'))).toBe(image);
      expect(describeActivity(toolEvent('mcp__linear__create_issue'))).toBe(other);
    });
  });

  it('ignores machine-structured JSON or code fences in agent text while keeping human summaries and prose', () => {
    const claudeText = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const codexText = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
    const goalText = (text: string) => JSON.stringify({ method: 'item/completed', params: { item: { type: 'agentMessage', text } } });

    for (const wrap of [claudeText, codexText, goalText]) {
      expect(describeActivity(wrap('{\n  "items": [\n    { "key": "api" }\n  ]\n}'))).toBeNull();
      expect(describeActivity(wrap('[\n  { "lead": "Dex", "dependsOn": [] }\n]'))).toBeNull();
      expect(describeActivity(wrap('```json\n{\n  "items": []\n}\n```'))).toBeNull();
      expect(describeActivity(wrap('```orqestria-checks\n[]\n```'))).toBeNull();
      expect(describeActivity(wrap('{\n  "verdict": "approved",\n  "summary": "Clean merge resolution, all checks pass.",\n  "findings": []\n}'))).toBe(
        'Clean merge resolution, all checks pass.',
      );
      expect(describeActivity(wrap('```json\n{\n  "verdict": "approved",\n  "summary": "Looks good."\n}\n```'))).toBe('Looks good.');
      expect(describeActivity(wrap('Here is the plan.\n```orqestria-task-spec\n{"title":"Demo"}\n```'))).toBe('Here is the plan.');
    }
  });
});
