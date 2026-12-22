import { describe, expect, it } from 'vitest';
import { gitCommitHref, gitFocus, gitItemHref } from '../app/gitLinks';

describe('Git page links', () => {
  it('opens the connection wizard only from its exact action route', () => {
    expect(gitFocus('#/git/connect')).toEqual({ connect: true });
    expect(gitFocus('#/git/connect/anything')).toBeUndefined();
    expect(gitFocus('#/git/connect?token=secret')).toBeUndefined();
  });
  it('reads #/git/item/<id> and #/git/commit/<sha>, a commit id in lower case', () => {
    expect(gitFocus('#/git/item/wi-1')).toEqual({ workItemId: 'wi-1' });
    expect(gitFocus('#/git/commit/0123abc')).toEqual({ sha: '0123abc' });
    expect(gitFocus('#/git/commit/0123ABCdef')).toEqual({ sha: '0123abcdef' });
    // Whether it can name a commit is the page's to say.
    expect(gitFocus('#/git/commit/nowhere')).toEqual({ sha: 'nowhere' });
  });

  it('makes the item link and reads it back', () => {
    expect(gitItemHref('a/b c')).toBe('#/git/item/a%2Fb%20c');
    expect(gitFocus(gitItemHref('a/b c'))).toEqual({ workItemId: 'a/b c' });
  });

  it('makes the commit link and reads it back', () => {
    expect(gitCommitHref('0123abc')).toBe('#/git/commit/0123abc');
    expect(gitFocus(gitCommitHref('0123ABC'))).toEqual({ sha: '0123abc' });
  });

  it('reads nothing from another page, another kind or a broken escape', () => {
    for (const hash of ['', '#/git', '#/git/item', '#/git/item/', '#/git/branch/main', '#/board/item/wi-1', '#/git/item/%E0%A4%A']) expect(gitFocus(hash), hash).toBeUndefined();
  });
});
