import { intakeCoachingInstructions, intakeProductKnowledge } from './projectIntakeCoaching.ts';
import { m } from '@orqestria/i18n';
import { cortexAgent, replyFailure, type ReplyFailure } from './chat.ts';
import { PROVIDER_LABEL } from './chatTasks.ts';
import { DomainError } from './errors.ts';
import { DEFAULT_EXECUTION_TIMEOUT_MS, type ExecutionBackend } from './execution/backend.ts';
import type { Attachment, AttachmentStore } from './attachments.ts';
import type { McpService } from './mcp.ts';
import { inFreshFolder } from './mcpReadme.ts';
import type { ProviderMonitor } from './providerMonitor.ts';
import type { ProviderId } from '@orqestria/providers';
import type { IntakeSession } from './projectIntake.ts';
import { data, withWebRule } from './workflow/prompts.ts';
import { PLAN_ACCEPTANCE_MAX, PLAN_LIST_MAX, PLAN_TEXT_MAX } from './projectIntakePlan.ts';

export function intakeCompletion(d: {
  backend: ExecutionBackend; monitor: Pick<ProviderMonitor, 'acquire' | 'recordQuota' | 'recordOutcome'>;
  mcp: Pick<McpService, 'forDecision'>; cortex: () => Promise<{ provider: ProviderId | null; candidates?: Array<{ provider: ProviderId; state: string }> }>;
  templates: () => Array<{ id: string; name: string }>; workRoot: string;
  attachments?: Pick<AttachmentStore, 'forIntake' | 'promptBlock' | 'files'>;
  context?: (session: IntakeSession, locale: 'en' | 'hu' | 'de') => Promise<unknown>;
}) {
  return async (session: IntakeSession, locale: 'en' | 'hu' | 'de', signal: AbortSignal, progress?: (stage: 'waiting' | 'running') => void, timeoutMs = DEFAULT_EXECUTION_TIMEOUT_MS): Promise<unknown> => {
    const cortex = await d.cortex();
    if (!cortex.provider) throw new DomainError('conflict', m.srv_intake_unavailable());
    // Cortex's CLI first, then every other CLI that can run, in Cortex's order: one that cannot run passes the turn on,
    // whatever stopped it (the turn only reads, so nothing is done twice), so any CLI on the machine that can answer does.
    const others = cortex.candidates ?? [];
    const given = discussionFiles(session, d.attachments);
    const order = [...new Set([cortex.provider, ...others.filter((c) => c.state === 'ready').map((c) => c.provider), ...others.filter((c) => c.state === 'unknown_auth').map((c) => c.provider)])];
    signal.throwIfAborted();
    /** One turn on one CLI: the reply, or NEXT when the CLI could not run it and another one may (`last`: none may). */
    const turnOn = async (provider: ProviderId, cwd: string, last: boolean): Promise<unknown> => {
      // A CLI whose external tools cannot be turned off for this turn cannot run it: like any other CLI that cannot, it passes the turn on.
      let mcp: Awaited<ReturnType<typeof d.mcp.forDecision>>;
      try {
        mcp = await d.mcp.forDecision(provider, cwd);
      } catch (error) {
        signal.throwIfAborted();
        console.log(`project intake: ${provider} external tools could not be turned off (${error instanceof Error ? error.message.slice(0, 200) : 'unknown'})`); // i18n-ignore: runtime log line
        if (!last) return NEXT;
        throw failed(provider, { kind: 'isolation_unavailable' });
      }
      signal.throwIfAborted();
      progress?.('waiting');
      const release = await d.monitor.acquire(provider, signal);
      try {
        signal.throwIfAborted();
        progress?.('running');
        const context = await d.context?.(session, locale) ?? {};
        signal.throwIfAborted();
        const prompt = `${intakeCoachingInstructions}
Reply in ${locale}. Return ONLY JSON {"reply":string,"options":string[],"agents":string[],"proposal":null|{"name":string,"description":string,"templateId":string|null},"plan":null|{ "executionIntent":"discuss"|"plan"|"build","mission":string,"audience":string[],"journeys":string[],"environment":string[],"firstVersion":string[],"later":string[],"success":string[],"constraints":string[],"assumptions":string[],"openQuestions":string[],"foundation":{"strategy":"undecided"|"blank"|"adapt"|"compare","reason":string},"leader":null|{"agentId":string,"reason":string,"instructions":string},"team":[{"agentId":string,"responsibility":string}],"operations":{"target":"undecided"|"local"|"later"|"production","debugging":"undecided"|"off"|"investigate"|"fix","security":"undecided"|"off"|"investigate"|"fix"},"initialTasks":[{"title":string,"description":string,"acceptance":string[]}]}}.
At most 4 reply options. plan is null when this turn leaves the plan as it is (CURRENT_PLAN stays); otherwise the whole updated plan. agents lists the IDs from AVAILABLE_AGENTS that this reply names, introduces, compares or offers, in the order the reply mentions them, so the person sees who they are; empty when the reply names none. Plan lists at most ${PLAN_LIST_MAX} items each, team at most 16, initialTasks at most 8 with at most ${PLAN_ACCEPTANCE_MAX} acceptance items each; merge related items to stay within these bounds. Each plan text max ${PLAN_TEXT_MAX} chars; leader instructions max 16000. Name max 80 chars. Proposal description max 16000 chars summarizes the agreed goal and open questions. templateId from TEMPLATES or null. No paths, credentials or commands. Proposed leader/team only use supplied active IDs. Do not put unconfirmed operational choices into decided values.
${data('PRODUCT_KNOWLEDGE', JSON.stringify(intakeProductKnowledge(locale)))}
${data('AVAILABLE_AGENTS_AND_REPOSITORY_EVIDENCE', JSON.stringify(context))}
${data('TEMPLATES', JSON.stringify(d.templates()))}
${data('USER_REMOVED_AGENT_IDS', JSON.stringify(session.excludedAgentIds ?? []))}
${data('CURRENT_PLAN', JSON.stringify(session.plan ?? null))}
${session.planIssue ? `${data('REJECTED_PLAN_UPDATE', session.planIssue)}\nYour last plan update was not saved for that reason, so CURRENT_PLAN misses it: return the whole plan again within the bounds, with what the conversation has settled since.\n` : ''}${data('CONVERSATION', JSON.stringify(session.messages.map(({ role, text, attachments }) => ({ role, text, ...(attachments ? { files: attachments.map(a => a.name) } : {}) }))))}${given.block}`;
        const result = await d.backend.run({ agent: cortexAgent(provider), model: null, mode: 'read_only', role: 'lead', phase: 'chat', cwd, prompt: withWebRule(prompt, provider, true), mcp, webSearch: true, attachments: given.files, signal, timeoutMs, turnTimeoutSec: Math.ceil(timeoutMs / 1000) });
        signal.throwIfAborted();
        d.monitor.recordQuota(result.quota, null);
        d.monitor.recordOutcome(provider, { ok: result.ok, cancelled: result.cancelled || signal.aborted, errorClass: result.errorClass }, session.actor);
        signal.throwIfAborted();
        if (!result.ok && !last && !result.cancelled) return NEXT;
        if (result.timedOut) throw failed(provider, { kind: 'timeout' });
        if (!result.ok || result.cancelled) throw failed(provider, replyFailure(result.model ?? null, result));
        const answer = result.answer?.trim() ?? '';
        const reply = answer && answer.length <= MAX_REPLY ? jsonReply(answer) : undefined;
        if (reply === undefined) throw failed(provider, unreadable(provider, answer));
        return reply;
      } finally { release(); }
    };
    return inFreshFolder(d.workRoot, async cwd => {
      for (const [index, provider] of order.entries()) {
        const reply = await turnOn(provider, cwd, index === order.length - 1);
        if (reply !== NEXT) return reply;
      }
      throw new DomainError('conflict', m.srv_intake_invalid());
    });
  };
}

