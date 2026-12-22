import { describe, expect, it } from 'vitest';
import { chatFocus, chatHref, chatMessageFocus, documentFocus, documentHref, taskFocus, taskHref, roadmapFocus, roadmapHref, errorTicketFocus, errorTicketHref, securityFindingFocus, securityFindingHref } from '../app/appLinks';
import { isAppRoute } from '../src/markdown';

describe('App links', () => {
  it.each([
    [roadmapHref, roadmapFocus, '#/roadmap/item/a%2Fb%20c'],
    [errorTicketHref, errorTicketFocus, '#/errors/ticket/a%2Fb%20c'],
    [securityFindingHref, securityFindingFocus, '#/project-security/finding/a%2Fb%20c'],
  ] as const)('round-trips record links and rejects malformed destinations', (href, focus, expected) => {
    expect(href('a/b c')).toBe(expected);
    expect(focus(expected)).toBe('a/b c');
    expect(focus(expected + '/extra')).toBeUndefined();
    expect(focus(expected.replace('a%2Fb%20c', '%E0%A4%A'))).toBeUndefined();
    expect(focus('#/board/item/w1')).toBeUndefined();
  });

  it('makes the task, conversation and document links and reads them back', () => {
    expect(taskHref('a/b c')).toBe('#/board/item/a%2Fb%20c');
    expect(taskFocus(taskHref('a/b c'))).toBe('a/b c');
    expect(chatHref('c1')).toBe('#/hub/chat/c1');
    expect(chatFocus(chatHref('c1'))).toBe('c1');
    expect(documentHref('d1')).toBe('#/knowledge/doc/d1');
    expect(documentFocus(documentHref('d1'))).toBe('d1');
  });

  it('reads nothing from another page, another kind, an empty id or a broken escape', () => {
    for (const hash of ['', '#/board', '#/board/item', '#/board/item/', '#/board/card/w1', '#/hub/item/w1', '#/board/item/%E0%A4%A', '#/board/item/w1/more']) {
      expect(taskFocus(hash), hash).toBeUndefined();
    }
    expect(chatFocus('#/board/item/w1')).toBeUndefined();
    expect(documentFocus('#/knowledge')).toBeUndefined();
  });

  it('opens a conversation at one of its messages, as a work item links the messages it quotes', () => {
    expect(chatHref('c1', 'm 1')).toBe('#/hub/chat/c1/m%201');
    expect(chatFocus(chatHref('c1', 'm 1'))).toBe('c1');
    expect(chatMessageFocus(chatHref('c1', 'm 1'))).toBe('m 1');
    expect(chatMessageFocus(chatHref('c1'))).toBeUndefined();
    expect(chatFocus('#/hub/chat/c1/m1/more')).toBeUndefined();
    expect(isAppRoute('#/board/item/w1/m1')).toBe(false);
  });

  it('makes only links the reading view keeps', () => {
    for (const href of [taskHref('w-1'), chatHref('c-1'), chatHref('c-1', 'm-1'), documentHref('d-1')]) expect(isAppRoute(href), href).toBe(true);
  });
});
it('links an exact knowledge revision without changing legacy links',async()=>{
 const {documentVersionFocus}=await import('../app/appLinks');
 expect(documentFocus(documentHref('source',3))).toBe('source');
 expect(documentVersionFocus(documentHref('source',3))).toBe(3);
 expect(documentVersionFocus(documentHref('source'))).toBeUndefined();
 expect(isAppRoute(documentHref('source',3))).toBe(true);
});
