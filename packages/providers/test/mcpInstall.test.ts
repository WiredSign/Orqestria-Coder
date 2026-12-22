/**
 * Describing an MCP server to install and building each CLI's add and remove command. Everything
 * here is pure: no CLI is started and nothing is written.
 */
import { describe, expect, it } from 'vitest';
import { addArgs, installSupport, MCP_SERVER_NAME, previewCommand, removeArgs, validateSpec, withoutEmptyValues } from '../src/index.ts';
import type { McpServerSpec } from '../src/index.ts';

describe('add and remove argv', () => {
  it('builds each CLI add argv for a remote and a local server', () => {
    const remote = { name: 'context7', kind: 'remote', url: 'https://mcp.context7.com/mcp', headers: [{ name: 'CONTEXT7_API_KEY', value: 'k1' }] } as const;
    expect(addArgs('claude-code', remote)).toEqual(['mcp', 'add', '-s', 'user', '--transport', 'http', 'context7', 'https://mcp.context7.com/mcp', '-H', 'CONTEXT7_API_KEY: k1']);
    expect(addArgs('antigravity', remote)).toEqual(['mcp', 'add', '--header', 'CONTEXT7_API_KEY: k1', 'context7', 'https://mcp.context7.com/mcp']);
    const local = { name: 'c7', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: '@upstash/context7-mcp' }], env: [{ name: 'API_KEY', value: 's' }], claudeScope: 'local' } as const;
    expect(addArgs('claude-code', local)).toEqual(['mcp', 'add', '-s', 'local', 'c7', '-e', 'API_KEY=s', '--', 'npx', '-y', '@upstash/context7-mcp']);
    expect(addArgs('codex', local)).toEqual(['mcp', 'add', '--env', 'API_KEY=s', 'c7', '--', 'npx', '-y', '@upstash/context7-mcp']);
    expect(addArgs('antigravity', local)).toEqual(['mcp', 'add', '--env', 'API_KEY=s', 'c7', '--', 'npx', '-y', '@upstash/context7-mcp']);
  });

  it('adds a remote server without headers, and a local one without arguments or environment', () => {
    const remote = { name: 'docs', kind: 'remote', url: 'https://a.test/mcp' } as const;
    expect(addArgs('claude-code', remote)).toEqual(['mcp', 'add', '-s', 'user', '--transport', 'http', 'docs', 'https://a.test/mcp']);
    expect(addArgs('codex', remote)).toEqual(['mcp', 'add', 'docs', '--url', 'https://a.test/mcp']);
    expect(addArgs('antigravity', remote)).toEqual(['mcp', 'add', 'docs', 'https://a.test/mcp']);
    const local = { name: 'tool', kind: 'local', command: 'srv' } as const;
    expect(addArgs('claude-code', local)).toEqual(['mcp', 'add', '-s', 'user', 'tool', '--', 'srv']);
    expect(addArgs('codex', local)).toEqual(['mcp', 'add', 'tool', '--', 'srv']);
    expect(addArgs('antigravity', local)).toEqual(['mcp', 'add', 'tool', '--', 'srv']);
  });

  it('puts Claude Code\'s variadic -e pairs after the server name, so the name is not read as another value', () => {
    const local = { name: 'c7', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: 'pkg' }], env: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }] } as const;
    expect(addArgs('claude-code', local)).toEqual(['mcp', 'add', '-s', 'user', 'c7', '-e', 'A=1', '-e', 'B=2', '--', 'npx', '-y', 'pkg']);
  });

  it('passes the Claude scope of a remote server to -s', () => {
    const remote = { name: 'docs', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'K', value: 'v' }], claudeScope: 'local' } as const;
    expect(addArgs('claude-code', remote)).toEqual(['mcp', 'add', '-s', 'local', '--transport', 'http', 'docs', 'https://a.test/mcp', '-H', 'K: v']);
  });

  it('keeps every value one argv element, as typed', () => {
    const local = { name: 'x', kind: 'local', command: 'srv', args: [{ value: '--name=a b' }, { value: '' }, { value: '$HOME;"x"', secret: true }], env: [{ name: 'T', value: 'a=b c' }] } as const;
    expect(addArgs('claude-code', local)).toEqual(['mcp', 'add', '-s', 'user', 'x', '-e', 'T=a=b c', '--', 'srv', '--name=a b', '', '$HOME;"x"']);
    const remote = { name: 'x', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'Authorization', value: 'Bearer a b' }] } as const;
    expect(addArgs('claude-code', remote)).toContain('Authorization: Bearer a b');
  });

  it('puts Antigravity flags before the name', () => {
    const argv = addArgs('antigravity', { name: 'x', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }] });
    expect(argv.indexOf('x')).toBeGreaterThan(argv.lastIndexOf('--header'));
    expect(argv).toEqual(['mcp', 'add', '--header', 'A: 1', '--header', 'B: 2', 'x', 'https://a.test/mcp']);
  });

  it('builds remove argv', () => {
    expect(removeArgs('claude-code', 'x', 'local')).toEqual(['mcp', 'remove', '-s', 'local', 'x']);
    expect(removeArgs('claude-code', 'x', 'user')).toEqual(['mcp', 'remove', '-s', 'user', 'x']);
    expect(removeArgs('codex', 'x')).toEqual(['mcp', 'remove', 'x']);
    expect(removeArgs('antigravity', 'x')).toEqual(['mcp', 'remove', 'x']);
  });

  it('removes from the user scope of Claude Code when no scope is given', () => {
    expect(removeArgs('claude-code', 'x')).toEqual(['mcp', 'remove', '-s', 'user', 'x']);
  });
});

