import { describe, expect, it } from 'vitest';
import { baseName, isAbsolutePath, pathParts } from '../src/paths';

// The runtime reports paths in its own platform's style; the page reads either.
describe('absolute paths', () => {
  it('knows a POSIX path, a drive path of either slash and a network share from a relative path', () => {
    for (const absolute of ['/', '/Users/me', 'C:\\', 'C:\\Users\\me', 'c:/Users/me', 'D:/', '\\\\server\\share', '\\\\server\\share\\code']) {
      expect(isAbsolutePath(absolute), absolute).toBe(true);
    }
    for (const relative of ['', 'code', 'code/api', '~', '~/Projects', '~\\Projects', '.\\code', 'C:', 'C:code', 'https://example.com']) {
      expect(isAbsolutePath(relative), relative).toBe(false);
    }
  });
});

describe('the parts of a path', () => {
  it('splits a POSIX path at its root', () => {
    expect(pathParts('/')).toEqual({ root: '/', parts: [] });
    expect(pathParts('/Users/me/code')).toEqual({ root: '/', parts: ['Users', 'me', 'code'] });
    expect(pathParts('/Users//me/code/')).toEqual({ root: '/', parts: ['Users', 'me', 'code'] });
  });

  it('splits a drive path at the drive, whichever slash it uses', () => {
    expect(pathParts('C:\\')).toEqual({ root: 'C:\\', parts: [] });
    expect(pathParts('C:\\Users\\me\\code')).toEqual({ root: 'C:\\', parts: ['Users', 'me', 'code'] });
    expect(pathParts('d:/Work/api/')).toEqual({ root: 'd:\\', parts: ['Work', 'api'] });
    expect(pathParts('C:/Users\\me')).toEqual({ root: 'C:\\', parts: ['Users', 'me'] });
  });

  it('keeps a network share together as the root', () => {
    expect(pathParts('\\\\server\\share')).toEqual({ root: '\\\\server\\share\\', parts: [] });
    expect(pathParts('\\\\server\\share\\code\\api')).toEqual({ root: '\\\\server\\share\\', parts: ['code', 'api'] });
  });

  it('leaves a backslash in a POSIX folder name alone, and splits a relative path at both slashes', () => {
    expect(pathParts('/home/me/a\\b')).toEqual({ root: '/', parts: ['home', 'me', 'a\\b'] });
    expect(pathParts('code\\api/src')).toEqual({ root: '', parts: ['code', 'api', 'src'] });
    expect(pathParts('')).toEqual({ root: '', parts: [] });
  });
});

describe('the name of a folder', () => {
  it('is its last part, with or without a trailing slash', () => {
    expect(baseName('/Users/me/code/api')).toBe('api');
    expect(baseName('/Users/me/code/api/')).toBe('api');
    expect(baseName('C:\\Users\\me\\code\\my-app')).toBe('my-app');
    expect(baseName('C:/Users/me/code/my-app/')).toBe('my-app');
    expect(baseName('\\\\server\\share\\code\\crm')).toBe('crm');
    expect(baseName('/home/me/a\\b')).toBe('a\\b');
    expect(baseName('api')).toBe('api');
  });

  it('is the drive or the share for a root, and empty for the top of a POSIX tree', () => {
    expect(baseName('C:\\')).toBe('C:');
    expect(baseName('\\\\server\\share\\')).toBe('share');
    expect(baseName('/')).toBe('');
    expect(baseName('')).toBe('');
  });
});
