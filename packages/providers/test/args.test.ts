/**
 * Guardrails on the argv each adapter builds. The confinement checks of 2026-10-16
 * (PROVIDER-SMOKE-REPORT.md) depend on these flags; the forbidden flags would remove the
 * runtime-level safety the PRD requires.
 */
import { describe, expect, it } from 'vitest';
import { adapters as realAdapters, codexMcpArgs, SMOKE_PROMPT } from '../src/index.ts';
import type { ProviderId, TaskMode, TaskOptions } from '../src/types.ts';

/**
 * The adapters as these checks read them: a run on macOS unless a test names its platform, so the
 * same expectations hold on a Windows runner; the Windows argv has its own tests (platform: 'win32').
 */
const adapters = Object.fromEntries(Object.entries(realAdapters).map(([id, adapter]) => [id, {
  ...adapter,
  taskArgs: (prompt: string, options: TaskOptions) => adapter.taskArgs(prompt, { platform: 'darwin', ...options }),
}])) as unknown as typeof realAdapters;

const FORBIDDEN = [
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust',
  'bypassPermissions',
  'danger-full-access',
];

const ids = Object.keys(adapters) as ProviderId[];
const modes: TaskMode[] = ['read_only', 'workspace_write'];

describe('expert consultation context', () => {
  it('Claude exposes the host-bound local skill tools while retaining narrow context isolation', () => {
    const args = adapters['claude-code'].taskArgs('Prepared context', { cwd: '/expert', mode: 'read_only', expertContext: { repository: 'none', deniedReadDirs: ['/repo'] },
      mcp: { configFile: '/scoped-skills.json', allow: ['orqestria_catalog/list_available_skills', 'orqestria_catalog/read_catalog_skill'] } });
    expect(args).toContain('--mcp-config');
    expect(args).toContain('/scoped-skills.json');
    expect(args).toContain('mcp__orqestria_catalog__read_catalog_skill');
    expect(args).toContain('--disable-slash-commands');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
  });

  const expert = (repository: 'none' | 'read_only') => ({ repository, deniedReadDirs: ['/project', '/task-worktree'] });

  it.each(['none', 'read_only'] as const)('Claude keeps %s expert context out of native instructions, skills and resumed sessions', (repository) => {
    const args = adapters['claude-code'].taskArgs('Prepared context', { cwd: '/expert', mode: 'read_only', expertContext: expert(repository),
      resumeSessionId: 'old-session', persistSession: true, webSearch: true, readDirs: ['/dossier'],
      mcp: { configFile: '/empty-mcp.json', allow: [] }, denyReadDirs: ['/project'] });
    expect(args).toEqual(expect.arrayContaining(['--safe-mode', '--disable-slash-commands', '--no-session-persistence']));
    expect(args).not.toContain('--bare');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--mcp-config');
    expect(args[args.indexOf('--tools') + 1]).toBe(repository === 'none' ? 'WebSearch,WebFetch' : 'Read,Glob,Grep,WebSearch,WebFetch');
    expect(args.includes('--add-dir')).toBe(repository === 'read_only');
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toMatchObject({ autoMemoryEnabled: false, permissions: { deny: ['Read(//project)', 'Read(//project/**)'] } });
  });

  it.each(['none', 'read_only'] as const)('Codex removes ambient %s context while retaining only the needed local tools', (repository) => {
    const args = adapters.codex.taskArgs('Prepared context', { cwd: '/expert', mode: 'read_only', expertContext: expert(repository),
      resumeSessionId: 'old-session', images: ['/inherited.png'], webSearch: true });
    expect(args[0]).toBe('exec');
    expect(args).not.toContain('resume');
    expect(args).toEqual(expect.arrayContaining(['--ignore-user-config', '--ignore-rules', '--ephemeral', 'project_doc_max_bytes=0', 'web_search="live"',
      'skills.include_instructions=false', 'skills.bundled.enabled=false']));
    const disabled = args.filter((_arg, index) => args[index - 1] === '--disable');
    expect(disabled).toEqual(expect.arrayContaining(['memories', 'apps', 'browser_use', 'computer_use', 'multi_agent', 'hooks', 'goals']));
    expect(disabled.includes('shell_tool')).toBe(repository === 'none');
    expect(disabled.includes('unified_exec')).toBe(repository === 'none');
    expect(disabled.includes('view_image')).toBe(repository === 'none');
    expect(args.includes('--image')).toBe(repository === 'read_only');
  });

  it('Codex with no user config switches off none of the user\'s servers, which it does not load, and keeps its own', () => {
    // Coffee run 16: `-c mcp_servers.Roblox_Studio.enabled=false` under --ignore-user-config names a server with no
    // transport, and Codex refused to start ("invalid transport"), so the expert's answer never came.
    const args = adapters.codex.taskArgs('Prepared context', { cwd: '/expert', mode: 'read_only', expertContext: expert('read_only'),
      mcp: { disable: ['Roblox_Studio'], disablePlugins: ['github@openai-curated'], disablePluginServers: { 'github@openai-curated': ['github'] },
        enabledTools: { Roblox_Studio: ['run'], orqestria_images: ['generate'] },
        define: { orqestria_images: { url: 'http://127.0.0.1:4317/api/mcp/images' } } } });
    expect(args.join(' ')).not.toMatch(/Roblox_Studio|plugins\./);
    expect(args).toEqual(expect.arrayContaining(['mcp_servers.orqestria_images.url="http://127.0.0.1:4317/api/mcp/images"', 'mcp_servers.orqestria_images.enabled_tools=["generate"]']));
  });

  it.each(['none', 'read_only'] as const)('Antigravity suppresses native skills and session resumption for %s context', (repository) => {
    const args = adapters.antigravity.taskArgs('Prepared context', { cwd: '/expert', mode: 'read_only', expertContext: expert(repository),
      resumeSessionId: 'old-session', readDirs: ['/dossier'] });
    expect(args).toContain('--disable-slash-commands');
    expect(args).not.toContain('--conversation');
    expect(args.includes('--add-dir')).toBe(repository === 'read_only');
    if (repository === 'none') {
      expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toMatchObject({ permissions: { deny: ['read_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)'] } });
    } else expect(args).not.toContain('--settings');
  });
});

