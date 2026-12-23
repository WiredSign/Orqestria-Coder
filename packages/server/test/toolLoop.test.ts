import { describe, expect, it } from 'vitest';
import { ToolLoopWatch } from '../src/execution/toolLoop.ts';

const claudeCall = (id: string, command: string, output: string) => [
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } }),
];
const agyStep = (index: number, tool: string, parameters: unknown, output: string) =>
  JSON.stringify({ event: 'step_update', step_update: { step_index: index, state: 'DONE', step_type: 'tool', tool_name: tool, tool_info: { parameters, output } } });
const codexItem = (id: string, command: string, output: string) =>
  JSON.stringify({ type: 'item.completed', item: { id, type: 'command_execution', command, aggregated_output: output, exit_code: 1, status: 'failed' } });

function watch(lines: string[], stepMs = 5_000) {
  let clock = 0;
  const loopWatch = new ToolLoopWatch({ now: () => clock });
  let found = null;
  for (const line of lines) {
    clock += stepMs;
    found = loopWatch.feed(line) ?? found;
  }
  return found;
}

describe('ToolLoopWatch', () => {
  it('finds a Claude Code run that makes the same call and gets the same answer back ten times', () => {
    const lines = Array.from({ length: 10 }, (_, i) => claudeCall(`t${i}`, 'npm test', 'Error: missing module')).flat();
    expect(watch(lines)).toEqual({ calls: 10, tool: 'Bash' });
    expect(watch(lines.slice(0, 18))).toBeNull();
  });

  it('finds an Antigravity cycle of two calls repeated, and a Codex command repeated', () => {
    const agy = Array.from({ length: 10 }, (_, i) => [agyStep(2 * i, 'view_file', { Path: '/a.ts' }, 'same'), agyStep(2 * i + 1, 'run_command', { CommandLine: 'make' }, 'fails')]).flat();
    expect(watch(agy)).toEqual({ calls: 20, tool: 'run_command' });
    expect(watch(Array.from({ length: 10 }, (_, i) => codexItem(`i${i}`, 'pytest', 'E ImportError')))).toEqual({ calls: 10, tool: 'command_execution' });
  });

  it('does not call a run looped on Codex calls whose stream names neither input nor result', () => {
    // Seen 2026-12-18: Codex reports view_image as {type, tool} only, so ten different screenshots looked like one call.
    const bare = (id: string) => JSON.stringify({ type: 'item.completed', item: { id, type: 'tool_call', tool: 'view_image' } });
    expect(watch(Array.from({ length: 12 }, (_, i) => bare(`v${i}`)))).toBeNull();
    const mixed = Array.from({ length: 10 }, (_, i) => [bare(`v${i}`), codexItem(`i${i}`, 'pytest', 'E ImportError')]).flat();
    expect(watch(mixed)).toEqual({ calls: 10, tool: 'command_execution' });
  });

  it('does not call a run looped when its calls are only acknowledged, unless they go on and on', () => {
    // Seen 2026-12-17 to 12-23: ten Tab presses of a keyboard check, each answered {"outcome":"done"}, ended five runs.
    const press = (i: number) => [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `p${i}`, name: 'mcp__orqestria_browser__browser_press', input: { key: 'Tab' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `p${i}`, content: [{ type: 'text', text: '{"outcome":"done"}' }] }] } }),
    ];
    const presses = (count: number) => Array.from({ length: count }, (_, i) => press(i)).flat();
    expect(watch(presses(40), 200)).toBeNull();
    expect(watch(presses(100), 200)).toEqual({ calls: 100, tool: 'mcp__orqestria_browser__browser_press' });
    // Another tool, another CLI: a volume key of a phone.
    const codex = Array.from({ length: 40 }, (_, i) => JSON.stringify({ type: 'item.completed', item: { id: `m${i}`, type: 'mcp_tool_call', server: 'phone', tool: 'volume_up', arguments: {}, result: { content: [{ type: 'text', text: '{"ok":true}' }] }, status: 'completed' } }));
    expect(watch(codex, 200)).toBeNull();
    // A look at the page that never changes between the presses is a loop as before.
    const looked = Array.from({ length: 10 }, (_, i) => [...press(i), ...claudeCall(`l${i}`, 'curl localhost', 'Error 500')]).flat();
    expect(watch(looked, 200)).toEqual({ calls: 20, tool: 'Bash' });
  });

  it('leaves polling alone: a result that changes, or calls that wait between them', () => {
    const growing = Array.from({ length: 12 }, (_, i) => claudeCall(`t${i}`, 'tail build.log', `line ${i}`)).flat();
    expect(watch(growing)).toBeNull();
    const waiting = Array.from({ length: 12 }, (_, i) => claudeCall(`t${i}`, 'sleep 30; tail build.log', 'still building')).flat();
    expect(watch(waiting, 30_000)).toBeNull();
  });

  it('does not count calls that differ only in where they read', () => {
    const reads = Array.from({ length: 12 }, (_, i) => agyStep(i, 'read_file', { Path: '/p.md', StartLine: i * 100 }, '14535 lines'));
    expect(watch(reads)).toBeNull();
  });
});
