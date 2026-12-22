import { describe, expect, it } from 'vitest';
import { checksumFor, nodeArchives } from '../scripts/node.ts';

describe('the Node the app brings', () => {
  it('comes from nodejs.org for both kinds of Mac', () => {
    expect(nodeArchives('24.21.0')).toEqual([
      { arch: 'arm64', url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-darwin-arm64.tar.gz', file: 'node-v24.21.0-darwin-arm64.tar.gz' },
      { arch: 'x64', url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-darwin-x64.tar.gz', file: 'node-v24.21.0-darwin-x64.tar.gz' },
    ]);
  });

  it('comes from nodejs.org for both kinds of Linux computer', () => {
    expect(nodeArchives('24.21.0', 'linux')).toEqual([
      { arch: 'arm64', url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-arm64.tar.gz', file: 'node-v24.21.0-linux-arm64.tar.gz' },
      { arch: 'x64', url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.gz', file: 'node-v24.21.0-linux-x64.tar.gz' },
    ]);
  });

  it('is checked against the published checksums', () => {
    const shasums = [
      'aaaa1111  node-v24.21.0-darwin-arm64.tar.gz',
      'bbbb2222  node-v24.21.0-darwin-arm64.tar.xz',
    ].join('\n');
    expect(checksumFor(shasums, 'node-v24.21.0-darwin-arm64.tar.gz')).toBe('aaaa1111');
    expect(() => checksumFor(shasums, 'node-v24.21.0-darwin-x64.tar.gz')).toThrow('no checksum for node-v24.21.0-darwin-x64.tar.gz');
  });
});