describe('what each CLI can take', () => {
  it('Codex cannot take a remote server with headers', () => {
    expect(installSupport('codex', { name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'K', value: 'v' }] })).toEqual({ ok: false, reason: 'codex_headers' });
    expect(installSupport('codex', { name: 'x', kind: 'remote', url: 'https://a.test' })).toEqual({ ok: true });
    expect(installSupport('codex', { name: 'x', kind: 'remote', url: 'https://a.test', headers: [] })).toEqual({ ok: true });
  });

  it('Codex still takes a local server, and the other CLIs take headers', () => {
    expect(installSupport('codex', { name: 'x', kind: 'local', command: 'node', env: [{ name: 'K', value: 'v' }] })).toEqual({ ok: true });
    const withHeaders: McpServerSpec = { name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'K', value: 'v' }] };
    expect(installSupport('claude-code', withHeaders)).toEqual({ ok: true });
    expect(installSupport('antigravity', withHeaders)).toEqual({ ok: true });
  });

  it('refuses to build a Codex add command for headers it cannot pass', () => {
    expect(() => addArgs('codex', { name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'K', value: 'v' }] })).toThrow();
  });
});

describe('validateSpec', () => {
  it('accepts well-formed servers', () => {
    expect(validateSpec({ name: 'context7', kind: 'remote', url: 'https://mcp.context7.com/mcp', headers: [{ name: 'CONTEXT7_API_KEY', value: 'k1' }] })).toEqual([]);
    expect(validateSpec({ name: 'c7', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: '@upstash/context7-mcp' }], env: [{ name: 'API_KEY', value: 's' }] })).toEqual([]);
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'http://127.0.0.1:8080/mcp' })).toEqual([]);
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', description: 'd'.repeat(500) })).toEqual([]);
  });

  it('rejects hostile values', () => {
    expect(validateSpec({ name: 'a b', kind: 'local', command: 'npx;rm' })).toEqual(expect.arrayContaining(['name', 'command']));
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'javascript:alert(1)' })).toContain('url');
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'http://example.com/mcp' })).toContain('url');
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'http://localhost:3000/mcp' })).toEqual([]);
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', env: [{ name: 'A=B', value: '1' }] })).toContain('env_name');
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', description: 'd'.repeat(501) })).toContain('description_too_long');
  });

  it('names a server with letters, digits, "_" and "-", up to 64, and never from a "-"', () => {
    expect(validateSpec({ name: 'a'.repeat(64), kind: 'local', command: 'node' })).toEqual([]);
    expect(validateSpec({ name: 'a'.repeat(65), kind: 'local', command: 'node' })).toContain('name');
    expect(validateSpec({ name: '', kind: 'local', command: 'node' })).toContain('name');
    expect(validateSpec({ name: 'my-server_2', kind: 'local', command: 'node' })).toEqual([]);
    // R1: a leading "-" would read as a flag to the CLI.
    expect(validateSpec({ name: '-s', kind: 'local', command: 'node' })).toContain('name');
    expect(validateSpec({ name: '--transport', kind: 'remote', url: 'https://a.test' })).toContain('name');
    expect(validateSpec({ name: '_-x', kind: 'local', command: 'node' })).toEqual([]);
  });

  it('takes a command of path and package characters only, and never from a "-"', () => {
    for (const command of ['npx', 'node', '/usr/local/bin/node', './run.sh', '~/bin/srv', 'uv+x', '@scope/bin', 'python3.12']) {
      expect(validateSpec({ name: 'x', kind: 'local', command })).toEqual([]);
    }
    // R1: whitespace, shell characters and a leading "-" are not part of one executable word.
    for (const command of ['npx -y', 'npx\tx', 'a;b', 'a|b', 'a&b', '$(x)', '`x`', 'a"b', "a'b", 'a\\b', 'a>b', 'a*', 'a?', '-rf', '--version', '-']) {
      expect(validateSpec({ name: 'x', kind: 'local', command }), command).toContain('command');
    }
  });

  it('reports a control character in any value as control_chars', () => {
    // R1: header, environment, argument and URL values, and the names that sit next to them.
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'K', value: 'a\nb' }] })).toContain('control_chars');
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'K', value: 'a\x7fb' }] })).toContain('control_chars');
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'https://a.test/mcp\n' })).toContain('control_chars');
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'https://a.test/m\tcp' })).toContain('control_chars');
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', env: [{ name: 'K', value: 'a\x00b' }] })).toContain('control_chars');
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', args: [{ value: 'ok' }, { value: 'a\rb' }] })).toContain('control_chars');
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', args: [{ value: 'a\x1bb', secret: true }] })).toContain('control_chars');
    expect(validateSpec({ name: 'x\n', kind: 'local', command: 'node' })).toContain('control_chars');
    expect(validateSpec({ name: 'x', kind: 'local', command: 'no\nde' })).toContain('control_chars');
    // Printable text with spaces, quotes and non-ASCII letters is fine as a value.
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', args: [{ value: 'a b "c" é' }], env: [{ name: 'K', value: 'ő ű "q"' }] })).toEqual([]);
  });

  it('asks for the url or the command its kind needs', () => {
    expect(validateSpec({ name: 'x', kind: 'remote' })).toEqual(['missing_url']);
    expect(validateSpec({ name: 'x', kind: 'remote', url: '  ' })).toContain('missing_url');
    expect(validateSpec({ name: 'x', kind: 'local' })).toEqual(['missing_command']);
    expect(validateSpec({ name: 'x', kind: 'local', command: '' })).toContain('missing_command');
  });

  it('allows https anywhere and http only for localhost and 127.0.0.1', () => {
    for (const url of ['https://a.test/mcp', 'https://a.test:8443/mcp?x=1', 'http://localhost/mcp', 'http://127.0.0.1:9/mcp']) {
      expect(validateSpec({ name: 'x', kind: 'remote', url }), url).toEqual([]);
    }
    for (const url of ['http://a.test/mcp', 'ftp://a.test/mcp', 'file:///etc/passwd', 'a.test/mcp', 'https://', 'http://localhost.evil.test/mcp', 'https://a.test/ x', ' https://a.test/mcp']) {
      expect(validateSpec({ name: 'x', kind: 'remote', url }), url).toContain('url');
    }
  });

  it('reads the host of a URL the same way the CLIs do', () => {
    for (const url of ['https:a.test/mcp', 'http://localhost\\@evil.test/mcp', 'http://localhost:80@evil.test/mcp', 'https://user:pw@a.test/mcp', 'https://user@a.test/mcp']) {
      expect(validateSpec({ name: 'x', kind: 'remote', url }), url).toContain('url');
    }
  });

  it('checks header and environment names', () => {
    expect(validateSpec({ name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: 'X-Api-Key', value: 'v' }, { name: '_k', value: 'v' }] })).toEqual([]);
    for (const headerName of ['', 'A B', 'A:B', '1A', '-A', 'Ä']) {
      expect(validateSpec({ name: 'x', kind: 'remote', url: 'https://a.test', headers: [{ name: headerName, value: 'v' }] }), headerName).toContain('header_name');
    }
    expect(validateSpec({ name: 'x', kind: 'local', command: 'node', env: [{ name: 'API_KEY', value: 'v' }, { name: '_k-1', value: 'v' }] })).toEqual([]);
    for (const envName of ['', 'A B', 'A=B', '1A', '-A']) {
      expect(validateSpec({ name: 'x', kind: 'local', command: 'node', env: [{ name: envName, value: 'v' }] }), envName).toContain('env_name');
    }
  });

  it('lists each problem once', () => {
    const problems = validateSpec({ name: 'a b', kind: 'local', command: 'x y', env: [{ name: '1', value: '' }, { name: '2', value: '' }], description: 'd'.repeat(501) });
    expect(new Set(problems).size).toBe(problems.length);
    expect(problems).toEqual(expect.arrayContaining(['name', 'command', 'env_name', 'description_too_long']));
  });
});

