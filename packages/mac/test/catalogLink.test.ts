import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { bindCatalogLinks, catalogNavigationScript, parseCatalogLink, parseRepositoryProjectLink } from '../src/catalogLink.ts';

const link = 'orqestria://catalog/install?package=crm-starter&version=1.2.3';
const repositoryLink = 'orqestria://catalog/project?repository=krayin';

describe('catalog handoff', () => {
  it('allows a curated repository identifier without accepting source, destination or execution instructions', () => {
    expect(parseRepositoryProjectLink(repositoryLink)).toEqual({repository: 'krayin'});
    expect(parseCatalogLink(repositoryLink)).toBeNull();
    expect(parseRepositoryProjectLink(link)).toBeNull();
    for (const invalid of [
      'orqestria://catalog/project?repository=', 'orqestria://catalog/project?repository=../krayin',
      'orqestria://catalog/project?repository=Krayin', 'orqestria://catalog/project?repository=krayin%00',
      'orqestria://catalog/project?repository=krayin%0a', 'orqestria://catalog/project?repository=%2Ftmp',
      'orqestria://catalog/a/../project?repository=krayin', 'orqestria://catalog/project/?repository=krayin',
      'orqestria://catalog:123/project?repository=krayin', 'orqestria://user@catalog/project?repository=krayin',
      'https://catalog/project?repository=krayin', 'orqestria://elsewhere/project?repository=krayin',
      `${repositoryLink}&repository=other`, `${repositoryLink}&url=https://evil.test/repo`,
      `${repositoryLink}&parentPath=/tmp`, `${repositoryLink}&team=owner`, `${repositoryLink}&command=npm-install`,
      `${repositoryLink}&version=1.0.0`, `${repositoryLink}#anything`, `${repositoryLink} `,
      `orqestria://catalog/project?repository=${'a'.repeat(81)}`,
    ]) expect(parseRepositoryProjectLink(invalid), invalid).toBeNull();
  });

  it('delivers repository preview routes on cold start, macOS open-url, and warm second-instance events', () => {
    const app = new EventEmitter();
    const open = vi.fn(), show = vi.fn();
    const inbox = bindCatalogLinks(app, ['electron', repositoryLink], open, show);
    expect(open).not.toHaveBeenCalled();
    inbox.ready();
    expect(open).toHaveBeenLastCalledWith('#/catalog?repository=krayin');
    app.emit('open-url', {preventDefault: vi.fn()}, repositoryLink.replace('krayin', 'erpnext'));
    expect(open).toHaveBeenLastCalledWith('#/catalog?repository=erpnext');
    inbox.pause();
    app.emit('second-instance', {}, ['electron', link, repositoryLink.replace('krayin', 'wekan')]);
    expect(open).toHaveBeenCalledTimes(2);
    inbox.ready();
    expect(open).toHaveBeenLastCalledWith('#/catalog?repository=wekan');
    app.emit('open-url', {preventDefault: vi.fn()}, `${repositoryLink}&url=https://evil.test`);
    expect(open).toHaveBeenCalledTimes(3);
    expect(show).toHaveBeenCalledTimes(3);
  });
  it('uses the same exact version contract as desktop bundles and PHP publication', () => {
    const cases = JSON.parse(readFileSync(new URL('../../server/test/fixtures/catalog-conformance.json', import.meta.url), 'utf8')) as { validVersions: string[]; invalidVersions: string[] };
    for (const version of cases.validVersions) expect(parseCatalogLink(`orqestria://catalog/install?package=crm&version=${encodeURIComponent(version)}`)?.version).toBe(version);
    for (const version of cases.invalidVersions) expect(parseCatalogLink(`orqestria://catalog/install?package=crm&version=${encodeURIComponent(version)}`), version).toBeNull();
  });

  it('allows only an exact package/version selection, never a network or file target', () => {
    expect(parseCatalogLink(link)).toEqual({ package: 'crm-starter', version: '1.2.3' });
    expect(parseCatalogLink(`${link}-rc.1%2Bbuild.7`)?.version).toBe('1.2.3-rc.1+build.7');
    for (const invalid of [
      'https://catalog/install?package=crm&version=1.0.0',
      'orqestria://evil/install?package=crm&version=1.0.0',
      'orqestria://user@catalog/install?package=crm&version=1.0.0',
      'orqestria://catalog:9/install?package=crm&version=1.0.0',
      'orqestria://catalog/other?package=crm&version=1.0.0',
      'orqestria://catalog/a/../install?package=crm&version=1.0.0',
      `${link}&url=https://evil.test`, `${link}#fragment`, `${link}&package=other`,
      'orqestria://catalog/install?package=../../etc&version=1.0.0',
      'orqestria://catalog/install?package=crm&version=latest',
      'orqestria://catalog/install?package=crm&version=01.0.0',
      'orqestria://catalog/install?package=crm&version=1.0.0-01',
      'orqestria://catalog/install?package=crm&version=1.0.0%0a',
      'file:///etc/passwd', '',
    ]) expect(parseCatalogLink(invalid), invalid).toBeNull();
  });

  it('queues cold argv before runtime readiness and sends only the latest valid selection', () => {
    const app = new EventEmitter();
    const open = vi.fn();
    const show = vi.fn();
    const inbox = bindCatalogLinks(app, ['electron', '/app', link], open, show);
    expect(open).not.toHaveBeenCalled();
    const event = { preventDefault: vi.fn() };
    app.emit('open-url', event, link.replace('1.2.3', '2.0.0'));
    app.emit('open-url', event, 'file:///etc/passwd');
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    inbox.ready();
    expect(open).toHaveBeenCalledExactlyOnceWith('#/catalog?package=crm-starter&version=2.0.0');
    inbox.ready();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('handles real event signatures for open-url and second-instance, retaining normal activation', () => {
    const app = new EventEmitter();
    const open = vi.fn();
    const show = vi.fn();
    const inbox = bindCatalogLinks(app, [], open, show);
    inbox.ready();
    const event = { preventDefault: vi.fn() };
    app.emit('open-url', event, link);
    expect(open).toHaveBeenLastCalledWith('#/catalog?package=crm-starter&version=1.2.3');
    app.emit('second-instance', {}, ['electron', '/app', link.replace('1.2.3', '3.0.0')], '/cwd', {});
    expect(open).toHaveBeenLastCalledWith('#/catalog?package=crm-starter&version=3.0.0');
    app.emit('second-instance', {}, ['electron', '/app'], '/cwd', {});
    expect(open).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledTimes(3);
    inbox.pause();
    app.emit('open-url', event, link);
    expect(open).toHaveBeenCalledTimes(2);
    inbox.ready();
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('reopens an identical catalog selection once, without double-rendering a different selection', () => {
    const window = new EventTarget();
    let hash = '#/hub';
    const location = {
      get hash() { return hash; },
      set hash(next: string) {
        if (next === hash) return;
        hash = next;
        // Browsers send this event when assignment changes the fragment, never for the same hash.
        window.dispatchEvent(new Event('hashchange'));
      },
    };
    const render = vi.fn();
    window.addEventListener('hashchange', render);
    const app = new EventEmitter();
    const inbox = bindCatalogLinks(app, [], next => {
      runInNewContext(catalogNavigationScript(next), { location, window, HashChangeEvent: Event });
    }, vi.fn());
    inbox.ready();
    const event = { preventDefault() {} };
    app.emit('open-url', event, link);
    expect(render).toHaveBeenCalledTimes(1);
    app.emit('open-url', event, link);
    expect(render).toHaveBeenCalledTimes(2);
    app.emit('open-url', event, link.replace('1.2.3', '2.0.0'));
    expect(render).toHaveBeenCalledTimes(3);
    expect(hash).toBe('#/catalog?package=crm-starter&version=2.0.0');
  });
});
