import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedBackend, type ExecutionRequest, type ExecutionResult } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const fixtures: Array<{ rt: Runtime; dir: string; release: () => void }> = [];
afterEach(async () => {
  for (const { rt, dir, release } of fixtures.splice(0)) {
    release();
    await rt.taskReplies.idle(); rt.orchestrator.stop(); await rt.orchestrator.waitForIdle(); rt.close(); cleanup(dir);
  }
});
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}
async function fixture() {
  const dir = scratchDir();
  const held: Array<{ request: ExecutionRequest; resolve: (result: Partial<ExecutionResult>) => void }> = [];
  const backend = new ScriptedBackend({ script: request => new Promise(resolve => {
    held.push({ request, resolve });
    request.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true }), { once: true });
  }) });
  const rt = makeRuntime(dir, { supervisionIntervalMs: 0 }, { backend });
  fixtures.push({ rt, dir, release: () => held.forEach(call => call.resolve({ ok: false, cancelled: true })) });
  // A field far from the reported case (a mining dashboard): a bakery's legal notice.
  const project = await rt.projects.register({ name: 'Bakery', repoPath: await makeRepo(dir) }, 'test');
  const lead = rt.agents.create({ name: 'Mira', role: 'Legal writer', provider: 'claude-code' }, 'test');
  rt.projectLead.initialize(project.id, { agentId: lead.id, autonomy: 'approval', instructions: '' }, 'test');
  const item = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Write the allergen notice', description: 'A notice for the shop window.', acceptance: ['Lists the 14 allergens'] }, 'test');
  return { rt, held, project, lead, item };
}

describe("a person's message on a task gets an answer in its thread", () => {
  it('the agent responsible answers at once, read-only, and the answer shows under its name', async () => {
    const { rt, held, lead, item } = await fixture();
    rt.conversation.post(item.id, { kind: 'comment', body: 'Miért kell nekem kitöltenem az összetevőket?' }, 'user');
    await waitFor(() => held.length === 1);
    const request = held[0]!.request;
    expect(request.agent.id).toBe(lead.id);
    expect(request.mode).toBe('read_only');
    expect(request.prompt).toContain('Miért kell nekem kitöltenem az összetevőket?');
    expect(request.prompt).toContain('Write the allergen notice');
    held[0]!.resolve({ ok: true, answer: 'Nem kell: az összetevőket a csapat olvassa ki a receptekből.' });
    await waitFor(() => rt.conversation.timeline(item.id).some((e) => e.agentId === lead.id));
    const reply = rt.conversation.timeline(item.id).find((e) => e.agentId === lead.id)!;
    expect(reply).toMatchObject({ kind: 'comment', author: 'Mira', body: 'Nem kell: az összetevőket a csapat olvassa ki a receptekből.' });
  });

  it('a newer message replaces an answer still being written, and the answer covers both', async () => {
    const { rt, held, item } = await fixture();
    rt.conversation.post(item.id, { kind: 'comment', body: 'Hol tart?' }, 'user');
    await waitFor(() => held.length === 1);
    rt.conversation.post(item.id, { kind: 'comment', body: 'És mikor lesz kész?' }, 'user');
    await waitFor(() => held.length === 2);
    expect(held[0]!.request.signal.aborted).toBe(true);
    expect(held[1]!.request.prompt).toContain('Hol tart?');
    expect(held[1]!.request.prompt).toContain('És mikor lesz kész?');
  });

  it('a program-composed message gets no answer, and an answer is not fed back to the agents as the person\'s note', async () => {
    const { rt, held, lead, item } = await fixture();
    rt.conversation.post(item.id, { kind: 'comment', body: 'generated note', generated: true }, 'orchestrator');
    await rt.taskReplies.idle();
    expect(held).toHaveLength(0);
    rt.conversation.post(item.id, { kind: 'comment', body: 'Kérdés?' }, 'user');
    await waitFor(() => held.length === 1);
    held[0]!.resolve({ ok: true, answer: 'Válasz.' });
    await waitFor(() => rt.conversation.timeline(item.id).some((e) => e.agentId === lead.id));
    const notes = rt.db.prepare("SELECT body FROM comments WHERE work_item_id = ? AND kind = 'comment' AND generated = 0").all(item.id) as Array<{ body: string }>;
    expect(notes.map((n) => n.body)).toEqual(['Kérdés?']);
  });

  it('at start, a message left unanswered (written before answers existed, or while the runtime was down) gets its answer', async () => {
    const { rt, held, item, project } = await fixture();
    const replies = rt.conversation.replies;
    rt.conversation.replies = null;
    rt.conversation.post(item.id, { kind: 'comment', body: 'Mit kell tennem?' }, 'user');
    const closed = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Old closed task', description: '', acceptance: ['x'] }, 'test');
    rt.conversation.post(closed.id, { kind: 'comment', body: 'Régi kérdés' }, 'user');
    rt.workItems.transition(closed.id, 'cancelled', { actor: 'test' });
    const failed = rt.workItems.create({ projectId: project.id, type: 'task', title: 'Answer already failed', description: '', acceptance: ['x'] }, 'test');
    rt.conversation.post(failed.id, { kind: 'comment', body: 'Senki?' }, 'user');
    rt.events.append({ projectId: project.id, type: 'comment.reply_failed', payload: { workItemId: failed.id, agentId: null, cause: 'failed' }, actor: 'orchestrator' });
    rt.conversation.replies = replies;
    rt.taskReplies.recover();
    await waitFor(() => held.length === 1);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(held).toHaveLength(1);
    expect(held[0]!.request.prompt).toContain('Mit kell tennem?');
  });

  it('when no agent can answer, the thread says so instead of staying silent', async () => {
    const { rt, held, item } = await fixture();
    rt.conversation.post(item.id, { kind: 'comment', body: 'Van ott valaki?' }, 'user');
    await waitFor(() => held.length === 1);
    held[0]!.resolve({ ok: false, errorClass: 'unknown' });
    await waitFor(() => rt.conversation.timeline(item.id).some((e) => e.kind === 'milestone' && e.title !== '' && rt.events.matching(item.projectId, 'comment.reply_failed', 'workItemId', item.id).length > 0));
  });
});