describe('previewCommand', () => {
  it('masks secrets and the URL query in the preview', () => {
    const p = previewCommand('claude-code', { name: 'x', kind: 'local', command: 'srv', args: [{ value: '--api-key' }, { value: 'SECRET', secret: true }], env: [{ name: 'T', value: 'SECRET' }] });
    expect(p).not.toContain('SECRET');
    expect(p).toContain('T=••••');
    expect(previewCommand('codex', { name: 'x', kind: 'remote', url: 'https://a.test/mcp?key=SECRET' })).toContain('https://a.test/mcp?••••');
  });

  it('starts with the CLI binary and shows the same argv as the install', () => {
    expect(previewCommand('claude-code', { name: 'x', kind: 'remote', url: 'https://a.test/mcp' })).toBe('claude mcp add -s user --transport http x https://a.test/mcp');
    expect(previewCommand('codex', { name: 'x', kind: 'local', command: 'srv', args: [{ value: '-y' }] })).toBe('codex mcp add x -- srv -y');
    expect(previewCommand('antigravity', { name: 'x', kind: 'local', command: 'srv' })).toBe('agy mcp add x -- srv');
  });

  it('masks header values, quoting the pair so it reads as one argument', () => {
    const p = previewCommand('claude-code', { name: 'x', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'K', value: 'SECRET' }] });
    expect(p).toBe('claude mcp add -s user --transport http x https://a.test/mcp -H "K: ••••"');
    expect(previewCommand('antigravity', { name: 'x', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'K', value: 'SECRET' }] })).toBe('agy mcp add --header "K: ••••" x https://a.test/mcp');
  });

  it('previews Claude Code\'s env pairs after the name, with the values masked', () => {
    const p = previewCommand('claude-code', { name: 'c7', kind: 'local', command: 'npx', args: [{ value: '-y' }, { value: 'pkg' }], env: [{ name: 'A', value: 'SECRET' }, { name: 'B', value: 'SECRET' }] });
    expect(p).toBe('claude mcp add -s user c7 -e A=•••• -e B=•••• -- npx -y pkg');
  });

  it('masks every environment value and every secret argument, and leaves other arguments readable', () => {
    const p = previewCommand('codex', {
      name: 'x',
      kind: 'local',
      command: 'srv',
      args: [{ value: '--token' }, { value: 'SECRET', secret: true }, { value: '--port=80' }, { value: 'SECRET2', secret: true }],
      env: [{ name: 'A', value: 'SECRET' }, { name: 'B', value: 'SECRET' }],
    });
    expect(p).toBe('codex mcp add --env A=•••• --env B=•••• x -- srv --token •••• --port=80 ••••');
    expect(p).not.toContain('SECRET');
  });

  it('masks everything after the first "?" of the URL, in every provider', () => {
    for (const provider of ['claude-code', 'codex', 'antigravity'] as const) {
      const p = previewCommand(provider, { name: 'x', kind: 'remote', url: 'https://a.test/mcp?key=SECRET&b=SECRET2#SECRET3' });
      expect(p, provider).not.toMatch(/SECRET/);
      expect(p, provider).toContain('https://a.test/mcp?••••');
    }
    // No query, nothing to mask.
    expect(previewCommand('codex', { name: 'x', kind: 'remote', url: 'https://a.test/mcp' })).toContain('https://a.test/mcp');
  });

  it('masks the fragment as its own ••••, alone or after the query, and leaves the install its real URL', () => {
    for (const provider of ['claude-code', 'codex', 'antigravity'] as const) {
      const alone = previewCommand(provider, { name: 'x', kind: 'remote', url: 'https://a.test/mcp#SECRET' });
      expect(alone, provider).toContain('https://a.test/mcp#••••');
      expect(alone, provider).not.toMatch(/SECRET/);
      expect(previewCommand(provider, { name: 'x', kind: 'remote', url: 'https://a.test/mcp?k=SECRET#SECRET2' }), provider).toContain('https://a.test/mcp?••••#••••');
    }
    // A "?" inside the fragment belongs to the fragment; a "#" makes the URL a quoted token, as a shell needs it.
    expect(previewCommand('codex', { name: 'x', kind: 'remote', url: 'https://a.test/mcp#a?SECRET' })).toBe('codex mcp add x --url "https://a.test/mcp#••••"');
    expect(addArgs('codex', { name: 'x', kind: 'remote', url: 'https://a.test/mcp?k=1#f' })).toEqual(['mcp', 'add', 'x', '--url', 'https://a.test/mcp?k=1#f']);
  });

  it('quotes a token that holds spaces or shell characters, and escapes what a quote cannot hold', () => {
    const p = previewCommand('codex', { name: 'x', kind: 'local', command: 'srv', args: [{ value: 'a b' }, { value: '' }, { value: 'q"$`\\' }, { value: 'a;b' }, { value: '@scope/pkg' }] });
    expect(p).toBe('codex mcp add x -- srv "a b" "" "q\\"\\$\\`\\\\" "a;b" @scope/pkg');
  });

  it('does not change the spec it previews', () => {
    const spec: McpServerSpec = { name: 'x', kind: 'remote', url: 'https://a.test/mcp?k=SECRET', headers: [{ name: 'K', value: 'SECRET' }] };
    const before = JSON.stringify(spec);
    previewCommand('claude-code', spec);
    addArgs('claude-code', spec);
    expect(JSON.stringify(spec)).toBe(before);
  });
});

