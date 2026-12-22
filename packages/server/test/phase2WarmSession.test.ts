import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adapters } from '@orqestria/providers';
import {
  runWithWarmSessionFallback,
  type ExecutionBackend,
  type ExecutionRequest,
  type ExecutionResult,
} from '../src/execution/backend.ts';
import type { Runtime } from '../src/runtime.ts';
import { buildWarmLeadRevisionPrompt } from '../src/workflow/prompts.ts';
import { resolveStep } from '../src/workflow/steps.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
});

const APPROVE_JSON = '```orqestria-review\n{"verdict":"approved","summary":"Ship schedule checks pass.","details":"Verified berth window validation.","findings":[],"verified":[1]}\n```';
const CHANGES_JSON = '```orqestria-review\n{"verdict":"changes_requested","summary":"Missing tidal draft guard.","details":"Vessels exceeding channel draft are accepted.","findings":[{"severity":"major","category":"code","criterion":1,"location":"berth.ts:8","evidence":"No draft comparison against channelDepthMeters","fix":"Reject vessels whose draftMeters > channelDepthMeters"}],"verified":[]}\n```';

function baseResult(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  return {
    ok: true,
    processStarted: true,
    exitCode: 0,
    cancelled: false,
    timedOut: false,
    quota: [],
    log: '',
    durationMs: 8,
    answer: 'Completed.',
    model: 'opus',
    ...overrides,
  };
}

describe('Phase 2A — Warm session fallback & Codex goal session resumption', () => {
  it.each(['connection lost before acknowledgement', 'native trace was truncated'])('does not repeat an accepted operation when %s', async (log) => {
    const accepted: string[] = [];
    const result = await runWithWarmSessionFallback(async () => {
      accepted.push('reserve one berth');
      // The service accepted the operation, but the client never received its tool/result trace.
      return baseResult({ ok: false, exitCode: 1, answer: undefined, errorClass: 'unknown', log });
    }, {
      agent: { id: 'a1', name: 'Lead', provider: 'codex' } as ExecutionRequest['agent'],
      model: null, mode: 'workspace_write', cwd: '/tmp', prompt: 'Continue the reservation',
      role: 'lead', phase: 'implementation',
      fallbackPrompt: 'Reserve one berth', resumeSessionId: 'original-session',
      signal: new AbortController().signal,
    });
    expect(accepted).toEqual(['reserve one berth']);
    expect(result.retriedCold).toBeUndefined();
    expect(result.ok).toBe(false);
  });

  it('retries once cold with fallbackPrompt when a warm resumeSessionId fails before external work, but never retries quota holds or external-effect runs', async () => {
    const calls: ExecutionRequest[] = [];
    const expiredSessionBackend: ExecutionBackend['run'] = async (req) => {
      calls.push(req);
      if (req.resumeSessionId) {
        return baseResult({
          ok: false,
          exitCode: 1,
          answer: undefined,
          errorClass: 'unknown',
          log: 'Error: No conversation found with session ID expired-sess-99',
          reachedOutside: false,
        });
      }
      return baseResult({ answer: 'Recovered on cold prompt.', sessionId: 'fresh-sess-100' });
    };

    const recovered = await runWithWarmSessionFallback(expiredSessionBackend, {
      agent: { id: 'a1', name: 'Leo', provider: 'claude-code' } as ExecutionRequest['agent'],
      model: 'opus',
      mode: 'workspace_write',
      cwd: '/tmp',
      prompt: 'DELTA ONLY: fix berth.ts:8',
      fallbackPrompt: 'FULL STANDALONE PROMPT: You are Leo... fix berth.ts:8',
      resumeSessionId: 'expired-sess-99',
      persistSession: true,
      role: 'lead',
      weight: 'normal',
      phase: 'implementation',
      signal: new AbortController().signal,
    });

    expect(recovered.ok).toBe(true);
    expect(recovered.answer).toBe('Recovered on cold prompt.');
    expect(recovered.sessionId).toBe('fresh-sess-100');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.resumeSessionId).toBe('expired-sess-99');
    expect(calls[0]!.prompt).toBe('DELTA ONLY: fix berth.ts:8');
    expect(calls[1]!.resumeSessionId).toBeUndefined();
    expect(calls[1]!.prompt).toBe('FULL STANDALONE PROMPT: You are Leo... fix berth.ts:8');

    // Quota exhaustion must NOT trigger a duplicate cold retry on the same engine.
    const quotaCalls: ExecutionRequest[] = [];
    const quotaResult = await runWithWarmSessionFallback(async (req) => {
      quotaCalls.push(req);
      return baseResult({ ok: false, exitCode: 1, answer: undefined, errorClass: 'quota_exhausted' });
    }, {
      ...calls[0]!,
    });
    expect(quotaResult.ok).toBe(false);
    expect(quotaResult.errorClass).toBe('quota_exhausted');
    expect(quotaCalls).toHaveLength(1);

    // Codex taskArgs with resumeSessionId produces `exec resume <sessionId>` rather than dropping the session.
    const codexResumed = adapters.codex.taskArgs('Follow goal instructions.', {
      cwd: '/tmp/harbor',
      mode: 'workspace_write',
      resumeSessionId: 'codex-thread-42',
      persistSession: true,
    });
    expect(codexResumed.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(codexResumed).toContain('codex-thread-42');
  });
});