describe('the answering agent says what the message asks for, and the runtime does it', () => {
  async function ask(body: string, answer: string) {
    const f = await fixture();
    const change = vi.spyOn(f.rt.orchestrator, 'requestChanges').mockReturnValue('The phase starts again.');
    const stop = vi.spyOn(f.rt.orchestrator, 'stopNow').mockReturnValue('The run is paused.');
    f.rt.conversation.post(f.item.id, { kind: 'comment', body }, 'user');
    await waitFor(() => f.held.length === 1);
    f.held[0]!.resolve({ ok: true, answer });
    await f.rt.taskReplies.idle();
    const reply = f.rt.conversation.timeline(f.item.id).find((e) => e.agentId === f.lead.id)!;
    const sent = f.rt.db.prepare('SELECT kind FROM comments WHERE work_item_id = ? AND generated = 0').get(f.item.id) as { kind: string };
    return { ...f, change, stop, reply, sent };
  }

  it('a requested change restarts the phase with the message, and the answer says it did', async () => {
    const { item, held, change, stop, reply, sent } = await ask('A diófélék külön sorba kerüljenek.', '```json\n{"intent":"change","reply":"Átírjuk."}\n```');
    expect(held[0]!.request.prompt).toContain('"intent"');
    expect(change).toHaveBeenCalledExactlyOnceWith(item.id, 'A diófélék külön sorba kerüljenek.', 'user');
    expect(stop).not.toHaveBeenCalled();
    expect(reply.body).toBe('Átírjuk.\n\nThe phase starts again.');
    expect(sent.kind).toBe('change_request');
  });

  it('a request to stop pauses the run', async () => {
    const { item, change, stop, sent } = await ask('Állj meg, a jogásszal még egyeztetek.', '{"intent":"stop","reply":"Megállunk."}');
    expect(stop).toHaveBeenCalledExactlyOnceWith(item.id, 'Állj meg, a jogásszal még egyeztetek.', 'user');
    expect(change).not.toHaveBeenCalled();
    expect(sent.kind).toBe('stop');
  });

  it('a question, or an answer without the shape, changes nothing', async () => {
    for (const [answer, shown] of [['{"intent":"answer","reply":"Holnap."}', 'Holnap.'], ['Holnap.', 'Holnap.']] as const) {
      const { change, stop, reply, sent } = await ask('Mikor lesz kész?', answer);
      expect(change).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(reply.body).toBe(shown);
      expect(sent.kind).toBe('comment');
    }
  });

  it('a message whose kind already had its effect is not applied a second time', async () => {
    const { rt, held, item } = await fixture();
    const change = vi.spyOn(rt.orchestrator, 'requestChanges').mockReturnValue('The phase starts again.');
    rt.conversation.post(item.id, { kind: 'change_request', body: 'Nagyobb betűk.' }, 'user');
    await waitFor(() => held.length === 1);
    held[0]!.resolve({ ok: true, answer: '{"intent":"change","reply":"Rendben."}' });
    await rt.taskReplies.idle();
    expect(change).toHaveBeenCalledTimes(1);
  });
});