describe('withoutEmptyValues', () => {
  it('drops the header and environment rows left empty, and keeps everything else as it is', () => {
    const remote: McpServerSpec = {
      name: 'c7', description: 'Docs', kind: 'remote', url: 'https://a.test/mcp', claudeScope: 'local',
      headers: [{ name: 'Authorization', value: '' }, { name: 'X-Key', value: 'k1' }, { name: 'X-Space', value: ' ' }],
    };
    expect(withoutEmptyValues(remote)).toEqual({
      name: 'c7', description: 'Docs', kind: 'remote', url: 'https://a.test/mcp', claudeScope: 'local',
      // Only an exactly empty value is "not set": a space is a value the person typed.
      headers: [{ name: 'X-Key', value: 'k1' }, { name: 'X-Space', value: ' ' }],
    });
    const local: McpServerSpec = {
      name: 'srv', kind: 'local', command: 'npx',
      args: [{ value: '-y' }, { value: '' }, { value: '', secret: true }],
      env: [{ name: 'API_KEY', value: '' }, { name: 'MODE', value: 'fast' }],
    };
    // An empty argument is a value of its own (its place counts): only header and environment rows go.
    expect(withoutEmptyValues(local)).toEqual({ ...local, env: [{ name: 'MODE', value: 'fast' }] });
  });

  it('lets Codex take a remote server whose only header was left empty', () => {
    const spec: McpServerSpec = { name: 'c7', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'Authorization', value: '' }] };
    expect(installSupport('codex', spec)).toEqual({ ok: false, reason: 'codex_headers' });
    expect(installSupport('codex', withoutEmptyValues(spec))).toEqual({ ok: true });
    expect(previewCommand('codex', withoutEmptyValues(spec))).toBe('codex mcp add c7 --url https://a.test/mcp');
  });

  it('leaves a spec without empty values, or without lists, unchanged and does not change the one it gets', () => {
    const bare: McpServerSpec = { name: 'x', kind: 'local', command: 'srv' };
    expect(withoutEmptyValues(bare)).toEqual(bare);
    const spec: McpServerSpec = { name: 'x', kind: 'remote', url: 'https://a.test/mcp', headers: [{ name: 'K', value: '' }] };
    const before = JSON.stringify(spec);
    withoutEmptyValues(spec);
    expect(JSON.stringify(spec)).toBe(before);
  });

  it('stops docker from passing on a host variable whose row was left empty', () => {
    // The registry's oci option forwards each environment row to the container with `-e NAME`.
    const spec: McpServerSpec = {
      name: 'gh', kind: 'local', command: 'docker',
      args: ['run', '-i', '--rm', '-e', 'GITHUB_TOKEN', '-e', 'GITHUB_HOST', 'ghcr.io/github/github-mcp-server:1.0'].map((value) => ({ value })),
      env: [{ name: 'GITHUB_TOKEN', value: '' }, { name: 'GITHUB_HOST', value: 'github.example.test' }],
    };
    const cleaned = withoutEmptyValues(spec);
    expect(cleaned.env).toEqual([{ name: 'GITHUB_HOST', value: 'github.example.test' }]);
    expect(cleaned.args!.map((a) => a.value)).toEqual(['run', '-i', '--rm', '-e', 'GITHUB_HOST', 'ghcr.io/github/github-mcp-server:1.0']);
  });

  it('keeps every docker argument it cannot tie to a dropped row', () => {
    const args = ['run', '-i', '-e', 'OWN_VAR', '-e', 'KEY=value', '-e', 'TOKEN', '--rm', 'image:1', '-e', 'TOKEN'].map((value) => ({ value }));
    const spec: McpServerSpec = { name: 'x', kind: 'local', command: 'docker', args, env: [{ name: 'TOKEN', value: '' }] };
    // OWN_VAR has no row (the person forwards it on purpose); KEY=value carries its own value; after the
    // image every argument is the server's own, even one that looks like a docker flag.
    expect(withoutEmptyValues(spec).args!.map((a) => a.value)).toEqual(['run', '-i', '-e', 'OWN_VAR', '-e', 'KEY=value', '--rm', 'image:1', '-e', 'TOKEN']);
    // A variable that still has a row with a value keeps its flag.
    const twice: McpServerSpec = { ...spec, env: [{ name: 'TOKEN', value: '' }, { name: 'TOKEN', value: 't' }] };
    expect(withoutEmptyValues(twice).args).toEqual(args);
    // Only docker reads `-e NAME` as "pass this variable on".
    const other: McpServerSpec = { ...spec, command: 'srv' };
    expect(withoutEmptyValues(other).args).toEqual(args);
    expect(withoutEmptyValues({ ...spec, command: '/usr/local/bin/docker' }).args!.map((a) => a.value)).toEqual(['run', '-i', '-e', 'OWN_VAR', '-e', 'KEY=value', '--rm', 'image:1', '-e', 'TOKEN']);
    // Its long flag too, and only for `docker run`, whose options come before the image.
    const long: McpServerSpec = { ...spec, args: ['run', '--env', 'TOKEN', 'image:1'].map((value) => ({ value })) };
    expect(withoutEmptyValues(long).args!.map((a) => a.value)).toEqual(['run', 'image:1']);
    const notRun: McpServerSpec = { ...spec, args: ['compose', '-e', 'TOKEN'].map((value) => ({ value })) };
    expect(withoutEmptyValues(notRun).args).toEqual(notRun.args);
  });
});

describe('MCP_SERVER_NAME', () => {
  it('is the name rule validateSpec uses', () => {
    for (const name of ['context7', 'a'.repeat(64), '_-x', 'my-server_2']) expect(MCP_SERVER_NAME.test(name), name).toBe(true);
    for (const name of ['', 'a'.repeat(65), '-s', 'a b', 'plugin:data:hex', 'a.b', 'x/y']) expect(MCP_SERVER_NAME.test(name), name).toBe(false);
  });
});