describe('Phase 2B — Orchestrator warm revision delta prompts & expired/cross-provider fallback', () => {
  it('sends a compact delta revision prompt when resuming a warm session on the same provider, falls back cleanly if expired, and uses full prompt on cross-provider fallback', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    const leadRequests: ExecutionRequest[] = [];
    let simulateExpiredWarmSessionOnce = true;

    const backend: ExecutionBackend = {
      name: 'warm-orchestrator-test',
      async run(req) {
        if (req.role === 'lead' && req.phase === 'implementation' && req.mode === 'workspace_write') {
          leadRequests.push(req);
          if (req.resumeSessionId === 'sess-harbor-1' && simulateExpiredWarmSessionOnce) {
            simulateExpiredWarmSessionOnce = false;
            return baseResult({
              ok: false,
              exitCode: 1,
              answer: undefined,
              errorClass: 'unknown',
              log: 'session sess-harbor-1 expired on disk',
              reachedOutside: false,
            });
          }
          if (req.resumeSessionId === 'sess-claude-cross' && req.agent.provider === 'claude-code') {
            return baseResult({
              ok: false,
              exitCode: 1,
              answer: undefined,
              errorClass: 'quota_exhausted',
              rejectedBeforeWork: true,
              log: 'claude quota reached',
            });
          }
          writeFileSync(join(req.cwd, 'berth.ts'), `export const safe = ${leadRequests.length};\n`);
          return baseResult({
            answer: 'Plain summary: Added tidal draft guard.\n\nUpdated berth.ts.',
            sessionId: req.prompt.includes('Cross-provider fallback check')
              ? 'sess-claude-cross'
              : (req.resumeSessionId ? 'sess-harbor-2' : `sess-harbor-${leadRequests.length}`),
          });
        }
        if (req.role === 'reviewer' && req.phase === 'implementation') {
          const isFirstOfItem = leadRequests.length === 1 || leadRequests.length === 4;
          if (leadRequests.length === 1 && !rt.boardSettings.get(project.id).options.desktopApps) {
            rt.boardSettings.save(project.id, { desktopApps: true }, 'person');
          }
          return baseResult({
            answer: isFirstOfItem ? CHANGES_JSON : APPROVE_JSON,
            sessionId: 'rev-harbor-1',
          });
        }
        return baseResult({ answer: APPROVE_JSON });
      },
    };

    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({
      name: 'HarborControl',
      repoPath: repo,
      settings: { testCommand: ['node', '-e', 'process.exit(0)'] },
    }, 't');

    // Seed a large approved overview document so static context size is unmistakable even on `small` workflow.
    rt.knowledge.writeRevision({
      projectId: project.id,
      canonicalKey: 'project:overview',
      docType: 'architecture',
      title: 'Maritime Berth & Tidal Clearance Rules',
      content: 'Berth booking channel tidal draft limit architecture.\n' + 'TIDAL_CLEARANCE_ARCHITECTURE '.repeat(180),
      provenance: { source: 'test' },
      actor: 't',
    });

    const leo = rt.agents.create({
      name: 'Leo',
      role: 'Full-stack developer',
      provider: 'claude-code',
      fallbackEngines: [{ provider: 'codex', model: null, effort: null }],
      persona: { thinkingDna: 'HARBOR_THINKING_DNA '.repeat(80) },
    }, 't');
    const maya = rt.agents.create({
      name: 'Maya',
      role: 'Code reviewer',
      provider: 'codex',
    }, 't');

    const item = rt.workItems.create({
      projectId: project.id,
      type: 'subtask',
      title: 'Enforce channel tidal draft limit on berth booking',
      description: 'Vessels must not book berths shallower than their draft.',
      acceptance: ['berth.ts enforces draft check'],
      preferredLeadAgentId: leo.id,
    }, 't');

    // Direct unit check on buildWarmLeadRevisionPrompt
    const warmText = buildWarmLeadRevisionPrompt({
      agent: leo,
      project,
      item,
      phase: resolveStep('implementation'),
      attempt: 2,
      findings: [{ severity: 'major', location: 'berth.ts:8', evidence: 'No draft check', fix: 'Compare draftMeters' }],
      humanNotes: ['Keep metric units throughout'],
    });
    expect(warmText).toContain('Work item (subtask, priority medium): Enforce channel tidal draft limit on berth booking');
    expect(warmText).toContain('berth.ts:8');
    expect(warmText).toContain('Keep metric units throughout');
    expect(warmText).not.toContain('HARBOR_THINKING_DNA');

    await rt.orchestrator.start(item.id, 't', { template: 'small' });
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(item.id).state).toBe('done');

    // Round 1: full prompt (cold). Round 2a: warm delta prompt with resumeSessionId='sess-harbor-1' + fallbackPrompt (simulated expired) -> Round 2b: cold retry with full fallbackPrompt!
    expect(leadRequests).toHaveLength(3);
    const round1 = leadRequests[0]!;
    const round2Warm = leadRequests[1]!;
    const round2ColdFallback = leadRequests[2]!;

    expect(round1.resumeSessionId).toBeUndefined();
    expect(round1.prompt).toContain('TIDAL_CLEARANCE_ARCHITECTURE');
    expect(round1.prompt).toContain('HARBOR_THINKING_DNA');
    expect(round1.prompt).toContain('Project setting: desktop apps in the sandbox is off');

    expect(round2Warm.resumeSessionId).toBe('sess-harbor-1');
    expect(round2Warm.prompt).toContain('Repair #1');
    expect(round2ColdFallback.prompt).toContain('Repair #1');
    expect(round2Warm.prompt).toContain('No draft comparison against channelDepthMeters');
    expect(round2Warm.prompt).toContain('Project setting: desktop apps in the sandbox is on');
    expect(round2Warm.prompt).toContain('original required suite');
    expect(round2Warm.prompt).not.toContain('TIDAL_CLEARANCE_ARCHITECTURE');
    expect(round2Warm.prompt).not.toContain('HARBOR_THINKING_DNA');
    expect(round2Warm.prompt.length).toBeLessThan(round1.prompt.length * 0.45);
    expect(round2Warm.fallbackPrompt).toContain('TIDAL_CLEARANCE_ARCHITECTURE');

    expect(round2ColdFallback.resumeSessionId).toBeUndefined();
    expect(round2ColdFallback.prompt).toContain('TIDAL_CLEARANCE_ARCHITECTURE');
    expect(round2ColdFallback.prompt).toContain('No draft comparison against channelDepthMeters');

    // Cross-provider fallback: when Claude hits quota on round 2, Codex fallback engine gets full standalone prompt with no foreign resumeSessionId!
    const crossItem = rt.workItems.create({
      projectId: project.id,
      type: 'subtask',
      title: 'Cross-provider fallback check on tidal lock gate',
      description: 'Verify fallback provider never receives foreign session ID.',
      acceptance: ['berth.ts updated cleanly'],
      preferredLeadAgentId: leo.id,
    }, 't');
    await rt.orchestrator.start(crossItem.id, 't', { template: 'small' });
    await rt.orchestrator.waitForIdle();
    expect(rt.workItems.get(crossItem.id).state).toBe('done');

    const codexFallbackLead = leadRequests.find((r) => r.agent.provider === 'codex');
    expect(codexFallbackLead).toBeDefined();
    expect(codexFallbackLead!.resumeSessionId).toBeUndefined();
    expect(codexFallbackLead!.prompt).toContain('TIDAL_CLEARANCE_ARCHITECTURE');
    expect(codexFallbackLead!.prompt).toContain('HARBOR_THINKING_DNA');
  });
});

