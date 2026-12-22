import { describe, expect, it } from 'vitest';
import { agentToolPath, folderOwner } from '../src/environment/agentPath.ts';

describe('agentToolPath', () => {
  const d = {
    projects: [{ id: 'p1', repoPath: '/repo' }],
    worktreesOf: () => [{ path: '/worktrees/p1/w1', workItemId: 'w1' }],
    binOf: (owner: string) => `/env/owners/${owner.replace(':', '-')}/bin`,
  };
  it('puts the task folder first, then the project, even before either is prepared', () => {
    expect(agentToolPath('/worktrees/p1/w1', d)).toBe('/env/owners/task-w1/bin:/env/owners/project-p1/bin');
    expect(agentToolPath('/repo', d)).toBe('/env/owners/project-p1/bin');
    expect(agentToolPath('/somewhere/else', d)).toBeNull();
  });
});

describe('folderOwner', () => {
  it('names the main environment for the checkout (with the project\'s settings) and the task\'s for its worktree (with none)', () => {
    const d = { projects: [{ id: 'p1', repoPath: '/repo', settings: { launch: { env: {} } } }], worktreesOf: () => [{ path: '/worktrees/p1/w1', workItemId: 'w1' }] };
    expect(folderOwner('/repo', d)).toEqual({ owner: 'project:p1', settings: { launch: { env: {} } }, repoPath: '/repo' });
    expect(folderOwner('/worktrees/p1/w1', d)).toEqual({ owner: 'task:w1', settings: {}, repoPath: '/repo' });
    expect(folderOwner('/elsewhere', d)).toBeNull();
  });
});
