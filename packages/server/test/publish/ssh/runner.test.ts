import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { bootstrapCommand, RUNNER_SOURCE } from '../../../src/publish/ssh/runner.ts';
import { generateSshKey } from '../../../src/publish/ssh/keys.ts';
// The uploaded runner executes on a POSIX SSH host and requires fcntl.
it.skipIf(process.platform === 'win32')('passes the actual remote runner security and rollback regression suite', () => {
  const test = fileURLToPath(new URL('./runner_checks.py', import.meta.url));
  const runner = fileURLToPath(new URL('../../../src/publish/ssh/assets/runner.py', import.meta.url));
  expect(() => execFileSync('python3', ['-B', test, runner], { encoding: 'utf8' })).not.toThrow();
});

it('keeps pasted installer lines short and decodes exactly the trusted runner', () => {
  const key = generateSshKey('target');
  const connection = { host: 'example.com', port: 22, username: 'root', fingerprint: '', keyRef: '', targetId: 'target' };
  const script = bootstrapCommand(connection, key.publicKey);
  expect(Math.max(...script.split('\n').map(line => line.length))).toBeLessThan(1024);
  const encoded = script.split("<<'ORQESTRIA_RUNNER_BASE64'\n")[1]?.split('\nORQESTRIA_RUNNER_BASE64\n')[0];
  expect(encoded).toBeDefined();
  expect(encoded!.split('\n').every(line => line.length <= 76)).toBe(true);
  expect(Buffer.from(encoded!, 'base64').toString()).toBe(RUNNER_SOURCE);
  expect(() => execFileSync('sh', ['-n'], { input: script })).not.toThrow();
  expect(script).not.toContain(key.privateKey);
  expect(bootstrapCommand({ ...connection, username: 'ubuntu' }, key.publicKey)).toBe(script);
  expect(script).toContain(Buffer.from('restrict,command=').toString('base64').slice(0, 16));
  expect(() => bootstrapCommand({ ...connection, targetId: 'target;touch /tmp/injected' }, key.publicKey)).toThrow();
  expect(() => bootstrapCommand(connection, key.publicKey + "\ncommand=evil")).toThrow();
});
