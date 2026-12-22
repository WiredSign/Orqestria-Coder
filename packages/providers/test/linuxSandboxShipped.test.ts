import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { linuxSandboxBinaryName, linuxSandboxSource, shippedLinuxSandbox } from '../src/linuxSandbox.ts';

describe('the launcher a release builds ahead', () => {
  it('is named by architecture and by the hash of the source it was built from', () => {
    const x64 = linuxSandboxBinaryName('x64');
    expect(x64).toMatch(/^orqestria-linux-sandbox-x64-[0-9a-f]{16}$/);
    expect(linuxSandboxBinaryName('arm64')).toMatch(/^orqestria-linux-sandbox-arm64-[0-9a-f]{16}$/);
    expect(linuxSandboxBinaryName('arm64').slice(-16)).not.toBe(x64.slice(-16));
    expect(linuxSandboxBinaryName('x64')).toBe(x64);
    expect(linuxSandboxSource()).toContain('seccomp');
  });

  it('is looked for beside the bundled runtime', () => {
    const runtime = resolve('/opt/orqestria/current/runtime');
    const bundle = pathToFileURL(join(runtime, 'orqestria.mjs')).href;
    expect(shippedLinuxSandbox(bundle, 'arm64')).toBe(join(runtime, 'linux-sandbox', linuxSandboxBinaryName('arm64')));
  });
});
