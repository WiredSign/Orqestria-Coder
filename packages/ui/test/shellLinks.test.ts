import { expect, it } from 'vitest';
import { shellFocus } from '../app/appLinks';
it('reads project-scoped task and voice menu links safely', () => {
  expect(shellFocus('#/board/shell/p%201/t%202')).toEqual({ kind: 'task', projectId: 'p 1', taskId: 't 2' });
  expect(shellFocus('#/hub/voice/p')).toEqual({ kind: 'voice', projectId: 'p' });
  for (const hash of ['#/hub/voice/', '#/hub/voice/%zz', '#/board/shell/p', '#/hub/voice/p/extra']) expect(shellFocus(hash)).toBeNull();
});
