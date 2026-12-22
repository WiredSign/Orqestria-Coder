import { afterEach, describe, expect, it } from 'vitest';
import { ScriptedBackend } from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { proposeSettings } from '../src/workflow/settingsProposal.ts';
import { cleanup, makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const opened: Array<{ rt: Runtime; dir: string }> = [];
afterEach(() => {
  for (const { rt, dir } of opened.splice(0)) {
    rt.close();
    cleanup(dir);
  }
});

const DEFAULTS = { ownRules: '', maxRoundsPerQuestion: 2, consultsByWeight: { light: 1, normal: 3, heavy: 5 }, reserveShare: 0.2 };

/**
 * A reply during which the agent called update_dynamic_workflow and update_board_settings without the lead's mandate:
 * the tools recorded the change on the running reply (dynamicConfigMcp.ts), as the script does here.
 */
async function replyWithProposal() {
  const dir = scratchDir();
  const runtime = makeRuntime(dir, {}, {
    backend: new ScriptedBackend({ script: () => {
      const running = runtime.db.prepare("SELECT id FROM chat_messages WHERE role = 'assistant' AND status = 'running'").get() as { id: string };
      proposeSettings(runtime.db, running.id, { dynamic: { reset: false, expectedRevision: 0, reason: 'Three rounds for hard questions', before: DEFAULTS, after: { ...DEFAULTS, maxRoundsPerQuestion: 3 } } });
      proposeSettings(runtime.db, running.id, { board: { changes: { reviewColumn: true }, before: { reviewColumn: false } } });
      return { answer: 'I put the change on a card for you.' };
    } }),
  });
  opened.push({ rt: runtime, dir });
  const project = await runtime.projects.register({ repoPath: await makeRepo(dir), name: 'Settings' }, 'test');
  const sent = await runtime.chat.send(project.id, { message: 'Could we give hard questions more rounds?' }, 'test');
  await runtime.chat.idle();
  return { rt: runtime, project, messageId: sent.messages[1]!.id };
}

const changes = (runtime: Runtime, type: string) => runtime.db.prepare('SELECT actor FROM events WHERE type = ? ORDER BY id').all(type) as Array<{ actor: string }>;

describe('a settings change proposed in a reply', () => {
  it('stays on the finished reply as a card, and nothing is written', async () => {
    const { rt, project, messageId } = await replyWithProposal();
    const message = rt.chat.message(messageId);
    expect(message.content).toBe('I put the change on a card for you.');
    expect(message.settingsProposal).toMatchObject({ kind: 'settings', applied: false, dismissed: false, dynamic: { after: { maxRoundsPerQuestion: 3 } }, board: { changes: { reviewColumn: true } } });
    expect(rt.dynamicWorkflow.get(project.id).revision).toBe(0);
    expect(rt.boardSettings.get(project.id).options.reviewColumn).toBe(false);
  });

  it('is applied by the person, as the person', async () => {
    const { rt, project, messageId } = await replyWithProposal();
    const applied = rt.chat.applySettingsProposal(messageId, 'person');
    expect(applied.settingsProposal).toMatchObject({ applied: true, dismissed: false });
    expect(rt.dynamicWorkflow.get(project.id)).toMatchObject({ revision: 1, settings: { maxRoundsPerQuestion: 3, reserveShare: 0.2 } });
    expect(rt.boardSettings.get(project.id).options.reviewColumn).toBe(true);
    expect(changes(rt, 'project.dynamic_workflow_changed')).toEqual([{ actor: 'person' }]);
    expect(changes(rt, 'project.board_settings_changed')).toEqual([{ actor: 'person' }]);
    // Applying twice changes nothing more.
    rt.chat.applySettingsProposal(messageId, 'person');
    expect(rt.dynamicWorkflow.get(project.id).revision).toBe(1);
  });

  it('re-checks the revision and the switches it was proposed against, and writes nothing when they changed', async () => {
    const { rt, project, messageId } = await replyWithProposal();
    rt.dynamicWorkflow.update(project.id, { expectedRevision: 0, patch: { reserveShare: 0.4 }, reason: 'Edited in the workflow editor' }, 'person');
    expect(() => rt.chat.applySettingsProposal(messageId, 'person')).toThrow(expect.objectContaining({ code: 'version_conflict' }));
    expect(rt.boardSettings.get(project.id).options.reviewColumn).toBe(false);
    expect(rt.chat.message(messageId).settingsProposal).toMatchObject({ applied: false });

    const second = await replyWithProposal();
    second.rt.boardSettings.save(second.project.id, { reviewColumn: true }, 'person');
    expect(() => second.rt.chat.applySettingsProposal(second.messageId, 'person')).toThrow(expect.objectContaining({ code: 'version_conflict' }));
    expect(second.rt.dynamicWorkflow.get(second.project.id).revision).toBe(0);
  });

  it('is dismissed without writing anything, and cannot be applied after', async () => {
    const { rt, project, messageId } = await replyWithProposal();
    expect(rt.chat.dismissSettingsProposal(messageId, 'person').settingsProposal).toMatchObject({ applied: false, dismissed: true });
    expect(rt.dynamicWorkflow.get(project.id).revision).toBe(0);
    expect(rt.boardSettings.get(project.id).options.reviewColumn).toBe(false);
    expect(() => rt.chat.applySettingsProposal(messageId, 'person')).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(changes(rt, 'project.dynamic_workflow_changed')).toEqual([]);
  });
});
