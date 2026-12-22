import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { addArgs, installSupport, validateSpec, type runProcess } from '@orqestria/providers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectMcpPresets, checkUnityEditor, prepareSupabaseMcp } from '../src/mcpPresets.ts';

// These fixtures contain only metadata files, never a database.
const dirs: string[] = [];
function project(version = '6000.3.1f1', pipeline = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orqestria-mcp-presets-'))); dirs.push(dir);
  mkdirSync(join(dir, 'ProjectSettings')); mkdirSync(join(dir, 'Packages'));
  writeFileSync(join(dir, 'ProjectSettings/ProjectVersion.txt'), `m_EditorVersion: ${version}\n`);
  writeFileSync(join(dir, 'Packages/manifest.json'), JSON.stringify({ dependencies: pipeline ? { 'com.unity.pipeline': '1.0.0' } : {} }));
  return dir;
}
const findBinary = async () => '/usr/local/bin/tool';
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });

describe('project-aware MCP presets', () => {
  it('requires a Supabase project before preparing a connection', async () => {
    const view = await inspectMcpPresets(project(), { findBinary });
    expect(view.presets.find(p => p.name === 'Supabase')).toMatchObject({ spec: null });
  });

  it('builds distinct Supabase connections with read-only diagnostic scope and no credentials', () => {
    const spec = prepareSupabaseMcp(' abcdefghijklmnopqrst ');
    expect(spec).toEqual({ name: 'supabase-abcdefghijklmnopqrst', kind: 'remote', url: 'https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true&features=database%2Cdebugging%2Cdocs', claudeScope: 'local' });
    expect(validateSpec(spec)).toEqual([]);
    expect(addArgs('codex', spec)).toEqual(['mcp', 'add', 'supabase-abcdefghijklmnopqrst', '--url', spec.url]);
    expect(prepareSupabaseMcp('anotherprojectabcdef').name).not.toBe(spec.name);
  });

  it.each(['', 'abc123', 'ABCDEFGHIJKLMNOPQRST', 'https://abcdefghijklmnopqrst.supabase.co', 'abcdefghijklmnopqrst&read_only=false', 'sb_secret_private_key'])('rejects invalid Supabase project input without echoing it: %s', input => {
    expect(() => prepareSupabaseMcp(input)).toThrow();
    try { prepareSupabaseMcp(input); } catch (error) {
      expect(error).toMatchObject({ code: 'validation_error' });
      if (input) expect((error as Error).message).not.toContain(input);
    }
  });

  it('prepares GitHub stdio for every supported CLI only when its executable is available', async () => {
    const root = project();
    const ready = await inspectMcpPresets(root, { findBinary });
    const github = ready.presets.find(p => p.name === 'GitHub');
    expect(github).toBeDefined();
    expect(github!.spec).not.toBeNull();
    const spec = github!.spec!;
    expect(validateSpec(spec)).toEqual([]);
    for (const provider of github!.providers) {
      expect(installSupport(provider, spec)).toEqual({ ok: true });
      expect(addArgs(provider, spec).slice(-3)).toEqual(['--', 'github-mcp-server', 'stdio']);
    }
    expect(github!.providers).toEqual(['claude-code', 'codex', 'antigravity']);
    expect(addArgs('codex', spec)).toEqual(['mcp', 'add', 'github', '--', 'github-mcp-server', 'stdio']);
    expect(spec.env ?? []).toEqual([]);
    expect(spec.headers ?? []).toEqual([]);
    const missing = await inspectMcpPresets(root, { findBinary: async name => name === 'github-mcp-server' ? null : '/bin/tool' });
    expect(missing.presets.find(p => p.name === 'GitHub')!.spec).toBeNull();
  });

  it('pins Unity to this project and avoids name collisions between global CLI configs', async () => {
    const first = project(); const second = project();
    const a = await inspectMcpPresets(first, { findBinary });
    const b = await inspectMcpPresets(second, { findBinary });
    const unity = a.presets.find(p => p.id === 'unity')!;
    expect(unity.spec).toMatchObject({ kind: 'local', command: 'unity', claudeScope: 'local', args: [{ value: 'mcp' }, { value: '--project-path' }, { value: first }] });
    expect(unity.spec!.name).not.toBe(b.presets.find(p => p.id === 'unity')!.spec!.name);
    expect(a.unity).toEqual({ version: '6000.3.1f1', pipeline: true, cli: true, status: 'available' });
  });

  it('reports missing prerequisites rather than preparing a broken Unity install', async () => {
    for (const [path, binary, status] of [
      [project('2022.3.1f1'), true, 'unsupported'],
      [project('6000.3.1f1', false), true, 'pipeline_missing'],
      [project(), false, 'cli_missing'],
    ] as const) {
      const view = await inspectMcpPresets(path, { findBinary: async () => binary ? '/bin/unity' : null });
      expect(view.unity.status).toBe(status);
      expect(view.presets.find(p => p.id === 'unity')!.spec).toBeNull();
    }
  });

  it('does not interpret unreadable metadata or escaping symlinks as a healthy project', async () => {
    const root = project(); const outside = project();
    writeFileSync(join(root, 'Packages/manifest.json'), '{bad json');
    expect((await inspectMcpPresets(root, { findBinary })).unity.status).toBe('unreadable');
    rmSync(join(root, 'ProjectSettings/ProjectVersion.txt'));
    symlinkSync(join(outside, 'ProjectSettings/ProjectVersion.txt'), join(root, 'ProjectSettings/ProjectVersion.txt'));
    expect((await inspectMcpPresets(root, { findBinary })).unity.status).toBe('unreadable');
  });

  it('only probes the selected project and does not mistake another Editor for this one', async () => {
    const root = project();
    const outcome = { exitCode: 0, timedOut: false, signal: null, cancelled: false, durationMs: 1, truncated: false, stderr: '' };
    const run = vi.fn<typeof runProcess>(async () => ({ ...outcome, stdout: JSON.stringify({ success: true, data: { items: [{ projectPath: '/another/game' }] } }) }));
    expect(await checkUnityEditor(root, { findBinary, run })).toEqual({ status: 'not_running' });
    expect(run.mock.calls[0]?.slice(0, 2)).toEqual(['unity', ['status', '--format', 'json', '--project-path', root]]);
    const { cwd, timeoutMs, maxBytes } = run.mock.calls[0]![2];
    expect({ cwd, timeoutMs, maxBytes }).toEqual({ cwd: root, timeoutMs: 10_000, maxBytes: 131072 });
    run.mockResolvedValueOnce({ ...outcome, stdout: JSON.stringify({ success: true, data: { items: [{ projectPath: root }] } }) });
    expect(await checkUnityEditor(root, { findBinary, run })).toEqual({ status: 'editor_detected' });
    run.mockResolvedValueOnce({ ...outcome, stdout: '{changed schema}' });
    expect(await checkUnityEditor(root, { findBinary, run })).toEqual({ status: 'failed' });
  });

  it('does not launch a Unity process when setup is incomplete', async () => {
    const run = vi.fn();
    expect(await checkUnityEditor(project(), { findBinary: async () => null, run })).toEqual({ status: 'unavailable' });
    expect(run).not.toHaveBeenCalled();
  });
});
