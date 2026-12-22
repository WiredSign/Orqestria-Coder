import { describe, expect, it } from 'vitest';
import type { Leftovers } from '../src/roadmap/leftovers.ts';
import { extractRoadmapIdeas, roadmapBlock, ROADMAP_FENCE } from '../src/roadmap/prompt.ts';
import type { RoadmapItem, RoadmapPlan } from '../src/roadmap/types.ts';
import { computeProgress } from '../src/roadmap/progress.ts';

const plan = (over: Partial<RoadmapPlan> = {}): RoadmapPlan => ({ projectId: 'p', goal: '', audience: '', releaseGoal: '', release: 1, version: 1, updatedAt: null, ...over });
let n = 0;
const item = (title: string, parentId: string | null, over: Partial<RoadmapItem> = {}): RoadmapItem => ({
  id: `i${(n += 1)}`, projectId: 'p', parentId, position: 0, title, description: '', kind: 'capability', route: null, committed: true,
  origin: 'person', sources: [], createdBy: 't', version: 1, createdAt: '', updatedAt: '', archivedAt: null, ...over,
});

describe('the PROJECT ROADMAP block', () => {
  it('writes the plan as indented lines with ids', () => {
    n = 0;
    const clients = item('Ügyfelek', null);
    const sheet = item('Ügyféladatlap', clients.id);
    const excel = item('Excel import', clients.id, { committed: false });
    const block = roadmapBlock({ plan: plan({ goal: 'Ügyfélnyilvántartó kis irodáknak.', audience: 'Kis irodák', releaseGoal: 'Ügyfelek és visszahívások' }), items: [clients, sheet, excel], leftovers: null });
    expect(block).toBe([
      'Goal: Ügyfélnyilvántartó kis irodáknak.',
      'For: Kis irodák',
      'First version: Ügyfelek és visszahívások',
      'Plan:',
      '- [planned] Ügyfelek (id: i1)',
      '  - [planned] Ügyféladatlap (id: i2)',
      '  - [idea] Excel import (id: i3)',
    ].join('\n'));
  });

  it('is null for an empty plan', () => {
    expect(roadmapBlock({ plan: plan(), items: [], leftovers: null })).toBeNull();
  });

  it('tells agents which parts are unassessed, waiting, working or outside the release', () => {
    const bare = item('Unassessed', null);
    const waiting = item('Waiting', null);
    const working = item('Working', null);
    const idea = item('Maybe later', null, { committed: false });
    const items = [bare, waiting, working, idea];
    const progress = computeProgress({ items, criteria: [], checks: [], verifications: [], links: [] });
    const text = roadmapBlock({ plan: plan(), items, leftovers: null, progress, live: {
      [waiting.id]: { waiting: 'unmerged', working: null, workTitle: 'Waiting task' },
      [working.id]: { waiting: null, working: 'Leo', workTitle: 'Working task' },
      [idea.id]: { waiting: null, working: 'Leo', workTitle: 'Future task' },
    } })!;
    expect(text).toContain('- [unassessed] Unassessed');
    expect(text).toContain('- [waiting: unmerged; proof: unassessed] Waiting');
    expect(text).toContain('- [working; proof: unassessed] Working');
    expect(text).toContain('- [idea] Maybe later');
  });

  it('folds the deepest levels over budget', () => {
    n = 0;
    const a = item('A main part with a long enough title', null);
    const b = item('B second level with a long enough title', a.id);
    const deep = ['C1', 'C2', 'C3'].map((t) => item(`${t} third level with a long enough title`, b.id));
    const block = roadmapBlock({ plan: plan({ goal: 'Goal.' }), items: [a, b, ...deep], leftovers: null }, 220)!;
    expect(block).toContain('(+3 more)');
    expect(block).not.toContain('C1 third level');
    expect(block).toContain('B second level');
  });

  it('adds leftovers lines', () => {
    const leftovers: Leftovers = {
      checkedAt: '',
      branches: [{ branch: 'orq/notes', ahead: 2, lastCommitAt: '', lastAuthor: 'Leo', worktreePath: null, workItem: { id: 'w', title: 'Jegyzetek mentése', state: 'done', conversationId: null, why: null }, agents: ['Leo'], owner: 'orqestria', reason: 'done' }],
      uncommitted: [{ path: '/repo', scope: 'checkout', branch: 'main', files: 3, incomplete: false, newestAt: null, workItem: null, agents: [], owner: 'person_or_tool' }],
      unmapped: { files: ['src/shop.ts'], total: 1 },
    };
    const block = roadmapBlock({ plan: plan({ goal: 'Goal.' }), items: [], leftovers })!;
    expect(block).toContain('Unmerged: orq/notes — "Jegyzetek mentése", done, by Leo');
    expect(block).toContain('Uncommitted: 3 files in the project folder — not an Orqestria agent');
    expect(block).toContain('Outside the Roadmap: 1 product files changed on the default branch belong to no part: src/shop.ts');
  });
});

describe('orqestria-roadmap blocks', () => {
  it('extracts ideas and strips the block', () => {
    const reply = `Here is my answer.\n\n\`\`\`${ROADMAP_FENCE}\n[{"title":"Excel import","parentId":"i1","reason":"You asked for it"},{"title":"Dark mode","description":"For evenings"}]\n\`\`\`\n`;
    const { content, ideas } = extractRoadmapIdeas(reply);
    expect(content.trim()).toBe('Here is my answer.');
    expect(ideas).toEqual([
      { title: 'Excel import', anchorItemId: 'i1', description: '', reason: 'You asked for it' },
      { title: 'Dark mode', anchorItemId: null, description: 'For evenings', reason: '' },
    ]);
  });

  it('keeps a broken block in the text', () => {
    const reply = `Text\n\`\`\`${ROADMAP_FENCE}\n[{"title": broken\n\`\`\`\n`;
    const { content, ideas } = extractRoadmapIdeas(reply);
    expect(ideas).toEqual([]);
    expect(content).toContain(ROADMAP_FENCE);
  });

  it('takes at most five ideas and drops empty titles', () => {
    const entries = [{ title: ' ' }, ...Array.from({ length: 7 }, (_, i) => ({ title: `Idea ${i}` }))];
    const { ideas } = extractRoadmapIdeas(`\`\`\`${ROADMAP_FENCE}\n${JSON.stringify(entries)}\n\`\`\``);
    expect(ideas.map((i) => i.title)).toEqual(['Idea 0', 'Idea 1', 'Idea 2', 'Idea 3', 'Idea 4']);
  });

  it('never goes over the budget, even with only main parts', () => {
    n = 0;
    const items = Array.from({ length: 400 }, (_, i) => item(`Fő rész ${i} ${'x'.repeat(50)}`, null));
    const text = roadmapBlock({ plan: plan({ goal: 'Cél' }), items, leftovers: null }, 2000)!;
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toMatch(/\(\+\d+ more main parts\)$/);
    expect(text.startsWith('Goal: Cél')).toBe(true);
  });
});