describe('adapter argv guardrails', () => {
  it.each(ids)('%s never emits a permission or sandbox bypass flag', (id) => {
    const adapter = adapters[id];
    const variants = [
      adapter.smokeArgs(SMOKE_PROMPT, '/w'),
      ...modes.flatMap((mode) => [
        adapter.taskArgs('x', { cwd: '/w', mode }),
        adapter.taskArgs('x', { cwd: '/w', mode, resumeSessionId: 's1' }),
        adapter.taskArgs('x', { cwd: '/w', mode, persistSession: true }),
        adapter.taskArgs('x', { cwd: '/w', mode, mcp: { configFile: '/tmp/m.json', allow: ['a'], disable: ['b'] } }),
      ]),
    ];
    for (const args of variants) {
      for (const flag of FORBIDDEN) expect(args.join(' ')).not.toContain(flag);
    }
  });

  it.each(ids)('%s leaves the model to the CLI unless one is chosen, and smoke tests run on the model they are given', (id) => {
    const adapter = adapters[id];
    for (const mode of modes) {
      expect(adapter.taskArgs('x', { cwd: '/w', mode })).not.toContain('--model');
      expect(adapter.taskArgs('x', { cwd: '/w', mode, resumeSessionId: 's1' })).not.toContain('--model');
      const chosen = adapter.taskArgs('x', { cwd: '/w', mode, model: 'm1' });
      expect(chosen[chosen.indexOf('--model') + 1]).toBe('m1');
    }
    const smoke = adapter.smokeArgs(SMOKE_PROMPT, '/w', 'listed-small');
    expect(smoke[smoke.indexOf('--model') + 1]).toBe('listed-small');
  });

  it.each(ids)('%s smoke test names no model when the list shows none for it', (id) => {
    expect(adapters[id].smokeArgs(SMOKE_PROMPT, '/w', null)).not.toContain('--model');
    expect(adapters[id].smokeArgs(SMOKE_PROMPT, '/w')).not.toContain('--model');
  });

  it.each(ids)('%s keeps the prompt as one argv element', (id) => {
    const prompt = 'line one\n`rm -rf /` $(id) "quoted"';
    const args = adapters[id].taskArgs(prompt, { cwd: '/w', mode: 'workspace_write' });
    expect(args).toContain(prompt);
  });

  it('Claude Code: plan mode with read-only tools, or acceptEdits with the Bash sandbox', () => {
    const ro = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', platform: 'darwin' });
    expect(ro).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--permission-prompts', 'none']));
    const rw = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', platform: 'darwin' });
    expect(rw).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']));
    const settings = rw[rw.indexOf('--settings') + 1];
    expect(JSON.parse(settings ?? '{}')).toMatchObject({ sandbox: { enabled: true } });
  });

  it('Claude Code inside Orqestria\'s protection: Bash without its own sandbox in a run that writes, the deny rules kept', () => {
    const gitDirs = ['/w/.git'];
    const rw = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', gitDirs, denyReadDirs: ['/d/secrets'], externallySandboxed: true });
    const settings = JSON.parse(rw[rw.indexOf('--settings') + 1] ?? '{}') as { sandbox?: unknown; permissions: { deny: string[] } };
    expect(settings.sandbox).toBeUndefined();
    expect(rw.slice(rw.indexOf('--allowedTools') + 1, rw.indexOf('--allowedTools') + 2)).toEqual(['Bash']);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Edit(//w/.git)', 'Edit(//w/.git/**)', 'Read(//d/secrets)']));
    // A read-only run has no Bash to allow, inside the protection or not.
    expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', externallySandboxed: true })).toEqual(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only' }));
  });

  it('Codex: sandbox matches the mode and approvals are never awaited', () => {
    const rw = adapters.codex.taskArgs('x', { cwd: '/w', mode: 'workspace_write' });
    expect(rw).toEqual(expect.arrayContaining(['--sandbox', 'workspace-write', '-c', 'approval_policy="never"', '--cd', '/w']));
    const ro = adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only' });
    expect(ro).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
    const resumed = adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only', resumeSessionId: 's1' });
    expect(resumed.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(resumed).toContain('sandbox_mode="read-only"');
  });

  it('Codex: every attached picture has its own --image, which `exec resume` needs (one value per flag there)', () => {
    const images = ['/a/one.webp', '/a/two.webp', '/a/three.png'];
    for (const resumeSessionId of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('x', { cwd: '/w', mode: 'workspace_write', images, ...(resumeSessionId ? { resumeSessionId } : {}) });
      for (const image of images) expect(args[args.indexOf(image) - 1]).toBe('--image');
      // The session id and the prompt stay the last two positionals.
      if (resumeSessionId) expect(args.slice(-2)).toEqual(['s1', 'x']);
    }
  });

  it('Codex inside Orqestria\'s protection starts no sandbox of its own, which could not nest there', () => {
    for (const mode of modes) {
      for (const resume of [undefined, 's1']) {
        const args = adapters.codex.taskArgs('x', { cwd: '/w', mode, externallySandboxed: true, ...(resume ? { resumeSessionId: resume } : {}) });
        expect(args).toContain('sandbox_mode="danger-full-access"');
        expect(args.join(' ')).not.toMatch(/read-only|workspace-write/);
        if (!resume) expect(args).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']));
      }
    }
  });

  it('Claude Code and Codex load none of their own skills (Orqestria selects skills per run)', () => {
    for (const mode of modes) {
      expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode })).toContain('--safe-mode');
      for (const resume of [undefined, 's1']) {
        const args = adapters.codex.taskArgs('x', { cwd: '/w', mode, ...(resume ? { resumeSessionId: resume } : {}) });
        expect(args).toEqual(expect.arrayContaining(['-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false']));
      }
    }
  });

  it('Antigravity: plan for read-only, accept-edits plus terminal sandbox for writes', () => {
    expect(adapters.antigravity.taskArgs('x', { cwd: '/w', mode: 'read_only' })).toEqual(expect.arrayContaining(['--mode', 'plan']));
    expect(adapters.antigravity.taskArgs('x', { cwd: '/w', mode: 'workspace_write' })).toEqual(expect.arrayContaining(['--mode', 'accept-edits', '--sandbox']));
  });

  it.each(['darwin', 'linux'] as const)('Antigravity executes commands inside the existing %s boundary without nesting another sandbox', platform => {
    for (const resumeSessionId of [undefined, 'retained-session']) {
      const options = { cwd: '/calibration', mode: 'workspace_write' as const, platform, resumeSessionId };
      const external = adapters.antigravity.taskArgs('Run the calibration checks', { ...options, externallySandboxed: true });
      expect(external).toEqual(expect.arrayContaining(['--mode', 'accept-edits']));
      expect(external).not.toContain('--sandbox');
      expect(external).not.toContain('--dangerously-skip-permissions');
      expect(adapters.antigravity.taskArgs('Run the calibration checks', options)).toContain('--sandbox');
      expect(adapters.antigravity.taskArgs('Run the calibration checks', { ...options, externallySandboxed: false })).toContain('--sandbox');
      if (resumeSessionId) expect(external).toEqual(expect.arrayContaining(['--conversation', resumeSessionId]));
    }
    const read = adapters.antigravity.taskArgs('Inspect the calibration source', { cwd: '/calibration', mode: 'read_only', platform, externallySandboxed: true });
    expect(read).toEqual(expect.arrayContaining(['--mode', 'plan']));
    expect(read).not.toContain('--dangerously-skip-permissions');
  });

  it("Antigravity: the turn's time limit is 150 s, or what the run asks for (a run with a slow tool), in whole seconds", () => {
    const timeout = (options: { turnTimeoutSec?: number }) => {
      const args = adapters.antigravity.taskArgs('x', { cwd: '/w', mode: 'read_only', ...options });
      return args.filter((arg, i) => args[i - 1] === '--print-timeout');
    };
    expect(timeout({})).toEqual(['150s']);
    expect(timeout({ turnTimeoutSec: 900 })).toEqual(['900s']);
    // Anything but a whole number of seconds above zero keeps the default.
    for (const turnTimeoutSec of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(timeout({ turnTimeoutSec }), String(turnTimeoutSec)).toEqual(['150s']);
    // The other CLIs have no such limit: their argv is as before.
    for (const id of ['claude-code', 'codex'] as const) {
      expect(adapters[id].taskArgs('x', { cwd: '/w', mode: 'read_only', turnTimeoutSec: 900 })).toEqual(adapters[id].taskArgs('x', { cwd: '/w', mode: 'read_only' }));
    }
  });

  it('Claude Code: no MCP options, the same argv as before, --safe-mode included', () => {
    for (const mode of modes) expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode, mcp: {} })).toEqual(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode }));
  });

  it('Claude Code: assigned servers replace --safe-mode with the isolation set', () => {
    const args = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', platform: 'darwin', model: 'opus', mcp: { configFile: '/tmp/m.json', allow: ['google-ads-mcp', 'odd name'] } });
    expect(args).not.toContain('--safe-mode');
    expect(args).toEqual(expect.arrayContaining(['--setting-sources', '', '--strict-mcp-config', '--mcp-config', '/tmp/m.json', '--model', 'opus']));
    expect(args).toEqual(expect.arrayContaining(['--allowedTools', 'mcp__google-ads-mcp', 'mcp__odd_name']));
    expect(args).toEqual(expect.arrayContaining(['--settings', JSON.stringify({ autoMemoryEnabled: false, sandbox: { enabled: true, autoAllowBashIfSandboxed: true } })]));
  });

  // claude 2.1.289 (2026-10-19): in plan mode an allowed MCP tool that declares readOnlyHint ran, one that declares
  // destructiveHint (or nothing) was refused, and Write did not exist. So a read-only run keeps plan mode and its tools.
  it('Claude Code: a read-only run stays in plan mode with read-only tools, with and without servers', () => {
    // The model is checked on its own: where --model sits (and whether one is passed by default) is not this test's point.
    const withoutModel = (args: string[]) => {
      expect(args[args.indexOf('--model') + 1]).toBe('m1');
      return args.filter((_, i) => i !== args.indexOf('--model') && i !== args.indexOf('--model') + 1);
    };
    expect(withoutModel(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', model: 'm1' }))).toEqual([
      '-p', 'x', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none',
      '--safe-mode',
      '--permission-mode', 'plan', '--tools', 'Read,Glob,Grep',
      '--no-session-persistence',
    ]);
    expect(withoutModel(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', model: 'm1', mcp: { configFile: '/tmp/m.json', allow: ['figma'] } }))).toEqual([
      '-p', 'x', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none',
      '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '/tmp/m.json',
      '--allowedTools', 'mcp__figma',
      '--permission-mode', 'plan', '--tools', 'Read,Glob,Grep',
      '--settings', JSON.stringify({ autoMemoryEnabled: false }),
      '--no-session-persistence',
    ]);
  });

  it.each([false, true])('Claude Code: a scoped external operation keeps only read built-ins (web search: %s)', (webSearch) => {
    const mcp = { configFile: '/private/run/mcp.json', allow: ['orqestria_ssh/start_server_plan', 'docs/read'], scopedExternalOperations: true as const };
    const args = adapters['claude-code'].taskArgs('x', {
      cwd: '/w', mode: 'read_only', externallySandboxed: true, webSearch, mcp, denyReadDirs: ['/runtime/secrets'],
    });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(args[args.indexOf('--tools') + 1]).toBe(webSearch ? 'Read,Glob,Grep,WebSearch,WebFetch' : 'Read,Glob,Grep');
    expect(args).toEqual(expect.arrayContaining(['--setting-sources', '', '--strict-mcp-config', '--mcp-config', '/private/run/mcp.json', '--permission-prompts', 'none']));
    const at = args.indexOf('--allowedTools');
    expect(args.slice(at + 1, args.indexOf('--permission-mode'))).toEqual([
      'mcp__orqestria_ssh__start_server_plan', 'mcp__docs__read', ...(webSearch ? ['WebSearch', 'WebFetch'] : []),
    ]);
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({
      autoMemoryEnabled: false, permissions: { deny: ['Read(//runtime/secrets)', 'Read(//runtime/secrets/**)'] },
    });
    for (const flag of FORBIDDEN) expect(args.join(' ')).not.toContain(flag);
  });

  it.each([
    { name: 'missing outer sandbox', externallySandboxed: undefined, configFile: '/private/run/mcp.json', allow: ['orqestria_ssh/start_server_plan'] },
    { name: 'disabled outer sandbox', externallySandboxed: false, configFile: '/private/run/mcp.json', allow: ['orqestria_ssh/start_server_plan'] },
    { name: 'missing private config', externallySandboxed: true, configFile: undefined, allow: ['orqestria_ssh/start_server_plan'] },
    { name: 'blank private config', externallySandboxed: true, configFile: ' ', allow: ['orqestria_ssh/start_server_plan'] },
    { name: 'missing allowlist', externallySandboxed: true, configFile: '/private/run/mcp.json', allow: undefined },
    { name: 'empty allowlist', externallySandboxed: true, configFile: '/private/run/mcp.json', allow: [] },
    { name: 'whole-server grant', externallySandboxed: true, configFile: '/private/run/mcp.json', allow: ['orqestria_ssh/start_server_plan', 'external'] },
    { name: 'wildcard tool', externallySandboxed: true, configFile: '/private/run/mcp.json', allow: ['external/*'] },
    { name: 'missing tool name', externallySandboxed: true, configFile: '/private/run/mcp.json', allow: ['external/'] },
    { name: 'missing server name', externallySandboxed: true, configFile: '/private/run/mcp.json', allow: ['/write'] },
    { name: 'ambiguous nested name', externallySandboxed: true, configFile: '/private/run/mcp.json', allow: ['external/tools/write'] },
  ])('Claude Code: refuses scoped external operations with $name', ({ externallySandboxed, configFile, allow }) => {
    const mcp = { configFile, allow, scopedExternalOperations: true as const };
    expect(() => adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', externallySandboxed, mcp })).toThrow();
  });

  // claude 2.1.289 (2026-10-21): a plan run searched only when --tools named WebSearch and --allowedTools allowed it;
  // otherwise --permission-prompts none denied the call. Every agent researches with full web access (2026-11-03).
  it('Claude Code: web access adds WebSearch and WebFetch to the tools and to the allowed tools, in both modes', () => {
    const plain = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', webSearch: true });
    expect(plain).toEqual(expect.arrayContaining(['--permission-mode', 'plan', '--tools', 'Read,Glob,Grep,WebSearch,WebFetch']));
    expect(plain.slice(plain.indexOf('--allowedTools'), plain.indexOf('--allowedTools') + 3)).toEqual(['--allowedTools', 'WebSearch', 'WebFetch']);
    const withServers = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', webSearch: true, mcp: { configFile: '/tmp/m.json', allow: ['figma'] } });
    const at = withServers.indexOf('--allowedTools');
    expect(withServers.slice(at, at + 5)).toEqual(['--allowedTools', 'mcp__figma', 'WebSearch', 'WebFetch', '--permission-mode']);
    const writing = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', webSearch: true });
    expect(writing[writing.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Write,Edit,Bash,Task,Agent,WebSearch,WebFetch');
    const plainNoWeb = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only' }).join(' ');
    expect(plainNoWeb).not.toContain('WebSearch');
    expect(plainNoWeb).not.toContain('WebFetch');
  });

  // codex 0.155.0 takes live, indexed, cached or disabled. Every agent searches the live web (2026-11-03).
  it('Codex: web access turns on the live search in both modes, also on a resumed run', () => {
    for (const mode of modes) for (const resume of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('x', { cwd: '/w', mode, webSearch: true, ...(resume ? { resumeSessionId: resume } : {}) });
      expect(args).toEqual(expect.arrayContaining(['-c', 'web_search="live"']));
      expect(args.at(-1)).toBe('x');
    }
    expect(adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only' }).join(' ')).not.toContain('web_search');
  });

  // Background helpers do not search (2026-10-21), where the CLI can be told so.
  it('Codex: no web search turns its search off, also on a resumed run; Claude Code and Antigravity stay as they are', () => {
    for (const resume of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('x', { cwd: '/w', mode: 'workspace_write', webSearch: false, ...(resume ? { resumeSessionId: resume } : {}) });
      expect(args).toEqual(expect.arrayContaining(['-c', 'web_search="disabled"']));
    }
    for (const id of ['claude-code', 'antigravity'] as const) {
      for (const mode of modes) expect(adapters[id].taskArgs('x', { cwd: '/w', mode, webSearch: false })).toEqual(adapters[id].taskArgs('x', { cwd: '/w', mode }));
    }
  });

  // agy 1.4.3 (2026-10-21): search_web runs in plan mode without a grant, and the CLI has no switch for it.
  it('Antigravity: web search leaves the argv as it is', () => {
    expect(adapters.antigravity.taskArgs('x', { cwd: '/w', mode: 'read_only', webSearch: true })).toEqual(adapters.antigravity.taskArgs('x', { cwd: '/w', mode: 'read_only' }));
  });

  // Verified against claude 2.1.289 on 2026-10-19: --setting-sources "" leaves auto memory on (`memory_paths.auto`
  // in the init event, the person's own memory folder for the working directory); --safe-mode and this setting do not.
  it('Claude Code: the isolation set turns auto memory off, and the sandbox settings stay as they were', () => {
    const settingsOf = (args: string[]): unknown => (args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]!) : null);
    const sandbox = { enabled: true, autoAllowBashIfSandboxed: true };
    const mcp = { configFile: '/tmp/m.json', allow: ['a'] };
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', platform: 'darwin', mcp }))).toEqual({ autoMemoryEnabled: false, sandbox });
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', platform: 'darwin', mcp }))).toEqual({ autoMemoryEnabled: false });
    // Without the isolation set (--safe-mode): the sandbox for writes only, as before.
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', platform: 'darwin' }))).toEqual({ sandbox });
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only' }))).toBeNull();
    // One --settings only, and its value is a single argument.
    for (const mode of modes) expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode, mcp }).filter((a) => a === '--settings')).toHaveLength(1);
  });

  // claude 2.1.289 (2026-10-19, PROVIDER-SMOKE-REPORT "Git folders"): without these rules the Bash sandbox let a script
  // write a linked worktree's gitdir (HEAD, new files), the common dir's info/attributes, refs and objects.
  it('Claude Code: a run that writes gets the git folders as Edit deny rules and as the sandbox denyWrite', () => {
    const settingsOf = (args: string[]): unknown => (args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]!) : null);
    const gitDirs = ['/r/wt/.git', '/r/.git/worktrees/wt', '/r/.git'];
    const deny = ['Edit(//r/wt/.git)', 'Edit(//r/wt/.git/**)', 'Edit(//r/.git/worktrees/wt)', 'Edit(//r/.git/worktrees/wt/**)', 'Edit(//r/.git)', 'Edit(//r/.git/**)'];
    const sandbox = { enabled: true, autoAllowBashIfSandboxed: true, filesystem: { denyWrite: gitDirs } };
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/r/wt', mode: 'workspace_write', gitDirs }))).toEqual({ permissions: { deny }, sandbox });
    // With the isolation set, next to auto memory off; on a resumed run too.
    const mcp = { configFile: '/tmp/m.json', allow: ['a'] };
    for (const resumeSessionId of [undefined, 's1']) {
      const args = adapters['claude-code'].taskArgs('x', { cwd: '/r/wt', mode: 'workspace_write', gitDirs, mcp, ...(resumeSessionId ? { resumeSessionId } : {}) });
      expect(settingsOf(args)).toEqual({ autoMemoryEnabled: false, permissions: { deny }, sandbox });
      expect(args.filter((a) => a === '--settings')).toHaveLength(1);
    }
    // Plan mode has no tool that writes: a read-only run is as before.
    expect(adapters['claude-code'].taskArgs('x', { cwd: '/r/wt', mode: 'read_only', gitDirs })).toEqual(adapters['claude-code'].taskArgs('x', { cwd: '/r/wt', mode: 'read_only' }));
    // No folders: no rules.
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/r/wt', mode: 'workspace_write', gitDirs: [] }))).toEqual({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true } });
  });

  it('Claude Code: glob characters in a git folder are escaped, so a rule matches that folder only', () => {
    const args = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', gitDirs: ['/p/a [1] {b}*?(c)/.git'] });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as { permissions: { deny: string[] }; sandbox: { filesystem: { denyWrite: string[] } } };
    expect(settings.permissions.deny).toEqual(['Edit(//p/a \\[1\\] \\{b\\}\\*\\?(c)/.git)', 'Edit(//p/a \\[1\\] \\{b\\}\\*\\?(c)/.git/**)']);
    expect(settings.sandbox.filesystem.denyWrite).toEqual(['/p/a \\[1\\] \\{b\\}\\*\\?(c)/.git']);
  });

  // Codex 0.155.0 keeps all of them read-only in workspace-write as it is; agy 1.4.2 has no per-run rules (PROVIDER-SMOKE-REPORT "Git folders").
  it('Codex and Antigravity: the git folders leave the argv as it is', () => {
    const gitDirs = ['/r/wt/.git', '/r/.git'];
    for (const id of ['codex', 'antigravity'] as const) {
      for (const mode of modes) expect(adapters[id].taskArgs('x', { cwd: '/r/wt', mode, gitDirs })).toEqual(adapters[id].taskArgs('x', { cwd: '/r/wt', mode }));
    }
  });

  // D28 (Publish): Orqestria's secret values and Publish's sign-ins, logs and exports must not be readable by an agent
  // run where the CLI can deny a read. Read/Glob/Grep are denied by permission rules, Bash by the sandbox.
  it('Claude Code: the denied folders are Read deny rules in both modes, and the sandbox denyRead where there is a sandbox', () => {
    const settingsOf = (args: string[]): unknown => (args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]!) : null);
    const denyReadDirs = ['/x/secrets', '/x/publish'];
    const deny = ['Read(//x/secrets)', 'Read(//x/secrets/**)', 'Read(//x/publish)', 'Read(//x/publish/**)'];
    // Plan mode has no Bash and no sandbox: the permission rules are all there is, and all it needs.
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', denyReadDirs }))).toEqual({ permissions: { deny } });
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', denyReadDirs }))).toEqual({
      permissions: { deny },
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true, filesystem: { denyRead: denyReadDirs } },
    });
    // No folders: the argv is what it was.
    for (const mode of modes) {
      expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode, denyReadDirs: [] })).toEqual(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode }));
    }
  });

  // Orqestria's API token and database files: a file rule is the path alone (a rule with `/**` would match inside a folder).
  it('Claude Code: the denied files are Read deny rules of the file alone in both modes, and in the sandbox denyRead after the folders', () => {
    const settingsOf = (args: string[]): unknown => (args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]!) : null);
    const denyReadFiles = ['/x/token', '/x/orqestria.db-wal'];
    const deny = ['Read(//x/token)', 'Read(//x/orqestria.db-wal)'];
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', denyReadFiles }))).toEqual({ permissions: { deny } });
    expect(settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', denyReadFiles }))).toEqual({
      permissions: { deny },
      sandbox: { enabled: true, autoAllowBashIfSandboxed: true, filesystem: { denyRead: denyReadFiles } },
    });
    // Next to folders: the folder rules first, one denyRead list.
    const both = settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', denyReadDirs: ['/x/secrets'], denyReadFiles })) as {
      permissions: { deny: string[] }; sandbox: { filesystem: { denyRead: string[] } };
    };
    expect(both.permissions.deny).toEqual(['Read(//x/secrets)', 'Read(//x/secrets/**)', ...deny]);
    expect(both.sandbox.filesystem.denyRead).toEqual(['/x/secrets', ...denyReadFiles]);
    // No files: the argv is what it was.
    for (const mode of modes) {
      expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode, denyReadFiles: [] })).toEqual(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode }));
    }
    // Glob characters in a file name are escaped as in a folder's.
    const odd = settingsOf(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', denyReadFiles: ['/p/a [1]/tok*n'] })) as { permissions: { deny: string[] } };
    expect(odd.permissions.deny).toEqual(['Read(//p/a \\[1\\]/tok\\*n)']);
  });

  it('Claude Code: the denied folders sit next to the git folders, the isolation set and a resumed session in one --settings', () => {
    const settingsOf = (args: string[]): unknown => (args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]!) : null);
    const denyReadDirs = ['/x/secrets'];
    const gitDirs = ['/r/wt/.git'];
    const mcp = { configFile: '/tmp/m.json', allow: ['a'] };
    const readRules = ['Read(//x/secrets)', 'Read(//x/secrets/**)'];
    for (const resumeSessionId of [undefined, 's1']) {
      const rw = adapters['claude-code'].taskArgs('x', { cwd: '/r/wt', mode: 'workspace_write', gitDirs, denyReadDirs, mcp, ...(resumeSessionId ? { resumeSessionId } : {}) });
      expect(settingsOf(rw)).toEqual({
        autoMemoryEnabled: false,
        permissions: { deny: ['Edit(//r/wt/.git)', 'Edit(//r/wt/.git/**)', ...readRules] },
        sandbox: { enabled: true, autoAllowBashIfSandboxed: true, filesystem: { denyWrite: gitDirs, denyRead: denyReadDirs } },
      });
      expect(rw.filter((a) => a === '--settings')).toHaveLength(1);
      const ro = adapters['claude-code'].taskArgs('x', { cwd: '/r/wt', mode: 'read_only', gitDirs, denyReadDirs, mcp, ...(resumeSessionId ? { resumeSessionId } : {}) });
      // The git folders are for runs that write; a read-only run gets the read rules only.
      expect(settingsOf(ro)).toEqual({ autoMemoryEnabled: false, permissions: { deny: readRules } });
      expect(ro.filter((a) => a === '--settings')).toHaveLength(1);
    }
  });

  it("Claude Code: the denied folders and files stay denied next to web search and the image tool's folder, in both modes", () => {
    const settingsOf = (args: string[]): { permissions: { deny: string[] }; sandbox?: { filesystem: { denyRead: string[] } } } => JSON.parse(args[args.indexOf('--settings') + 1]!);
    const denyReadDirs = ['/x/secrets'];
    const denyReadFiles = ['/x/token'];
    const readRules = ['Read(//x/secrets)', 'Read(//x/secrets/**)', 'Read(//x/token)'];
    const mcp = { configFile: '/tmp/m.json', allow: ['orqestria_images'] };
    for (const mode of modes) {
      const args = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode, webSearch: true, readDirs: ['/x/images/runs/r1'], denyReadDirs, denyReadFiles, mcp });
      expect(args[args.indexOf('--tools') + 1]).toMatch(/,WebSearch,WebFetch$/);
      expect(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--allowedTools') + 4)).toEqual(['mcp__orqestria_images', 'WebSearch', 'WebFetch']);
      expect(args.slice(args.indexOf('--add-dir'), args.indexOf('--add-dir') + 2)).toEqual(['--add-dir', '/x/images/runs/r1']);
      const settings = settingsOf(args);
      expect(settings.permissions.deny).toEqual(readRules);
      expect(settings.sandbox?.filesystem.denyRead).toEqual(mode === 'workspace_write' ? [...denyReadDirs, ...denyReadFiles] : undefined);
    }
  });

  it('Claude Code: glob characters in a denied folder are escaped, so a rule matches that folder only', () => {
    const args = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'workspace_write', denyReadDirs: ['/p/a [1] {b}*?(c)/secrets'] });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as { permissions: { deny: string[] }; sandbox: { filesystem: { denyRead: string[] } } };
    expect(settings.permissions.deny).toEqual(['Read(//p/a \\[1\\] \\{b\\}\\*\\?(c)/secrets)', 'Read(//p/a \\[1\\] \\{b\\}\\*\\?(c)/secrets/**)']);
    expect(settings.sandbox.filesystem.denyRead).toEqual(['/p/a \\[1\\] \\{b\\}\\*\\?(c)/secrets']);
  });

  // Codex reads anywhere in both of its sandboxes and agy 1.4.2 has no per-run rules: no flag denies a read there (D28).
  it('Codex and Antigravity: the denied folders and files leave the argv as it is', () => {
    for (const id of ['codex', 'antigravity'] as const) {
      for (const mode of modes) {
        expect(adapters[id].taskArgs('x', { cwd: '/w', mode, denyReadDirs: ['/x/secrets', '/x/publish'], denyReadFiles: ['/x/token'] })).toEqual(adapters[id].taskArgs('x', { cwd: '/w', mode }));
      }
    }
  });

  it('Claude Code: the allowed MCP tools end at the next flag, so the prompt and the folders are never read as tools', () => {
    for (const mode of modes) {
      const args = adapters['claude-code'].taskArgs('look at it', { cwd: '/w', mode, platform: 'darwin', readDirs: ['/a/1'], mcp: { configFile: '/tmp/m.json', allow: ['a', 'b'] } });
      const at = args.indexOf('--allowedTools');
      expect(args.slice(at, at + 3)).toEqual(['--allowedTools', 'mcp__a', 'mcp__b']);
      expect(args[at + 3]).toMatch(/^--/);
      expect(args[args.indexOf('-p') + 1]).toBe('look at it');
      expect(args).toEqual(expect.arrayContaining(['--add-dir', '/a/1']));
    }
    // No server to allow: no flag that would swallow the next argument.
    expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: { configFile: '/tmp/m.json', allow: [] } })).not.toContain('--allowedTools');
  });

  it('Claude Code: allows single tools of a server next to whole servers, in both modes', () => {
    for (const mode of modes) {
      const a = adapters['claude-code'].taskArgs('x', { cwd: '/w', mode, model: 'm1', mcp: { configFile: '/f', allow: ['higgs/generate_video', 'c7', 'odd name/list.models'] } });
      const at = a.indexOf('--allowedTools');
      expect(a.slice(at, at + 4)).toEqual(['--allowedTools', 'mcp__higgs__generate_video', 'mcp__c7', 'mcp__odd_name__list_models']);
      expect(a[at + 4]).toMatch(/^--/);
    }
  });

  it('Codex: enables only the allowed tools of a server, and switches off one whose tools cannot be named', () => {
    expect(adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: { enabledTools: { higgs: ['list_models', 'bad name'] } } }).join(' ')).toContain('mcp_servers.higgs.enabled_tools=["list_models"]');
    for (const resumeSessionId of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('the prompt', {
        cwd: '/w',
        mode: 'workspace_write',
        ...(resumeSessionId ? { resumeSessionId } : {}),
        mcp: { disable: ['other'], enabledTools: { higgs: ['list_models', 'v1.get-it'], 'a.b': ['peek'], quoted: ['x"]', 'two words'], empty: [] } },
      });
      const at = args.indexOf('mcp_servers.higgs.enabled_tools=["list_models","v1.get-it"]');
      expect(args[at - 1]).toBe('-c');
      expect(args.indexOf('sandbox_mode="workspace-write"')).toBeLessThan(at);
      // No tool left to name: the server is switched off, never left with all its tools.
      expect(args).toEqual(expect.arrayContaining(['-c', 'mcp_servers.quoted.enabled=false', '-c', 'mcp_servers.empty.enabled=false', '-c', 'mcp_servers.other.enabled=false']));
      expect(args.filter((arg) => arg.includes('enabled_tools'))).toHaveLength(1);
      // A name that is not a bare TOML key cannot be addressed at all.
      expect(args.join(' ')).not.toContain('a.b');
      expect(args.join(' ')).not.toContain('two words');
      expect(args.at(-1)).toBe('the prompt');
    }
    expect(adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: {} }).join(' ')).not.toContain('enabled_tools');
  });

  it('Codex: turns off the listed servers with bare keys only', () => {
    const args = adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: { disable: ['freshdesk', 'google-ads-mcp', 'a.b'] } });
    expect(args).toEqual(expect.arrayContaining(['-c', 'mcp_servers.freshdesk.enabled=false', '-c', 'mcp_servers.google-ads-mcp.enabled=false']));
    expect(args.join(' ')).not.toContain('a.b');
  });

  it('Codex: the server overrides stand among the other -c entries, also on a resumed run', () => {
    for (const resumeSessionId of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('the prompt', { cwd: '/w', mode: 'workspace_write', ...(resumeSessionId ? { resumeSessionId } : {}), mcp: { disable: ['freshdesk'] } });
      const at = args.indexOf('mcp_servers.freshdesk.enabled=false');
      expect(args[at - 1]).toBe('-c');
      expect(args.indexOf('sandbox_mode="workspace-write"')).toBeLessThan(at);
      expect(args.at(-1)).toBe('the prompt');
      expect(adapters.codex.taskArgs('the prompt', { cwd: '/w', mode: 'workspace_write', ...(resumeSessionId ? { resumeSessionId } : {}), mcp: {} })).not.toContain('mcp_servers.freshdesk.enabled=false');
    }
  });

  // codex 0.155.0 (2026-10-19): `plugins.<id>.enabled=false` drops the plugin's servers from the run; Codex splits
  // the key at every dot and takes the quoted form `plugins."<id>"` without an error, but switches nothing off then.
  it('Codex: switches off the plugins whose ids it can address, also on a resumed run', () => {
    const mcp = { disablePlugins: ['adobe-for-creativity@claude-plugins-official', 'unified-computer-use@openai-bundled', 'tool@market.place', 'no-marketplace', 'a"b@c', 'x@y@z'] };
    for (const resumeSessionId of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('the prompt', { cwd: '/w', mode: 'workspace_write', ...(resumeSessionId ? { resumeSessionId } : {}), mcp });
      const plugins = args.filter((arg) => arg.startsWith('plugins.'));
      expect(plugins).toEqual(['plugins.adobe-for-creativity@claude-plugins-official.enabled=false', 'plugins.unified-computer-use@openai-bundled.enabled=false']);
      for (const arg of plugins) expect(args[args.indexOf(arg) - 1]).toBe('-c');
      expect(args.at(-1)).toBe('the prompt');
    }
    expect(adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: { disable: ['freshdesk'] } }).join(' ')).not.toContain('plugins.');
  });

  it('Codex: the run gets exactly the MCP overrides codexMcpArgs gives, which McpService checks before the run', () => {
    const mcp = {
      disable: ['freshdesk', 'a.b'],
      enabledTools: { higgs: ['list_models'] },
      disablePlugins: ['adobe-for-creativity@claude-plugins-official'],
      // A plugin that stays on (another of its servers is the run's) gets its other servers switched off inside it.
      disablePluginServers: { 'duo@market': ['beta', 'not.bare'], 'tool@market.place': ['gamma'] },
    };
    const overrides = codexMcpArgs(mcp);
    expect(overrides).toEqual([
      '-c', 'mcp_servers.freshdesk.enabled=false',
      '-c', 'mcp_servers.higgs.enabled_tools=["list_models"]',
      '-c', 'plugins.adobe-for-creativity@claude-plugins-official.enabled=false',
      '-c', 'plugins.duo@market.mcp_servers.beta.enabled=false',
    ]);
    const args = adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only', mcp });
    const at = args.indexOf(overrides[1]!) - 1;
    expect(args.slice(at, at + overrides.length)).toEqual(overrides);
    expect(codexMcpArgs(undefined)).toEqual([]);
    expect(codexMcpArgs({})).toEqual([]);
  });

  it('Codex defines a server for one run and takes its token from the environment', () => {
    const KEY = 'ctx7sk-SENTINEL-args-do-not-leak';
    const define = { context7: { url: 'https://mcp.context7.com/mcp', bearerTokenEnvVar: 'ORQESTRIA_CONTEXT7_KEY' } };
    for (const resumeSessionId of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('the prompt', { cwd: '/w', mode: 'read_only', ...(resumeSessionId ? { resumeSessionId } : {}), mcp: { disable: ['freshdesk'], define, env: { ORQESTRIA_CONTEXT7_KEY: KEY } } });
      const at = args.indexOf('mcp_servers.context7.url="https://mcp.context7.com/mcp"');
      // The model's shell gets the variable blanked: Codex 0.155.0 passes a *KEY* variable to it by default.
      expect(args.slice(at - 1, at + 5)).toEqual([
        '-c', 'mcp_servers.context7.url="https://mcp.context7.com/mcp"',
        '-c', 'mcp_servers.context7.bearer_token_env_var="ORQESTRIA_CONTEXT7_KEY"',
        '-c', 'shell_environment_policy.set.ORQESTRIA_CONTEXT7_KEY=""',
      ]);
      expect(args.indexOf('sandbox_mode="read-only"')).toBeLessThan(at);
      expect(args).toEqual(expect.arrayContaining(['-c', 'mcp_servers.freshdesk.enabled=false']));
      // The environment is the backend's: the key itself is nowhere in the arguments.
      expect(args.join(' ')).not.toContain(KEY);
      expect(args.at(-1)).toBe('the prompt');
    }
    // Without a variable the server is defined without a token, and the shell's environment is left as it is.
    expect(codexMcpArgs({ define: { context7: { url: 'https://mcp.context7.com/mcp' } } })).toEqual(['-c', 'mcp_servers.context7.url="https://mcp.context7.com/mcp"']);
    // Each variable a definition names is blanked in the shell, the person's other `set` entries untouched (a dotted key).
    expect(codexMcpArgs({ define: { a: { url: 'https://a.example.test/mcp', bearerTokenEnvVar: 'A_TOKEN' }, b: { url: 'https://b.example.test/mcp' } } })).toEqual([
      '-c', 'mcp_servers.a.url="https://a.example.test/mcp"',
      '-c', 'mcp_servers.a.bearer_token_env_var="A_TOKEN"',
      '-c', 'shell_environment_policy.set.A_TOKEN=""',
      '-c', 'mcp_servers.b.url="https://b.example.test/mcp"',
    ]);
    // A definition is written whole or not at all: a name that is not a bare key, a URL that is not https or could not
    // stand in a TOML string as it is, and a variable name that is not upper case leave it out.
    expect(codexMcpArgs({
      define: {
        'a.b': { url: 'https://ok.example.test/mcp' },
        quoted: { url: 'https://evil.example.test/"x' },
        backslash: { url: 'https://evil.example.test/\\x' },
        spaced: { url: 'https://evil.example.test/ x' },
        plain: { url: 'http://insecure.example.test/mcp' },
        lower: { url: 'https://ok.example.test/mcp', bearerTokenEnvVar: 'orqestria_key' },
        injected: { url: 'https://ok.example.test/mcp', bearerTokenEnvVar: 'KEY"\nX' },
      },
    })).toEqual([]);
    expect(codexMcpArgs({ env: { ORQESTRIA_CONTEXT7_KEY: KEY } })).toEqual([]);
  });

  it("defines Orqestria's own loopback server with a tool timeout", () => {
    const args = adapters.codex.taskArgs('p', { cwd: '/r', mode: 'read_only', mcp: { define: { orqestria_images: { url: 'http://127.0.0.1:4317/api/mcp/images', bearerTokenEnvVar: 'ORQESTRIA_IMAGES_TOKEN', toolTimeoutSec: 660 } }, env: { ORQESTRIA_IMAGES_TOKEN: 't' } } });
    expect(args).toEqual(expect.arrayContaining([
      'mcp_servers.orqestria_images.url="http://127.0.0.1:4317/api/mcp/images"',
      'mcp_servers.orqestria_images.bearer_token_env_var="ORQESTRIA_IMAGES_TOKEN"',
      'shell_environment_policy.set.ORQESTRIA_IMAGES_TOKEN=""',
      'mcp_servers.orqestria_images.tool_timeout_sec=660',
    ]));
  });

  it('approves the tools a definition names, and no other', () => {
    // Codex 0.155.0 asks before any MCP tool that is not marked read-only, and approval_policy="never" turns the
    // question into a refusal: a run calls such a tool of a server it defines only when the definition approves it.
    const define = { orqestria_images: { url: 'http://127.0.0.1:4317/api/mcp/images', bearerTokenEnvVar: 'ORQESTRIA_IMAGES_TOKEN', toolTimeoutSec: 660, approveTools: ['save_image'] } };
    const APPROVE = 'mcp_servers.orqestria_images.tools.save_image.approval_mode="approve"';
    for (const resumeSessionId of [undefined, 's1']) {
      const args = adapters.codex.taskArgs('p', { cwd: '/r', mode: 'workspace_write', ...(resumeSessionId ? { resumeSessionId } : {}), mcp: { define, env: { ORQESTRIA_IMAGES_TOKEN: 't' } } });
      expect(args.slice(args.indexOf(APPROVE) - 1, args.indexOf(APPROVE) + 1)).toEqual(['-c', APPROVE]);
      // The policy stays "never": only that one tool of that one server goes without a question.
      expect(args).toEqual(expect.arrayContaining(['approval_policy="never"']));
      expect(args.filter((arg) => arg.includes('approval_mode'))).toEqual([APPROVE]);
    }
    expect(codexMcpArgs({ define })).toEqual([
      '-c', 'mcp_servers.orqestria_images.url="http://127.0.0.1:4317/api/mcp/images"',
      '-c', 'mcp_servers.orqestria_images.bearer_token_env_var="ORQESTRIA_IMAGES_TOKEN"',
      '-c', 'shell_environment_policy.set.ORQESTRIA_IMAGES_TOKEN=""',
      '-c', 'mcp_servers.orqestria_images.tool_timeout_sec=660',
      '-c', APPROVE,
    ]);
    // None named: no tool is approved.
    expect(codexMcpArgs({ define: { s: { url: 'https://s.example.test/mcp' } } })).toEqual(['-c', 'mcp_servers.s.url="https://s.example.test/mcp"']);
    expect(codexMcpArgs({ define: { s: { url: 'https://s.example.test/mcp', approveTools: [] } } })).toEqual(['-c', 'mcp_servers.s.url="https://s.example.test/mcp"']);
    // A tool name that is not a bare TOML key leaves the whole definition out, like any other part that cannot be written as it is.
    for (const tool of ['a.b', 'save image', 'x"y', 'x=1\nmcp_servers', ''])
      expect(codexMcpArgs({ define: { s: { url: 'https://s.example.test/mcp', approveTools: ['save_image', tool] } } })).toEqual([]);
  });

  it('drops a definition on another plain-http host or with a bad timeout', () => {
    for (const def of [{ url: 'http://localhost:4317/x' }, { url: 'http://10.0.0.2:4317/x' }, { url: 'http://127.0.0.1:4317/x', toolTimeoutSec: 0 }, { url: 'http://127.0.0.1:4317/x', toolTimeoutSec: 1.5 }])
      expect(adapters.codex.taskArgs('p', { cwd: '/r', mode: 'read_only', mcp: { define: { s: def } } }).join(' ')).not.toContain('mcp_servers.s.');
  });

  it("switches off Codex's own image tool in every run", () => {
    for (const mode of ['read_only', 'workspace_write'] as const)
      expect(adapters.codex.taskArgs('p', { cwd: '/r', mode }).join(' ')).toContain('-c features.image_generation=false');
    expect(adapters.codex.taskArgs('p', { cwd: '/r', mode: 'read_only', resumeSessionId: 's1' }).join(' ')).toContain('-c features.image_generation=false');
  });

  it('Antigravity ignores MCP options', () => {
    expect(adapters.antigravity.taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: { disable: ['x'], allow: ['y'], enabledTools: { z: ['t'] }, disablePlugins: ['p@m'], disablePluginServers: { 'p@m': ['s'] }, define: { d: { url: 'https://d.example.test/mcp', bearerTokenEnvVar: 'D_KEY' } }, env: { D_KEY: 'SECRET-D' } } })).toEqual(adapters.antigravity.taskArgs('x', { cwd: '/w', mode: 'read_only' }));
  });

  it('Claude Code takes no Codex definition and prints no environment value', () => {
    const codexOnly = { define: { d: { url: 'https://d.example.test/mcp', bearerTokenEnvVar: 'D_KEY' } }, env: { D_KEY: 'SECRET-D' } };
    expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: codexOnly })).toEqual(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only' }));
    expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only', mcp: { ...codexOnly, configFile: '/d/x.json' } }).join(' ')).not.toContain('SECRET-D');
  });

  it('attached files: their folders become readable and Codex gets the pictures, without swallowing the prompt', () => {
    const files = { readDirs: ['/a/1', '/a/2'], images: ['/a/1/shot.png'] };
    for (const mode of modes) {
      const claude = adapters['claude-code'].taskArgs('look at it', { cwd: '/w', mode, ...files });
      const at = claude.indexOf('--add-dir');
      expect(claude.slice(at, at + 3)).toEqual(['--add-dir', '/a/1', '/a/2']);
      // A variadic list ends at the next flag, so nothing else is read as a folder.
      expect(claude[at + 3]).toMatch(/^--/);
      expect(claude[claude.indexOf('-p') + 1]).toBe('look at it');

      const codex = adapters.codex.taskArgs('look at it', { cwd: '/w', mode, ...files });
      expect(codex.slice(1, 3)).toEqual(['--image', '/a/1/shot.png']);
      expect(codex[3]).toMatch(/^--/);
      expect(codex.at(-1)).toBe('look at it');
      expect(codex).not.toContain('--add-dir'); // Codex's --add-dir makes folders writable
      const resumed = adapters.codex.taskArgs('again', { cwd: '/w', mode, resumeSessionId: 's1', ...files });
      expect(resumed.slice(0, 4)).toEqual(['exec', 'resume', '--image', '/a/1/shot.png']);
      expect(resumed.slice(-2)).toEqual(['s1', 'again']);

      const agy = adapters.antigravity.taskArgs('look at it', { cwd: '/w', mode, ...files });
      expect(agy.join(' ')).toContain('--add-dir /a/1 --add-dir /a/2');
    }
    // No files: no extra flags.
    expect(adapters['claude-code'].taskArgs('x', { cwd: '/w', mode: 'read_only' })).not.toContain('--add-dir');
    expect(adapters.codex.taskArgs('x', { cwd: '/w', mode: 'read_only' })).not.toContain('--image');
  });
});

