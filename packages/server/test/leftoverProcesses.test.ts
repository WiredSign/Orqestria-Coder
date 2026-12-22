import { afterEach, expect, it, vi } from 'vitest';

const exec = vi.hoisted(() => vi.fn((...args: any[]) => {
  args.at(-1)(new Error('process enumeration unavailable'));
}));
vi.mock('node:child_process', () => ({ execFile: exec }));
import { leftoverProcesses } from '../src/leftoverProcesses.ts';

afterEach(() => { vi.clearAllMocks(); });

it('does not run POSIX orphan discovery on Windows for checkpoints or cleanup', async () => {
  await expect(leftoverProcesses('C:\\work\\project', undefined, 'win32')).resolves.toEqual([]);
  expect(exec).not.toHaveBeenCalled();
});

it('preserves a supported platform enumeration failure instead of claiming a clean scan', async () => {
  await expect(leftoverProcesses('/work/project', undefined, 'linux')).rejects.toThrow('process enumeration unavailable');
  expect(exec).toHaveBeenCalledWith('ps', expect.any(Array), expect.any(Object), expect.any(Function));
});
