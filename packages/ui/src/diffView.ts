/**
 * The unified diff the task modal's Git tab and the Git page both show: one line per span, added
 * and removed lines and hunk headers coloured (app.css `.diff`). The patch goes in as text.
 */
import { m } from '@orqestria/i18n';
import { h } from './dom';

/**
 * The class of each line. A file's headers (`--- a/x`, `+++ b/x`, `index …`) run from its
 * `diff …` line, or the top of the patch, to its first hunk; inside a hunk every line is content,
 * so a removed line that starts with `--` (an SQL comment) is still a removed line.
 */
function lineClasses(lines: string[]): string[] {
  let inHeader = true;
  return lines.map((line) => {
    if (line.startsWith('diff ')) inHeader = true;
    else if (line.startsWith('@@')) inHeader = false;
    else if (!inHeader && line.startsWith('+')) return 'diff__add';
    else if (!inHeader && line.startsWith('-')) return 'diff__del';
    return line.startsWith('@@') ? 'diff__hunk' : '';
  });
}

/** `patch` is `git diff` output; `truncated` adds a notice that the server cut it short. */
export function renderUnifiedDiff(patch: string, truncated: boolean): HTMLElement {
  const lines = patch.split('\n');
  const classes = lineClasses(lines);
  return h('pre', { class: 'diff' },
    ...lines.map((line, index) => h('span', { class: classes[index] }, `${line}\n`)),
    truncated ? h('span', { class: 'diff__hunk' }, m.task_git_diff_truncated()) : '');
}
