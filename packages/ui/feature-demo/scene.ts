/** Public walkthrough: production GitPage, backed only by in-memory sample data. */
import { m } from '@orqestria/i18n';
import { orionPortrait } from './portraits';
import { GitPage } from '../app/gitPage';
import type { GitGraphPage, GitLogCommit, GitDevelopmentCard, GitDevelopmentSummary, OrqestriaClient } from '../src/client/api';

const PROJECT = 'website-feature-demo';
const ITEM = 'demo-booking';
const sha = (n: number) => String(n).repeat(40);
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };

export async function createFeatureDemo(host: HTMLElement) {
  const agent = { id: 'orion', name: 'Orion', avatarUrl: orionPortrait, provider: 'codex' }; // i18n-ignore: sample author, Git metadata or authored source code
  const tokens = { inputTokens: 3200, outputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
    runs: 2, reported: 2, inputReported: 2, outputReported: 2, cacheReadReported: 0, cacheWriteReported: 0, costReported: 0 };
  const card: GitDevelopmentCard & GitDevelopmentSummary = {
    workItemId: ITEM, known: true, title: m.demo_feature_booking(), parentTitle: null, type: 'task', state: 'done',
    agents: [agent], tokens, chatConversationId: null, branch: 'codex/booking', tip: sha(3), integrated: true,
    description: m.demo_feature_description(), chat: null,
    byAgent: [{ agent, role: 'lead', provider: 'codex', model: null, tokens }],
    chatTokens: null, chatShared: false, knowledge: { wrote: [], builtOn: [] },
  };
  const commit = (n: number, parents: number[], subject: string, workItemId: string | null): GitLogCommit => ({
    sha: sha(n), parents: parents.map(sha), refs: n === 4 ? ['HEAD -> main'] : [], author: workItemId ? 'Orion' : 'Demo', // i18n-ignore: sample author, Git metadata or authored source code
    authorEmail: 'demo@example.invalid', date: `2026-11-01T09:0${n}:00+01:00`, subject, workItemId,
    actor: workItemId ? 'Orion' : null, coAuthors: [], // i18n-ignore: sample author, Git metadata or authored source code
  });
  const graph: GitGraphPage = { defaultBranch: 'main', defaultTip: sha(4), tips: [sha(4)], hasMore: false,
    commits: [commit(4, [1, 3], m.demo_feature_booking(), ITEM), commit(3, [2], m.demo_feature_validation(), ITEM),
      commit(2, [1], m.demo_feature_form(), ITEM), commit(1, [], m.demo_feature_created(), null)],
    developments: { [ITEM]: card }, attribution: {}, branches: {},
  };
  for (const c of graph.commits) graph.attribution[c.sha] = { sha: c.sha, kind: c.sha === sha(4) ? 'merge' : c.workItemId ? 'checkpoint' : 'manual',
    executions: c.workItemId ? [{ agent, role: 'lead', provider: 'codex', model: null, usage: null }] : [], tokens: c.workItemId ? tokens : null };
  const client = {
    gitGraph: async () => graph, gitChanges: async () => [], gitDevelopment: async () => card,
    gitCommit: async (_project: string, id: string) => ({ commit: graph.commits.find(c => c.sha === id)!,
      files: [{ status: 'M', path: 'src/booking.ts' }], attribution: graph.attribution[id]!, development: card, knowledge: { wrote: [], builtOn: [] } }),
    gitCommitDiff: async () => ({ patch: '@@ -1,3 +1,4 @@\n function isAvailable(slot) {\n-  return true;\n+  return slot.isOpen\n+    && !slot.isBooked;\n }', truncated: false }), // i18n-ignore: sample author, Git metadata or authored source code
    previews: async () => [],
  } satisfies Partial<OrqestriaClient>;
  let page: GitPage;
  const show = async (phase: number) => {
    page?.hide();
    // Only the dedicated sample project's expansion state is reset.
    localStorage.removeItem(`orqestria.git.expanded.${PROJECT}`);
    page = new GitPage({ client: client as unknown as OrqestriaClient, openWorkItem() {}, openConversation() {}, openDocument() {}, openAgent() {} });
    host.replaceChildren(page.el);
    await page.show(PROJECT);
    if (phase >= 1) page.el.querySelector<HTMLButtonElement>('.git-toggle')?.click();
    if (phase >= 2) {
      await page.show(PROJECT, { sha: sha(3) });
      await settle();
    }
    if (phase >= 3) { page.el.querySelector<HTMLButtonElement>('.git-file')?.click(); await settle(); }
    for (const image of host.querySelectorAll<HTMLImageElement>('img[src^="/brand/"]')) {
      image.src = `./brand/${image.getAttribute('src')!.split('/').pop()}`;
    }
    page.hide(); // A scripted frame needs no runtime polling.
  };
  await show(0);
  return { show, destroy: () => { page.hide(); host.replaceChildren(); } };
}
