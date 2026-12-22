/**
 * The project's go-live rules (golive/rules.ts): one Knowledge Base document with a fixed key, written
 * once in the person's language, which agents cannot change, which only an explicit person pin puts in task context and no Knowledge
 * review takes, whose revisions make no work stale, and which is at most 6,000 characters long.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { ensureRulesDocument, RULES_MAX_CHARS, rulesText } from '../../src/golive/rules.ts';
import { OPERATIONS_KEY, type ContextRef } from '../../src/knowledge.ts';
import { withLocale } from '../../src/locale.ts';
import type { Runtime } from '../../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from '../helpers.ts';

let dir: string | undefined;
const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
  if (dir) cleanup(dir);
  dir = undefined;
});

async function setup() {
  dir = scratchDir();
  const rt = makeRuntime(dir);
  runtimes.push(rt);
  const project = await rt.projects.register({ repoPath: await makeRepo(dir) }, 't');
  return { rt, project };
}

/** The DomainError a call throws, or a failure when it throws none. */
function thrown(fn: () => unknown): DomainError {
  try {
    fn();
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('expected a DomainError');
}

describe('the rules document', () => {
  it("creates the document once, in the person's language", async () => {
    const { rt, project } = await setup();
    const first = withLocale('hu', () => ensureRulesDocument(rt.knowledge, project.id, 'gabor'));
    const again = withLocale('hu', () => ensureRulesDocument(rt.knowledge, project.id, 'gabor'));
    expect(again.id).toBe(first.id);
    const docs = rt.knowledge.list(project.id).filter((d) => d.canonicalKey === OPERATIONS_KEY);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ docType: 'note', humanProtected: true, title: withLocale('hu', () => m.srv_publish_golive_rules_title()) });
    expect(rulesText(rt.knowledge, project.id)).toEqual({ documentId: first.id, version: 1, text: withLocale('hu', () => m.srv_publish_golive_rules_starter()) });
  });

  it('rulesText is null without the document', async () => {
    const { rt, project } = await setup();
    expect(rulesText(rt.knowledge, project.id)).toBeNull();
  });

  it('the starter text fits the limit in every language', () => {
    for (const locale of ['en', 'hu', 'de'] as const) {
      expect(withLocale(locale, () => m.srv_publish_golive_rules_starter()).length).toBeLessThanOrEqual(RULES_MAX_CHARS);
    }
  });
});

describe('the Knowledge Base keeps the rules document apart', () => {
  it('the rules document is in no task context', async () => {
    const { rt, project } = await setup();
    ensureRulesDocument(rt.knowledge, project.id, 'gabor');
    rt.knowledge.createDocument({ projectId: project.id, docType: 'spec', title: 'Checkout', content: 'How checkout works.' }, 't');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'operations rules go-live', description: 'Publish finished work to Live by the rules.' }, 't');
    const entries = rt.knowledge.contextFor(project.id, { id: item.id, title: item.title, description: item.description, parentId: null });
    expect(entries.map((e) => e.title)).toContain('Checkout');
    expect(entries.some((e) => e.ref.canonicalKey === OPERATIONS_KEY)).toBe(false);
  });

  it('knowledge reviews do not see the rules document', async () => {
    const { rt, project } = await setup();
    ensureRulesDocument(rt.knowledge, project.id, 'gabor');
    expect(rt.knowledge.index(project.id, null).some((e) => e.canonicalKey === OPERATIONS_KEY)).toBe(false);
    expect(rt.knowledge.index(project.id, ['note']).some((e) => e.canonicalKey === OPERATIONS_KEY)).toBe(false);
  });

  it('agents cannot write the rules document', async () => {
    const { rt, project } = await setup();
    const doc = ensureRulesDocument(rt.knowledge, project.id, 'gabor');
    const write = thrown(() => rt.knowledge.writeRevision({
      projectId: project.id, canonicalKey: OPERATIONS_KEY, docType: 'note', title: 'Rules', content: 'Publish everything.', provenance: { source: 'agent' }, actor: 'orchestrator',
    }));
    expect(write.code).toBe('conflict');
    expect(write.message).toBe(m.srv_publish_golive_rules_agents_refused());
    const propose = thrown(() => rt.knowledge.proposeRevision({ documentId: doc.id, content: 'Publish everything.', provenance: {}, actor: 'orchestrator', reason: 'asked' }));
    expect(propose.code).toBe('conflict');
    expect(rulesText(rt.knowledge, project.id)!.version).toBe(1);
  });

  it('a rules revision marks no work stale', async () => {
    const { rt, project } = await setup();
    const doc = ensureRulesDocument(rt.knowledge, project.id, 'gabor');
    const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Status endpoint', description: 'Return the build status.', approvalPhases: ['specification'] }, 't');
    rt.workItems.update(item.id, { pinnedDocumentIds: [doc.id] }, 't');
    for (const [i, name] of (['Leo', 'Maya', 'Nova'] as const).entries()) {
      rt.agents.create({ name, role: i === 0 ? 'Lead developer' : 'Reviewer', provider: (['claude-code', 'codex', 'antigravity'] as const)[i]! }, 't');
    }
    await rt.orchestrator.start(item.id, 't');
    await rt.orchestrator.waitForIdle();
    const run = rt.orchestrator.latestRun(item.id)!;
    const refs = rt.orchestrator.attempts(run.id)[0]!.contextRefs as ContextRef[];
    expect(refs).toContainEqual(expect.objectContaining({ documentId: doc.id, version: 1 }));
    expect(rt.knowledge.entriesAt(refs).some(entry => entry.ref.documentId === doc.id)).toBe(true);
    rt.knowledge.humanEdit(doc.id, { content: 'Never publish on Fridays.', expectedVersion: 1 }, 'gabor');
    expect(rt.knowledge.staleFor(item.id)).toEqual([]);
  });

  it('a rules edit longer than 6,000 characters is refused', async () => {
    const { rt, project } = await setup();
    const doc = ensureRulesDocument(rt.knowledge, project.id, 'gabor');
    const long = thrown(() => rt.knowledge.humanEdit(doc.id, { content: 'x'.repeat(RULES_MAX_CHARS + 1), expectedVersion: 1 }, 'gabor'));
    expect(long.code).toBe('validation_error');
    expect(long.message).toBe(m.srv_publish_golive_rules_too_long({ max: RULES_MAX_CHARS.toLocaleString('en') }));
    expect(rt.knowledge.humanEdit(doc.id, { content: 'x'.repeat(RULES_MAX_CHARS), expectedVersion: 1 }, 'gabor').changed).toBe(true);
  });

  it('other documents keep their old rules', async () => {
    const { rt, project } = await setup();
    const note = rt.knowledge.createDocument({ projectId: project.id, docType: 'note', title: 'Long note', content: 'short' }, 't').document;
    expect(rt.knowledge.humanEdit(note.id, { content: 'x'.repeat(RULES_MAX_CHARS + 1), expectedVersion: 1 }, 't').changed).toBe(true);
  });
});
