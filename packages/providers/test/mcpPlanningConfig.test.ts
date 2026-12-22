import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeMcpAllowedTools, codexMcpAllowedTools } from '../src/index.ts';
const tools = ['resolve-library-id', 'query-docs'];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'orqestria-planning-config-'));
  const repo = join(home, 'repo');
  mkdirSync(join(home, '.codex'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(repo, '.claude'), { recursive: true });
  return { home, repo };
}
// Retain configuration fixtures. No database, repository or volume cleanup is performed.
describe('native documentation tool restrictions', () => {
  it.each(['deny', 'ask'])('keeps Claude %s patterns from both home and project settings', kind => {
    const { home, repo } = fixture();
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { [kind]: ['mcp__context7__query-docs'] } }));
    expect(claudeMcpAllowedTools(home, repo, 'context7', tools)).toEqual(['resolve-library-id']);
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['mcp__context7__*'] } }));
    expect(claudeMcpAllowedTools(home, repo, 'context7', tools)).toEqual([]);
  });
  it.each([
    '[mcp_servers.context7]\ndisabled_tools = ["query-docs"]',
    '[mcp_servers."context7"]\nenabled_tools = ["resolve-library-id"]',
    '[mcp_servers.context7.tools.query-docs]\nenabled = false',
  ])('intersects Codex native server and tool restrictions: %s', config => {
    const { home, repo } = fixture();
    writeFileSync(join(home, '.codex', 'config.toml'), config);
    expect(codexMcpAllowedTools(home, repo, 'context7', tools)).toEqual(['resolve-library-id']);
  });
  it.each([
    '[mcp_servers.context7]\nenabled = false',
    '[mcp_servers.context7]\ndisabled_tools = [invalid]',
    '[mcp_servers]\ncontext7 = { disabled_tools = ["query-docs"] }',
    '[profiles.private.mcp_servers.context7]\ndisabled_tools = ["query-docs"]',
    'mcp_servers.context7.disabled_tools = ["query-docs"]',
  ])('fails closed for disabled or ambiguous Codex restrictions: %s', config => {
    const { home, repo } = fixture();
    writeFileSync(join(home, '.codex', 'config.toml'), config);
    expect(codexMcpAllowedTools(home, repo, 'context7', tools)).toEqual([]);
  });
  it.each([
    '# [mcp_servers.context7]\n# enabled = false',
    '  # mcp_servers.context7.disabled_tools = ["query-docs"]\nmodel = "gpt-5"',
  ])('ignores Codex comment lines that only mention the server: %s', config => {
    const { home, repo } = fixture();
    writeFileSync(join(home, '.codex', 'config.toml'), config);
    expect(codexMcpAllowedTools(home, repo, 'context7', tools)).toEqual(tools);
  });
  it('reads a Codex restriction that carries a trailing comment', () => {
    const { home, repo } = fixture();
    writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.context7] # docs\ndisabled_tools = ["query-docs"] # too slow');
    expect(codexMcpAllowedTools(home, repo, 'context7', tools)).toEqual(['resolve-library-id']);
  });
  it.each([
    '# a note\n[mcp_servers.context7]\nenabled = false # off for now',
  ])('still fails closed when the real line follows a comment: %s', config => {
    const { home, repo } = fixture();
    writeFileSync(join(home, '.codex', 'config.toml'), config);
    expect(codexMcpAllowedTools(home, repo, 'context7', tools)).toEqual([]);
  });
});
