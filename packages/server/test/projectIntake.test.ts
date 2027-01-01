import { verbatim } from '@orqestria/i18n';
import { DomainError } from '../src/errors.ts';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import type { Db } from '../src/db.ts';
import { ProjectIntake, type IntakeCreate } from '../src/projectIntake.ts';
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function setup() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const complete = vi.fn(async () => ({ reply: 'Start with a catalogue?', options: ['Yes'], proposal: { name: 'Bakery', description: 'A bakery catalogue', templateId: null } }));
  const create = vi.fn(async (_input: IntakeCreate, _actor: string) => ({ projectId: 'real-project' }));
  const deps = { db: db as unknown as Db, complete, create, templates: () => ['website'] };
  return { db, complete, create, deps, service: new ProjectIntake(deps) };
}
it('persists a project-independent discussion and rejects another owner', async () => {
  const t = setup(), s = t.service.start('owner');
  const result = await t.service.send(s.id, 'owner', { id: 'turn1', message: 'A bakery site', locale: 'en' });
  expect(result.messages.map(m => m.role)).toEqual(['user', 'assistant']);
  expect(new ProjectIntake(t.deps).get(s.id, 'owner').proposal?.name).toBe('Bakery');
  expect(t.create).not.toHaveBeenCalled();
  expect(() => t.service.get(s.id, 'other')).toThrow();
});
it('rejects unknown template output and preserves the user turn for a retry', async () => {
  const t = setup(), s = t.service.start('owner');
  t.complete.mockResolvedValueOnce({ reply: 'Done', options: [], proposal: { name: 'Bad', description: 'Bad', templateId: 'invented' } } as never);
  await expect(t.service.send(s.id, 'owner', { id: 'turn1', message: 'A site', locale: 'en' })).rejects.toThrow();
  expect(t.service.get(s.id, 'owner').messages).toHaveLength(1);
  await t.service.send(s.id, 'owner', { id: 'turn1', message: 'A site', locale: 'en' });
  expect(t.service.get(s.id, 'owner').messages).toHaveLength(2);
});
it('accepts a blank-project proposal without an optional template and keeps the agreed business choices', async () => {
  const t = setup(), s = t.service.start('owner');
  t.complete.mockResolvedValueOnce({ reply: 'Ready to create', options: [],
    proposal: { name: 'Bakery orders', description: 'Collection on Friday; pay on collection.' },
    plan: { executionIntent: 'build', mission: 'Collection on Friday; pay on collection.', foundation: { strategy: 'blank', reason: 'No existing project is needed.' } },
  } as never);
  const result = await t.service.send(s.id, 'owner', { id: 'one', message: 'Build bakery orders. Collection Friday; pay on collection.', locale: 'en' });
  expect(result.proposal?.templateId).toBeNull();
  expect(result.plan?.mission).toBe('Collection on Friday; pay on collection.');
  expect(result.plan?.executionIntent).toBe('build');
  expect(new ProjectIntake(t.deps).get(s.id, 'owner').proposal).toEqual(result.proposal);
  expect(t.complete).toHaveBeenCalledTimes(1);
  expect(t.create).not.toHaveBeenCalled();
});
it('replays completed turns and finalizes only once', async () => {
  const t = setup(), s = t.service.start('owner'), turn = { id: 'turn1', message: 'A site', locale: 'en' as const };
  await t.service.send(s.id, 'owner', turn); await t.service.send(s.id, 'owner', turn);
  expect(t.complete).toHaveBeenCalledTimes(1);
  const input = { mode: 'new' as const, name: 'My edited name', location: '~/Projects', description: 'My edited brief' };
  expect(await t.service.finalize(s.id, 'owner', input)).toEqual({ projectId: 'real-project' });
  expect(await t.service.finalize(s.id, 'owner', input)).toEqual({ projectId: 'real-project' });
  expect(t.create).toHaveBeenCalledTimes(1); expect(t.create.mock.calls[0]?.[0]).toMatchObject(input);
  await expect(t.service.send(s.id, 'owner', { ...turn, id: 'later' })).rejects.toThrow();
});
it('does not repeat a creation with an uncertain external result', async () => {
  const t = setup(), s = t.service.start('owner');
  await t.service.send(s.id, 'owner', { id: 'turn1', message: 'A site', locale: 'en' });
  t.create.mockRejectedValue(new Error('Lost result'));
  const input = { mode: 'new' as const, name: 'Bakery', location: '~/Projects' };
  await expect(t.service.finalize(s.id, 'owner', input)).rejects.toThrow();
  await expect(new ProjectIntake(t.deps).finalize(s.id, 'owner', input)).rejects.toThrow();
  expect(t.create).toHaveBeenCalledTimes(1);
});
it('persists the coaching plan, validates actual agents and passes reviewed startup choices once', async () => {
  const t = setup();
  const initialize = vi.fn(async () => 'startup');
  const service = new ProjectIntake({ ...t.deps, agentIds: () => ['lead'], initialize });
  const s = service.start('owner');
  t.complete.mockResolvedValueOnce({ reply: 'Review', options: [], proposal: { name: 'App', description: 'Brief', templateId: null }, plan: { mission: 'Help customers', leader: { agentId: 'lead', reason: 'Domain fit', instructions: 'Verify the primary journey.' } } } as never);
  await service.send(s.id, 'owner', { id: 'one', message: 'Build it', locale: 'en' });
  expect(service.get(s.id, 'owner').plan?.mission).toBe('Help customers');
  const input = { mode: 'new' as const, name: 'App', location: '~/Projects', launch: { createTask: true, startTask: false } };
  expect(await service.finalize(s.id, 'owner', input)).toEqual({ projectId: 'real-project', conversationId: 'startup' });
  expect(await service.finalize(s.id, 'owner', input)).toEqual({ projectId: 'real-project', conversationId: 'startup' });
  expect(initialize).toHaveBeenCalledTimes(1);
  expect(service.get(s.id, 'owner').conversationId).toBe('startup');
});
it('rejects a fabricated team member before saving an AI proposal', async () => {
  const t = setup(), service = new ProjectIntake({ ...t.deps, agentIds: () => ['lead'] }), s = service.start('owner');
  t.complete.mockResolvedValueOnce({ reply: 'Ready', options: [], proposal: null, plan: { team: [{ agentId: 'invented', responsibility: 'Everything' }] } } as never);
  await expect(service.send(s.id, 'owner', { id: 'one', message: 'A project', locale: 'en' })).rejects.toThrow();
  expect(service.get(s.id, 'owner').messages).toHaveLength(1);
});