/** The discussion's files as the Hub gives a conversation's: the newest message's whole, the earlier ones by path. */
function discussionFiles(session: IntakeSession, store?: Pick<AttachmentStore, 'forIntake' | 'promptBlock' | 'files'>) {
  const held = new Map((store?.forIntake(session.id) ?? []).map(a => [a.id, a]));
  const of = (messages: IntakeSession['messages']): Attachment[] => [...new Set(messages.flatMap(msg => msg.attachments ?? []).map(a => a.id))].flatMap(id => held.get(id) ?? []);
  if (!store || !held.size) return { block: '', files: [] };
  const turn = session.messages.filter(msg => msg.role === 'user');
  const latest = of(turn.slice(-1)), earlier = of(turn.slice(0, -1)).filter(a => !latest.includes(a));
  const blocks = [store.promptBlock('Files the person attached earlier in this discussion (read-only; open them again when they matter):', earlier, { inline: false }),
    store.promptBlock('Files the person attached to the latest message. They are part of it: look at the pictures and read the documents before you answer (read-only):', latest)];
  return { block: blocks.filter(Boolean).map(block => `\n${block}`).join(''), files: [...store.files(latest), ...store.files(earlier).map(f => ({ ...f, withPrompt: false }))] };
}

/** A reply with a big project's whole plan; the CLI's own output bound comes well before it. */
const MAX_REPLY = 500_000;

/** Which way a reply could not be read, for the person to see and the runtime log to keep: never its content beyond its first line. */
function unreadable(provider: ProviderId, answer: string): ReplyFailure {
  const reason = !answer ? 'empty' : answer.length > MAX_REPLY ? 'too_long' : 'not_json';
  console.log(`project intake: ${provider} reply unreadable (${reason}, ${answer.length} characters)`); // i18n-ignore: runtime log line
  if (reason === 'empty') return { kind: 'invalid_output', reason };
  if (reason === 'too_long') return { kind: 'invalid_output', reason, length: answer.length, limit: MAX_REPLY };
  return { kind: 'invalid_output', reason, length: answer.length, detail: answer.split('\n', 1)[0]!.slice(0, 300) };
}

/** Why no reply came, for the page to say in its language (and to report): the CLI and the kind of failure. */
const failed = (provider: ProviderId, failure: ReplyFailure) =>
  new DomainError('conflict', m.srv_intake_invalid(), { cli: PROVIDER_LABEL[provider], failure });

/** The reply's JSON object, whether it came alone, fenced, or with words around it; undefined when there is none. */
function jsonReply(answer: string): unknown {
  const text = answer.trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text)?.[1];
  for (const candidate of [text, fenced, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    if (!candidate) continue;
    try {
      const value: unknown = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* Try the next reading. */ }
  }
  return undefined;
}

/** A turn the CLI could not run, which the next CLI takes. */
const NEXT = Symbol('next');
