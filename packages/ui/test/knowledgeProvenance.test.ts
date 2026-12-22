import { describe, expect, it, vi } from 'vitest';
import { provenanceList } from '../app/knowledge';
import type { KnowledgeRevision } from '../src/client/api';

const revision = (extra: Partial<KnowledgeRevision> = {}): KnowledgeRevision => ({
  id: 'r1',
  version: 2,
  content: 'Notes',
  contentHash: 'abcdef1234567890',
  provenance: { phase: 'documentation', commitSha: '0123456789abcdef0123', workItemId: 'wi-1', leadAgentId: 'a1' },
  createdAt: '2026-10-19T10:00:00Z',
  links: {
    workItem: { id: 'wi-1', title: 'Cache the build status' },
    chat: { conversationId: 'c1', title: 'Status planning' },
    leadAgent: { id: 'a1', name: 'Leo', avatarUrl: null, provider: 'claude-code' },
  },
  ...extra,
});

const deps = () => ({ openWorkItem: vi.fn(), openConversation: vi.fn(), openAgent: vi.fn() });
const entry = (el: HTMLElement, label: string) => [...el.querySelectorAll('li')].find((li) => li.querySelector('b')?.textContent === label);

describe('Knowledge Base provenance', () => {
  it('shows the decision references saved with a run observation without a canonical key', () => {
    const contextRefs = [{ documentId: 'decision-42', version: 3 }];
    const el = provenanceList(revision({ provenance: { source: 'run_observation', contextRefs } }), deps());
    expect(entry(el, 'Built on')?.textContent).toContain('decision-42 v3');
    expect(entry(el, 'Content hash')?.textContent).toContain('abcdef123456');
  });

  it('keeps keyed and compact references in order and skips unusable entries', () => {
    const contextRefs = [
      { canonicalKey: 'architecture:storage', documentId: 'db-1', version: 2 },
      null, { canonicalKey: 17, version: 3 }, { documentId: 'missing-version' },
      { documentId: 'audit-7', version: 4 },
    ];
    const el = provenanceList(revision({ provenance: { contextRefs } }), deps());
    expect(entry(el, 'Built on')?.textContent).toContain('architecture v2, audit-7 v4');
    const invalid = revision({ provenance: { contextRefs: [{}, { documentId: 'audit-7', version: 0 }] } });
    expect(entry(provenanceList(invalid, deps()), 'Built on')).toBeUndefined();
  });

  it('links the commit to the Git page, and opens the task, its chat and the lead agent\'s profile', () => {
    const d = deps();
    const el = provenanceList(revision(), d);
    const commit = entry(el, 'Commit')!.querySelector('a')!;
    expect([commit.getAttribute('href'), commit.textContent, commit.title]).toEqual(['#/git/commit/0123456789abcdef0123', '0123456789', 'Open this commit on the Git page']);

    const lead = entry(el, 'Lead agent')!.querySelector('button')!;
    expect([lead.textContent?.includes('Leo'), lead.querySelector('.avatar') !== null, lead.title]).toEqual([true, true, 'Open the profile of Leo']);
    lead.click();
    expect(d.openAgent).toHaveBeenCalledWith('a1');

    const task = entry(el, 'Task')!.querySelector('button')!;
    expect([task.textContent, task.title]).toEqual(['Cache the build status', 'Open the task']);
    task.click();
    expect(d.openWorkItem).toHaveBeenCalledWith('wi-1');

    const chat = entry(el, 'Chat')!.querySelector('button')!;
    expect([chat.textContent, chat.title]).toEqual(['Status planning', 'Open the conversation in the Agent Hub']);
    chat.click();
    expect(d.openConversation).toHaveBeenCalledWith('c1');
    // In the order a reader asks: what it was for, where it was planned, who wrote it, then the details.
    expect([...el.querySelectorAll('li > b')].map((b) => b.textContent).slice(0, 4)).toEqual(['Task', 'Chat', 'Lead agent', 'Phase']);
  });

  it('names nothing the provenance does not point at in the project, and still links the commit', () => {
    const el = provenanceList(revision({ links: { workItem: null, chat: null, leadAgent: null } }), deps());
    for (const label of ['Task', 'Chat', 'Lead agent']) expect(entry(el, label), label).toBeUndefined();
    expect(entry(el, 'Commit')!.querySelector('a')!.getAttribute('href')).toBe('#/git/commit/0123456789abcdef0123');
    // A revision from a server older than the links.
    const { links: _links, ...older } = revision();
    expect(entry(provenanceList(older, deps()), 'Task')).toBeUndefined();
  });
});
