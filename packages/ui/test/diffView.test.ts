import { describe, expect, it } from 'vitest';
import { renderUnifiedDiff } from '../src/diffView';

const PATCH = [
  'diff --git a/a.txt b/a.txt',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1,2 +1,2 @@',
  ' same',
  '-old',
  '+new',
].join('\n');

describe('renderUnifiedDiff', () => {
  it('marks added, removed and hunk lines and the truncation', () => {
    const pre = renderUnifiedDiff(PATCH, true);
    expect(pre.tagName).toBe('PRE');
    expect(pre.classList.contains('diff')).toBe(true);
    const spans = [...pre.children] as HTMLElement[];
    const classOf = (text: string) => spans.find((span) => span.textContent === `${text}\n`)?.className;
    expect(classOf('+new')).toBe('diff__add');
    expect(classOf('-old')).toBe('diff__del');
    expect(classOf('@@ -1,2 +1,2 @@')).toBe('diff__hunk');
    expect(classOf(' same')).toBe('');
    // The file headers start with the same characters as an added or a removed line but are neither.
    expect(classOf('+++ b/a.txt')).toBe('');
    expect(classOf('--- a/a.txt')).toBe('');
    const last = spans[spans.length - 1]!;
    expect(last.className).toBe('diff__hunk');
    expect(last.textContent).toBe('[diff truncated]');
  });

  it('reads file headers only before a file\'s first hunk: a removed "-- comment" or an added "++x" is a change', () => {
    const pre = renderUnifiedDiff([
      'diff --git a/q.sql b/q.sql',
      '--- a/q.sql',
      '+++ b/q.sql',
      '@@ -1,2 +1,2 @@',
      '--- an old SQL comment',
      '+++counter;',
      'diff --git a/b.txt b/b.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/b.txt',
      '@@ -0,0 +1 @@',
      '+added',
    ].join('\n'), false);
    const classes = [...pre.children].map((span) => [span.textContent?.trimEnd(), span.className]);
    expect(classes).toEqual([
      ['diff --git a/q.sql b/q.sql', ''],
      ['--- a/q.sql', ''],
      ['+++ b/q.sql', ''],
      ['@@ -1,2 +1,2 @@', 'diff__hunk'],
      ['--- an old SQL comment', 'diff__del'],
      ['+++counter;', 'diff__add'],
      // The next file of a whole-commit patch has headers of its own.
      ['diff --git a/b.txt b/b.txt', ''],
      ['new file mode 100644', ''],
      ['--- /dev/null', ''],
      ['+++ b/b.txt', ''],
      ['@@ -0,0 +1 @@', 'diff__hunk'],
      ['+added', 'diff__add'],
    ]);
  });

  it('shows no truncation notice for a complete patch and keeps every line', () => {
    const pre = renderUnifiedDiff(PATCH, false);
    expect(pre.textContent).toBe(`${PATCH}\n`);
    expect(pre.textContent).not.toContain('truncated');
  });

  it('puts the patch in as text, never as markup', () => {
    const pre = renderUnifiedDiff('+<img src=x onerror=alert(1)>', false);
    expect(pre.querySelector('img')).toBeNull();
    expect(pre.textContent).toBe('+<img src=x onerror=alert(1)>\n');
  });
});
