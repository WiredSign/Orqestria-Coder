import { afterEach, expect, it, vi } from 'vitest';
import { readToken } from '../src/client/api';

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  document.head.querySelector('meta[name="orqestria-token"]')?.remove();
});

it('keeps browser authority in tab storage and survives a managed unauthenticated HTML reload', () => {
  const meta = document.createElement('meta');
  meta.name = 'orqestria-token'; meta.content = 'injected-owner';
  document.head.append(meta);
  expect(readToken()).toBe('injected-owner');
  expect(sessionStorage.getItem('orqestria.owner-token')).toBe('injected-owner');
  meta.content = '';
  expect(readToken()).toBe('injected-owner');
  expect(document.cookie).not.toContain('injected-owner');
  sessionStorage.setItem('orqestria.owner-token', 'paired-owner');
  expect(readToken()).toBe('paired-owner');
});

it('lets authenticated desktop injection replace a stale tab token', () => {
  sessionStorage.setItem('orqestria.owner-token', 'old');
  const meta = document.createElement('meta');
  meta.name = 'orqestria-token'; meta.content = 'new';
  document.head.append(meta);
  expect(readToken()).toBe('new');
  expect(sessionStorage.getItem('orqestria.owner-token')).toBe('new');
});

it('can still use authenticated injection when browser storage is unavailable', () => {
  const meta = document.createElement('meta');
  meta.name = 'orqestria-token'; meta.content = 'desktop';
  document.head.append(meta);
  vi.spyOn(document.defaultView!, 'sessionStorage', 'get').mockImplementation(() => { throw new Error('disabled'); });
  expect(readToken()).toBe('desktop');
});
