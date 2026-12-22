import { describe, expect, it } from 'vitest';
import { isInside } from '../src/paths.ts';

describe('isInside', () => {
  it('knows the folder itself, its children and what lies outside', () => {
    expect(isInside('/tmp', '/tmp', 'darwin')).toBe(true);
    expect(isInside('/tmp/a/b', '/tmp', 'darwin')).toBe(true);
    expect(isInside('/tmp2', '/tmp', 'darwin')).toBe(false);
    expect(isInside('/', '/tmp', 'darwin')).toBe(false);
    expect(isInside('/tmp/../etc', '/tmp', 'darwin')).toBe(false);
    expect(isInside('/tmp/..', '/tmp', 'darwin')).toBe(false);
  });

  it('keeps folders named ..something inside their parent', () => {
    // A name that merely starts with two dots is an ordinary folder (a forbidden temp folder must hold it).
    expect(isInside('/tmp/..x/repo', '/tmp', 'darwin')).toBe(true);
    expect(isInside('/tmp/..x', '/tmp', 'darwin')).toBe(true);
    expect(isInside('/tmp/...', '/tmp', 'darwin')).toBe(true);
    expect(isInside('C:\\Temp\\..cache\\repo', 'C:\\Temp', 'win32')).toBe(true);
    expect(isInside('C:\\Temp\\..cache', 'c:/temp', 'win32')).toBe(true);
  });

  it('applies the Windows rules on win32: case, either slash, other drives', () => {
    expect(isInside('C:\\Temp', 'C:\\Temp', 'win32')).toBe(true);
    expect(isInside('c:/temp/a', 'C:\\TEMP', 'win32')).toBe(true);
    expect(isInside('C:\\Temp2', 'C:\\Temp', 'win32')).toBe(false);
    expect(isInside('C:\\Temp\\..\\x', 'C:\\Temp', 'win32')).toBe(false);
    expect(isInside('D:\\Temp\\a', 'C:\\Temp', 'win32')).toBe(false);
    // On POSIX they are different paths.
    expect(isInside('/tmp/A', '/tmp/a', 'darwin')).toBe(false);
  });
});
