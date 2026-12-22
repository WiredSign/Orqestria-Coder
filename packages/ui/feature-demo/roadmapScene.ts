import { m } from '@orqestria/i18n';
import { renderRoadmapPage } from '../app/roadmap';
import { closeItemMenu } from '../app/roadmap/menu';
import type { OrqestriaClient, RoadmapItem, RoadmapSnapshot } from '../src/client/api';

const PROJECT = 'website-roadmap-demo';
/** Original Roadmap renderer with a fixed plan and sample verification results. */
export async function createRoadmapDemo(host: HTMLElement) {
  const item = (id: string, parentId: string | null, title: string, position: number): RoadmapItem => ({
    id, projectId: PROJECT, parentId, position, title, description: m.demo_feature_description(),
    kind: parentId ? 'capability' : 'group', route: null, committed: true, origin: 'compose', sources: [],
    createdBy: 'Orion', version: 1, createdAt: '', updatedAt: '', archivedAt: null, // i18n-ignore: agent name
  });
  const items = [item('booking', null, m.demo_feature_booking(), 0), item('form', 'booking', m.demo_feature_form(), 0),
    item('slots', 'booking', m.demo_feature_validation(), 1), item('reminder', null, m.demo_feature_reminder(), 1)];
  const show = async (phase: number) => {
    closeItemMenu();
    const complete = phase === 3;
    const snapshot: RoadmapSnapshot = {
      plan: { projectId: PROJECT, goal: m.demo_roadmap_goal(), audience: m.demo_roadmap_audience(),
        releaseGoal: m.demo_roadmap_release(), release: 1, version: 1, updatedAt: null },
      items, notes: [], proposals: [], archived: [], goalSuggestion: null, links: [], thumbnails: {}, ai: [], live: {},
      criteria: [{ id: 'available', projectId: PROJECT, itemId: 'slots', position: 0, text: m.demo_roadmap_criterion(),
        weight: 1, weightReason: '', version: 1, createdAt: '', updatedAt: '' }],
      progress: { total: { percent: complete ? 100 : 0, verified: complete ? 1 : 0, count: 1, unassessed: ['form', 'reminder'] },
        items: { slots: { percent: complete ? 100 : 0, verified: complete ? 1 : 0, count: 1, chip: complete ? 'verified' : 'planned' } },
        criteria: { available: { state: complete ? 'verified' : 'open', by: complete ? 'Orion' : null, at: null, evidence: null } }, // i18n-ignore: agent name
        lost: [] }, checking: { running: [], last: complete ? { at: '2026-11-01T10:00:00Z', reason: 'now', passed: 1, failed: 0, notRun: [] } : null },
    };
    const client = { roadmap: async () => snapshot, roadmapLeftovers: async () => ({ branches: [], uncommitted: [], checkedAt: '' }),
      roadmapKey: () => 'website-demo', request: async () => ({ projectId: PROJECT, references: [], selectionFingerprint: 'empty', design: null, proposals: [], revisions: [], jobs: [] }) };
    localStorage.setItem(`orqestria.roadmap.open.${PROJECT}`, JSON.stringify(phase > 0 ? ['booking'] : []));
    const root = document.createElement('div');
    host.replaceChildren(root);
    await renderRoadmapPage(root, { client: client as unknown as OrqestriaClient, projectId: PROJECT,
      openWorkItem() {}, openConversation() {}, openGit() {} });
    if (phase === 2) {
      root.querySelector<HTMLButtonElement>('[data-id="slots"] .rm-dots')?.click();
      [...document.querySelectorAll<HTMLButtonElement>('.rm-menu button')].find(button => button.textContent === m.roadmap_menu_details())?.click(); // i18n-ignore: DOM selector and localized button label
      root.querySelector('.rm-details-slot')?.scrollIntoView({ block: 'center' });
    } else window.scrollTo?.(0, 0);
  };
  await show(0);
  return { show, destroy: () => { closeItemMenu(); host.replaceChildren(); } };
}
