/**
 * One read-only agent pass for the Roadmap (composing, elaborating, writing checks): the CLI Publish's
 * analysis would choose (`chooseCli`: Claude in safe mode, else Codex with its servers off), in the
 * project's repository, within a time limit. The answer is text for the caller to check; nothing the
 * agent does reaches the project.
 */
import { cortexAgent } from '../chat.ts';
import type { AttachmentFile } from '../attachments.ts';
import type { ExecutionBackend } from '../execution/backend.ts';
import { chooseCli, type CliChoiceDeps } from '../mcpReadme.ts';

export interface AgentPassDeps extends CliChoiceDeps {
  backend: ExecutionBackend;
}

/** Model input: a read-only pass answers from reading the repository. */
const READ_ONLY_NOTE = 'Do not run commands (tests, builds, servers): this pass can only read files. Answer from what you read.';

export type PassResult = { answer: string } | { error: 'no_cli' | 'failed' };

/** Asks once; `controllers` holds the pass's controller while it runs, so a stop can abort it. */
export async function readOnlyPass(d: AgentPassDeps, input: { cwd: string; prompt: string; attachments?: AttachmentFile[]; timeoutMs: number; controllers?: Set<AbortController>; signal?: AbortSignal }): Promise<PassResult> {
  const cli = await chooseCli(d);
  if (!cli) return { error: 'no_cli' };
  const controller = new AbortController();
  input.controllers?.add(controller);
  const abort = () => controller.abort();
  input.signal?.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, input.timeoutMs);
  });
  const ask = (prompt: string) => d.backend.run({
    agent: cortexAgent(cli.provider),
    model: null,
    mode: 'read_only',
    cwd: input.cwd,
    prompt,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    role: 'lead',
    phase: 'chat',
    signal: controller.signal,
    // The CLI's own turn limit (agy's 150 s default) is the pass's time limit: reading a repository takes longer.
    turnTimeoutSec: Math.max(1, Math.floor(input.timeoutMs / 1000)),
    ...(cli.provider === 'claude-code' ? {} : { mcp: cli.mcp }),
  });
  const answered = (r: Awaited<ReturnType<typeof ask>>) => (r.ok && r.answer?.trim() ? r.answer : null);
  // The pass reads; a command it runs anyway may be refused (headless CLIs cannot ask), and some CLIs then end with no
  // answer at all. It is told so up front, and a refusal that left no answer is asked once more, naming the command.
  const prompt = `${input.prompt}\n\n${READ_ONLY_NOTE}`;
  const run = ask(prompt).then(async (first) => {
    const answer = answered(first);
    if (answer !== null || first.errorClass !== 'permission_denied' || controller.signal.aborted) return answer;
    const refused = first.failedCall ? ` (refused: ${first.failedCall})` : '';
    return answered(await ask(`${prompt}\n\nAn earlier try ran a command${refused}, which this pass cannot do, and ended without an answer. Answer from the files you read.`));
  }).catch(() => null);
  try {
    const answer = await Promise.race([run, expired]);
    return answer === null ? { error: 'failed' } : { answer };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', abort);
    input.controllers?.delete(controller);
  }
}