it('persists excluded team members, protects ownership and prevents AI from adding them back', async () => {
  const t = setup(), deps = { ...t.deps, agentIds: () => ['lead','dev'] }, service = new ProjectIntake(deps), s = service.start('owner');
  t.complete.mockResolvedValue({ reply: 'Team proposal', options: [], proposal: { name: 'App', description: 'Brief', templateId: null }, plan: { leader: { agentId: 'lead', reason: 'Fits', instructions: 'Coordinate' }, team: [{ agentId: 'lead', responsibility: 'Lead' }, { agentId: 'dev', responsibility: 'Build' }] } } as never);
  await service.send(s.id,'owner',{id:'one',message:'App',locale:'en'});
  expect(() => service.removeTeamMember(s.id,'other','lead')).toThrow();
  service.removeTeamMember(s.id,'owner','lead');
  expect(new ProjectIntake(deps).get(s.id,'owner').excludedAgentIds).toEqual(['lead']);
  const next = await service.send(s.id,'owner',{id:'two',message:'Continue',locale:'en'});
  expect(next.plan?.leader).toBeNull(); expect(next.plan?.team.map(a=>a.agentId)).toEqual(['dev']);
  await service.finalize(s.id,'owner',{mode:'new',name:'App',location:'~/Projects',agentIds:['lead','dev'],projectLead:{agentId:'lead',autonomy:'approval',instructions:'Coordinate'}});
  expect(t.create.mock.calls[0]?.[0]).toMatchObject({agentIds:['dev'],projectLead:{agentId:null}});
});
it('keeps the agents a reply introduces, in its order, and only those that exist', async () => {
  const t = setup(), service = new ProjectIntake({ ...t.deps, agentIds: () => ['analyst', 'tester'] }), s = service.start('owner');
  t.complete.mockResolvedValueOnce({ reply: 'Who should review the figures?', options: ['The analyst'], agents: ['tester', 'invented', 'analyst', 'tester'], proposal: null } as never);
  const result = await service.send(s.id, 'owner', { id: 'one', message: 'Quarterly forecast', locale: 'en' });
  expect(result.messages.at(-1)?.agents).toEqual(['tester', 'analyst']);
  t.complete.mockResolvedValueOnce({ reply: 'Noted.', options: [], proposal: null } as never);
  expect((await service.send(s.id, 'owner', { id: 'two', message: 'Fine', locale: 'en' })).messages.at(-1)?.agents).toBeUndefined();
});