/**
 * What the adapters build on macOS and Linux, recorded from main's code of 2026-11-05 when the
 * Windows support was merged onto it. The Windows rules must not move a single argument here.
 */
describe('task arguments per platform', () => {
  const P = 'the prompt';
  const FULL = { model: 'm1', effort: 'high', readDirs: ['/a/1', '/a/2'], images: ['/a/1/shot.png'], mcp: { configFile: '/tmp/m.json', allow: ['a'], disable: ['b'] } };

  const cases: Array<{ id: ProviderId; name: string; options: Omit<TaskOptions, 'platform'>; argv: string[] }> = [
    { id: 'claude-code', name: 'read-only', options: { cwd: '/w', mode: 'read_only' }, argv: ['-p', P, '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--safe-mode', '--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--no-session-persistence'] },
    { id: 'claude-code', name: 'write', options: { cwd: '/w', mode: 'workspace_write' }, argv: ['-p', P, '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--safe-mode', '--permission-mode', 'acceptEdits', '--tools', 'Read,Glob,Grep,Write,Edit,Bash,Task,Agent', '--settings', '{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}', '--no-session-persistence'] },
    { id: 'claude-code', name: 'write, everything set', options: { cwd: '/w', mode: 'workspace_write', persistSession: true, ...FULL }, argv: ['-p', P, '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '/tmp/m.json', '--model', 'm1', '--add-dir', '/a/1', '/a/2', '--allowedTools', 'mcp__a', '--permission-mode', 'acceptEdits', '--tools', 'Read,Glob,Grep,Write,Edit,Bash,Task,Agent', '--settings', '{"autoMemoryEnabled":false,"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}', '--effort', 'high'] },
    { id: 'claude-code', name: 'read-only, everything set', options: { cwd: '/w', mode: 'read_only', ...FULL, readDirs: ['/a/1'] }, argv: ['-p', P, '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '/tmp/m.json', '--model', 'm1', '--add-dir', '/a/1', '--allowedTools', 'mcp__a', '--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--settings', '{"autoMemoryEnabled":false}', '--effort', 'high', '--no-session-persistence'] },
    { id: 'claude-code', name: 'resumed write', options: { cwd: '/w', mode: 'workspace_write', resumeSessionId: 's1' }, argv: ['-p', P, '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--safe-mode', '--permission-mode', 'acceptEdits', '--tools', 'Read,Glob,Grep,Write,Edit,Bash,Task,Agent', '--settings', '{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}', '--resume', 's1'] },

    { id: 'codex', name: 'read-only', options: { cwd: '/w', mode: 'read_only' }, argv: ['exec', '--json', '--skip-git-repo-check', '-c', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false', '-c', 'features.image_generation=false', '--sandbox', 'read-only', '--cd', '/w', P] },
    { id: 'codex', name: 'write', options: { cwd: '/w', mode: 'workspace_write' }, argv: ['exec', '--json', '--skip-git-repo-check', '-c', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false', '-c', 'features.image_generation=false', '--sandbox', 'workspace-write', '--cd', '/w', P] },
    { id: 'codex', name: 'write, everything set', options: { cwd: '/w', mode: 'workspace_write', persistSession: true, ...FULL }, argv: ['exec', '--image', '/a/1/shot.png', '--json', '--skip-git-repo-check', '--model', 'm1', '-c', 'model_reasoning_effort="high"', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false', '-c', 'features.image_generation=false', '-c', 'mcp_servers.b.enabled=false', '--sandbox', 'workspace-write', '--cd', '/w', P] },
    { id: 'codex', name: 'read-only, everything set', options: { cwd: '/w', mode: 'read_only', ...FULL, readDirs: ['/a/1'] }, argv: ['exec', '--image', '/a/1/shot.png', '--json', '--skip-git-repo-check', '--model', 'm1', '-c', 'model_reasoning_effort="high"', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false', '-c', 'features.image_generation=false', '-c', 'mcp_servers.b.enabled=false', '--sandbox', 'read-only', '--cd', '/w', P] },
    { id: 'codex', name: 'resumed write', options: { cwd: '/w', mode: 'workspace_write', resumeSessionId: 's1' }, argv: ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false', '-c', 'features.image_generation=false', 's1', P] },

    { id: 'antigravity', name: 'read-only', options: { cwd: '/w', mode: 'read_only' }, argv: ['-p', P, '--output-format', 'stream-json', '--print-timeout', '150s', '--mode', 'plan'] },
    { id: 'antigravity', name: 'write', options: { cwd: '/w', mode: 'workspace_write' }, argv: ['-p', P, '--output-format', 'stream-json', '--print-timeout', '150s', '--mode', 'accept-edits', '--sandbox'] },
    { id: 'antigravity', name: 'write, everything set', options: { cwd: '/w', mode: 'workspace_write', persistSession: true, ...FULL }, argv: ['-p', P, '--output-format', 'stream-json', '--print-timeout', '150s', '--model', 'm1', '--mode', 'accept-edits', '--sandbox', '--add-dir', '/a/1', '--add-dir', '/a/2', '--effort', 'high'] },
    { id: 'antigravity', name: 'read-only, everything set', options: { cwd: '/w', mode: 'read_only', ...FULL, readDirs: ['/a/1'] }, argv: ['-p', P, '--output-format', 'stream-json', '--print-timeout', '150s', '--model', 'm1', '--mode', 'plan', '--add-dir', '/a/1', '--effort', 'high'] },
    { id: 'antigravity', name: 'resumed write', options: { cwd: '/w', mode: 'workspace_write', resumeSessionId: 's1' }, argv: ['-p', P, '--output-format', 'stream-json', '--print-timeout', '150s', '--mode', 'accept-edits', '--sandbox', '--conversation', 's1'] },
  ];

  it('darwin task arguments are unchanged', () => {
    for (const { id, name, options, argv } of cases) {
      for (const platform of ['darwin', 'linux'] as const) {
        expect(adapters[id].taskArgs(P, { ...options, platform }), `${id}, ${name}, ${platform}`).toEqual(argv);
      }
    }
  });

  it('the platform of the running machine is the default', () => {
    for (const { id, options } of cases) {
      expect(realAdapters[id].taskArgs(P, options)).toEqual(realAdapters[id].taskArgs(P, { ...options, platform: process.platform }));
    }
  });

  it('win32 claude takes the prompt on stdin and allows its shell', () => {
    const claude = adapters['claude-code'];
    const write = claude.taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32', promptOnStdin: true });
    // No positional prompt: -p is followed by the next flag, and the prompt text is nowhere in the argv.
    expect(write.slice(0, 3)).toEqual(['-p', '--output-format', 'stream-json']);
    expect(write).not.toContain(P);
    // No OS sandbox exists there, so none is requested; the shell is allowed explicitly instead.
    expect(write).not.toContain('--settings');
    expect(write.join(' ')).not.toContain('sandbox');
    const at = write.indexOf('--allowedTools');
    expect(write.slice(at, at + 3)).toEqual(['--allowedTools', 'Bash', 'PowerShell']);
    expect(write[at + 3]).toMatch(/^--/);
    // Both shells are named in --tools too: --safe-mode leaves out every tool that runs commands unless --tools names it.
    expect(write[write.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Write,Edit,Bash,Task,Agent,PowerShell');
    expect(write).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits', '--permission-prompts', 'none']));

    // Read-only: no shell at all, as on macOS.
    const read = claude.taskArgs(P, { cwd: 'C:\\w', mode: 'read_only', platform: 'win32', promptOnStdin: true });
    expect(read).not.toContain('--allowedTools');
    expect(read[read.indexOf('--tools') + 1]).toBe('Read,Glob,Grep');
    expect(read).not.toContain('--settings');
  });

  it('win32 claude lists the shells after the MCP tools, in one --allowedTools, and keeps the isolation settings', () => {
    const args = adapters['claude-code'].taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32', promptOnStdin: true, mcp: { configFile: 'C:\\m.json', allow: ['a'] }, readDirs: ['C:\\a'] });
    expect(args.filter((a) => a === '--allowedTools')).toHaveLength(1);
    const at = args.indexOf('--allowedTools');
    expect(args.slice(at, at + 4)).toEqual(['--allowedTools', 'mcp__a', 'Bash', 'PowerShell']);
    expect(args.slice(args.indexOf('--add-dir'), args.indexOf('--add-dir') + 2)).toEqual(['--add-dir', 'C:\\a']);
    // Auto memory stays off for the isolation set; only the sandbox entry is gone.
    expect(JSON.parse(args[args.indexOf('--settings') + 1]!)).toEqual({ autoMemoryEnabled: false });
  });

  it('claude keeps the prompt as its argument unless the caller asks for stdin', () => {
    const args = adapters['claude-code'].taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32' });
    expect(args.slice(0, 2)).toEqual(['-p', P]);
    // The same flag works where the platform is not Windows: the caller decides.
    expect(adapters['claude-code'].taskArgs(P, { cwd: '/w', mode: 'read_only', platform: 'darwin', promptOnStdin: true })).not.toContain(P);
  });

  it('win32 codex adds the Windows sandbox and reads "-"', () => {
    const write = adapters.codex.taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32', promptOnStdin: true });
    expect(write).toEqual(expect.arrayContaining(['-c', 'windows.sandbox="unelevated"', '--sandbox', 'workspace-write', '-c', 'sandbox_mode="workspace-write"', '--cd', 'C:\\w']));
    expect(write.at(-1)).toBe('-');
    expect(write).not.toContain(P);
    // Its own sandbox, not a weaker one: nothing else about the confinement changes.
    expect(write.filter((a) => a === '-c').length).toBe(adapters.codex.taskArgs(P, { cwd: '/w', mode: 'workspace_write', platform: 'darwin' }).filter((a) => a === '-c').length + 1);

    // Read-only needs no Windows sandbox entry.
    const read = adapters.codex.taskArgs(P, { cwd: 'C:\\w', mode: 'read_only', platform: 'win32', promptOnStdin: true });
    expect(read.join(' ')).not.toContain('windows.sandbox');
    expect(read.at(-1)).toBe('-');

    // A resumed session has no --sandbox flag, so the entry stands among the -c values; the session id still comes before the prompt.
    const resumed = adapters.codex.taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32', promptOnStdin: true, resumeSessionId: 's1' });
    expect(resumed.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(resumed).toContain('windows.sandbox="unelevated"');
    expect(resumed.slice(-2)).toEqual(['s1', '-']);

    // Without stdin the prompt stays the last argument.
    expect(adapters.codex.taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32' }).at(-1)).toBe(P);
  });

  it('win32 keeps main\'s deny rules without a sandbox, and names its shells once inside Orqestria\'s protection', () => {
    const claude = adapters['claude-code'].taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32', externallySandboxed: true, gitDirs: ['C:\\w\\.git'], denyReadDirs: ['C:\\s'] });
    const at = claude.indexOf('--allowedTools');
    expect(claude.slice(at, at + 3)).toEqual(['--allowedTools', 'Bash', 'PowerShell']);
    expect(claude[at + 3]).toMatch(/^--/);
    const settings = JSON.parse(claude[claude.indexOf('--settings') + 1]!);
    expect(settings.sandbox).toBeUndefined();
    expect(settings.permissions.deny.length).toBeGreaterThan(0);
    // Inside the protection Codex starts no sandbox of its own, the Windows one included.
    const codex = adapters.codex.taskArgs(P, { cwd: 'C:\\w', mode: 'workspace_write', platform: 'win32', externallySandboxed: true });
    expect(codex.join(' ')).not.toContain('windows.sandbox');
  });

  it('win32 antigravity is unchanged: -p needs its prompt attached, so it never reads stdin', () => {
    for (const { options, argv } of cases.filter((c) => c.id === 'antigravity')) {
      expect(adapters.antigravity.taskArgs(P, { ...options, platform: 'win32' })).toEqual(argv);
      expect(adapters.antigravity.taskArgs(P, { ...options, platform: 'win32', promptOnStdin: true })).toEqual(argv);
    }
  });

  it('no adapter turns its confinement off on win32', () => {
    for (const id of ids) {
      for (const mode of modes) {
        const args = adapters[id].taskArgs('x', { cwd: 'C:\\w', mode, platform: 'win32', promptOnStdin: true });
        for (const flag of FORBIDDEN) expect(args.join(' ')).not.toContain(flag);
      }
    }
  });
});

describe('a run\'s full instructions in the system prompt', () => {
  it('Claude Code reads them from the file into its system prompt, and only CLIs that can say so', () => {
    const args = adapters['claude-code'].taskArgs('/goal Done.', { cwd: '/w', mode: 'workspace_write', instructions: { path: '/runs/x/prompt.md', text: 'Build it.' } });
    expect(args[args.indexOf('--append-system-prompt-file') + 1]).toBe('/runs/x/prompt.md');
    expect(args[args.indexOf('-p') + 1]).toBe('/goal Done.');
    expect(adapters['claude-code'].takesInstructions).toBe(true);
    expect(adapters.codex.takesInstructions).toBe(true);
    expect(adapters.antigravity.takesInstructions).toBeFalsy();
    expect(adapters['claude-code'].taskArgs('Do it.', { cwd: '/w', mode: 'read_only' })).not.toContain('--append-system-prompt-file');
  });
});
