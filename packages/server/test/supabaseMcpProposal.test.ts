import { describe, expect, it } from 'vitest';
import { mcpConnectionInputSchema } from '../src/publish/mcpSetupRequests.ts';

const endpoint = 'https://mcp.supabase.com/mcp';
const scope = 'project_ref=abcdefghijklmnopqrst&read_only=true&features=database%2Cdebugging%2Cdocs';
const accepted = (url: string) => mcpConnectionInputSchema.safeParse({ name: 'supabase-diagnostics', url }).success;

describe('Supabase proposals in publishing', () => {
  it('accepts a project-scoped diagnostic connection in the existing owner review flow', () => {
    expect(accepted(`${endpoint}?${scope}`)).toBe(true);
  });

  it.each([
    endpoint,
    `${endpoint}?${scope}&token=secret`,
    `${endpoint}?${scope}&project_ref=otherprojectabcdefgh`,
    `${endpoint}?${scope}&read_only=false`,
    `${endpoint}?${scope}&skip_elicitations=execute_sql`,
    `${endpoint}?${scope.replace('&read_only=true', '')}`,
    `${endpoint}?${scope.replace('read_only=true', 'read_only=false')}`,
    `${endpoint}?${scope.replace('project_ref=abcdefghijklmnopqrst&', '')}`,
    `${endpoint}?${scope.replace('&features=database%2Cdebugging%2Cdocs', '')}`,
    `${endpoint}?${scope.replace('database%2Cdebugging%2Cdocs', 'functions')}`,
    `${endpoint}?${scope.replace('abcdefghijklmnopqrst', 'secret/token')}`,
    `${endpoint}?${scope}#secret`,
    `https://mcp.supabase.com.evil.example/mcp?${scope}`,
    `https://owner:secret@mcp.supabase.com/mcp?${scope}`,
    `https://tools.example/mcp?${scope}`,
  ])('keeps unsafe or broader query parameters out of durable proposals: %s', url => {
    expect(accepted(url)).toBe(false);
  });
});