it.each(['rolled_back', 'not_started'])('allows the same agreed plan to retry only after creation reports %s', async creationOutcome => {
  const t = setup(), s = t.service.start('owner');
  await t.service.send(s.id, 'owner', { id: 'one', message: 'Build a clinic appointment prototype with fictional data', locale: 'en' });
  t.create.mockRejectedValueOnce(new DomainError('git_error', verbatim('Object write failed'), { creationOutcome }));
  const input = { mode: 'new' as const, name: 'Clinic prototype', location: '~/Projects' };
  await expect(t.service.finalize(s.id, 'owner', input)).rejects.toThrow('Object write failed');
  expect(t.service.get(s.id, 'owner').state).toBe('discussing');
  expect(await new ProjectIntake(t.deps).finalize(s.id, 'owner', input)).toEqual({ projectId: 'real-project' });
  expect(t.create).toHaveBeenCalledTimes(2);
  expect(t.complete).toHaveBeenCalledTimes(1);
});
it('takes a large brief and a large plan: a big project is not squeezed to fit', async () => {
  const t = setup(), s = t.service.start('owner');
  const { intakeTurn } = await import('../src/projectIntake.ts');
  // A requirements document pasted whole (about 40,000 words of a warehouse system's spec).
  const brief = 'The warehouse system receives pallets, assigns bins and reconciles counts nightly. '.repeat(1800);
  expect(intakeTurn.safeParse({ id: 'big', message: brief, locale: 'en' }).success).toBe(true);
  const item = 'Receiving checks each pallet against its advance shipping notice before a bin is assigned. '.repeat(30);
  t.complete.mockResolvedValueOnce({ reply: 'I read the whole specification.', options: [], proposal: null,
    plan: { mission: item, firstVersion: Array.from({ length: 20 }, () => item) } } as never);
  const first = await t.service.send(s.id, 'owner', { id: 'big', message: brief, locale: 'en' });
  expect(first.plan?.firstVersion).toHaveLength(20);
  // A turn that leaves the plan as it is returns none, and the plan stays.
  t.complete.mockResolvedValueOnce({ reply: 'Night shifts are covered.', options: [], proposal: null, plan: null } as never);
  const second = await t.service.send(s.id, 'owner', { id: 'next', message: brief.slice(0, 50000), locale: 'en' });
  expect(second.plan?.firstVersion).toHaveLength(20);
  expect(second.messages).toHaveLength(4);
});
it('keeps every item of a list the model wrote too long: the overflow joins the last item', async () => {
  const t = setup(), s = t.service.start('owner');
  const acceptance = Array.from({ length: 10 }, (_, i) => `Check ${i + 1}`), constraints = Array.from({ length: 26 }, (_, i) => `Rule ${i + 1}`);
  t.complete.mockResolvedValueOnce({ reply: 'Shall every specimen carry a label?', options: [], proposal: null,
    plan: { mission: 'Track laboratory specimens', constraints, initialTasks: [{ title: 'Register a specimen', description: 'One form', acceptance }] } } as never);
  const result = await t.service.send(s.id, 'owner', { id: 'one', message: 'Exactly', locale: 'en' });
  expect(result.messages.at(-1)?.replyTo).toBe('one');
  expect(result.plan?.initialTasks[0]?.acceptance).toEqual([...acceptance.slice(0, 7), 'Check 8; Check 9; Check 10']);
  expect(result.plan?.constraints).toHaveLength(24);
  expect(result.plan?.constraints.at(-1)).toBe('Rule 24; Rule 25; Rule 26');
});
it('delivers the reply when its plan cannot be used, keeps the last plan and tells the next turn why', async () => {
  const t = setup(), s = t.service.start('owner');
  t.complete.mockResolvedValueOnce({ reply: 'Noted.', options: [], proposal: null, plan: { mission: 'Publish sheet music' } } as never);
  await t.service.send(s.id, 'owner', { id: 'one', message: 'Sheet music', locale: 'en' });
  t.complete.mockResolvedValueOnce({ reply: 'Who sings?', options: [], proposal: null, plan: { mission: 'x'.repeat(5000) } } as never);
  const result = await t.service.send(s.id, 'owner', { id: 'two', message: 'For choirs', locale: 'en' });
  expect(result.messages.at(-1)).toMatchObject({ text: 'Who sings?', replyTo: 'two' });
  expect(result.plan?.mission).toBe('Publish sheet music');
  expect(result.planIssue).toContain('mission');
  t.complete.mockResolvedValueOnce({ reply: 'Good.', options: [], proposal: null, plan: { mission: 'Publish choir scores' } } as never);
  const next = await t.service.send(s.id, 'owner', { id: 'three', message: 'Amateurs', locale: 'en' });
  expect(next.plan?.mission).toBe('Publish choir scores');
  expect(next.planIssue).toBeUndefined();
});