describe('Phase 2C — ChatService warm session continuity across conversation turns', () => {
  it('persists session_id on completed chat replies, resumes warm session with delta prompt on consecutive same-speaker/same-provider turns, and resets when another speaker intervenes', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    const chatRequests: ExecutionRequest[] = [];

    const backend: ExecutionBackend = {
      name: 'warm-chat-test',
      async run(req) {
        chatRequests.push(req);
        const n = chatRequests.length;
        return baseResult({
          model: req.agent.provider === 'codex' ? 'gpt-6-astra' : 'opus',
          answer: `Reply #${n} from ${req.agent.name}`,
          sessionId: `chat-sess-${req.agent.name}-${n}`,
        });
      },
    };

    const rt = makeRuntime(dir, {}, { backend });
    runtimes.push(rt);
    const project = await rt.projects.register({ name: 'ColdStorageGrid', repoPath: repo }, 't');
    // Seed an existing work item so this represents an active engineering project conversation.
    rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Bootstrap chiller Modbus reader',
      description: 'Initial telemetry daemon.',
      acceptance: ['Reads holding registers'],
    }, 't');
    const orion = rt.agents.create({
      name: 'Orion',
      role: 'Systems architect',
      provider: 'claude-code',
      persona: { thinkingDna: 'ORION_CHAT_PERSONA_MARKER '.repeat(60) },
    }, 't');
    const maya = rt.agents.create({
      name: 'Maya',
      role: 'Security engineer',
      provider: 'codex',
      persona: { thinkingDna: 'MAYA_CHAT_PERSONA_MARKER '.repeat(40) },
    }, 't');

    // Turn 1: Orion answers cold, persists session `chat-sess-Orion-1`
    const firstTurn = await rt.chat.send(project.id, { agentId: orion.id, message: 'How should we sample compressor vibration sensors?' }, 't');
    const convId = firstTurn.conversation.id;
    await rt.chat.idle();
    expect(chatRequests).toHaveLength(1);
    expect(chatRequests[0]!.persistSession).toBe(true);
    expect(chatRequests[0]!.resumeSessionId).toBeUndefined();
    expect(chatRequests[0]!.prompt).toContain('ORION_CHAT_PERSONA_MARKER');

    // Turn 2: Same speaker (Orion) on same provider (claude-code) with no intervening speakers -> resumes `chat-sess-Orion-1` with compact delta prompt!
    await rt.chat.send(project.id, { conversationId: convId, agentId: orion.id, message: 'What alert threshold fits 60Hz screw compressors?' }, 't');
    await rt.chat.idle();
    expect(chatRequests).toHaveLength(2);
    expect(chatRequests[1]!.persistSession).toBe(true);
    expect(chatRequests[1]!.resumeSessionId).toBe('chat-sess-Orion-1');
    expect(chatRequests[1]!.prompt).toContain('What alert threshold fits 60Hz screw compressors?');
    expect(chatRequests[1]!.prompt).not.toContain('ORION_CHAT_PERSONA_MARKER');
    expect(chatRequests[1]!.prompt).not.toContain('CONVERSATION SO FAR');
    expect(chatRequests[1]!.prompt.length).toBeLessThan(chatRequests[0]!.prompt.length * 0.55);
    expect(chatRequests[1]!.fallbackPrompt).toContain('ORION_CHAT_PERSONA_MARKER');
    expect(chatRequests[1]!.fallbackPrompt).toContain('CONVERSATION SO FAR');

    // Turn 3: User @-mentions Maya -> Orion answers first (or Maya answers as mentioned guest on codex)
    await rt.chat.send(project.id, { conversationId: convId, agentId: orion.id, message: '@Maya any Modbus TLS concerns on that sensor bus?' }, 't');
    await rt.chat.idle();
    const countAfterMention = chatRequests.length;
    expect(chatRequests.some((r) => r.agent.id === maya.id)).toBe(true);

    // Turn 4: User talks to Orion again -> Maya spoke in between, so Orion's CLI session does NOT have Maya's turn; Orion must run fresh with full transcript!
    await rt.chat.send(project.id, { conversationId: convId, agentId: orion.id, message: 'Incorporate Maya’s Modbus TLS point into the sampling plan.' }, 't');
    await rt.chat.idle();
    expect(chatRequests).toHaveLength(countAfterMention + 1);
    const turn4 = chatRequests.at(-1)!;
    expect(turn4.agent.id).toBe(orion.id);
    expect(turn4.resumeSessionId).toBeUndefined();
    expect(turn4.prompt).toContain('CONVERSATION SO FAR');
    expect(turn4.prompt).toContain('from Maya');
  });
});
