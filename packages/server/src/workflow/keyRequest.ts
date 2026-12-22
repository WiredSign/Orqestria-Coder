/**
 * A lead asking the person for a project key (projectKeys.ts). A lead that cannot go on without a
 * secret value ends its reply with one `orqestria-key` block and stops; the run blocks
 * (blockReasons.ts `missing_project_key`), the task asks the person for the value, and saving it
 * resumes the run with the key in its environment. The value never passes through the model.
 */
import type { BlockShape } from './blockRetry.ts';

export const KEY_REQUEST_FENCE = 'orqestria-key';
/** The block as the lead prompt and the retry show it (blockRetry.ts). */
export const KEY_REQUEST_BLOCK: BlockShape = { fence: KEY_REQUEST_FENCE, example: '{"names": ["NAME"], "reason": "What it is for, in one sentence"}' };

/** How many asks of a run resume by themselves once the keys are stored; a later one waits for the person's retry. */
export const MAX_KEY_REQUESTS = 2;

const MAX_NAMES = 5;
const NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

export interface KeyRequest {
  names: string[];
  reason: string;
}

/** The last `orqestria-key` block of a lead's answer; null when there is none, it is malformed or names nothing usable. */
export function extractKeyRequest(answer: string): KeyRequest | null {
  const fence = new RegExp(`\`\`\`${KEY_REQUEST_FENCE}[ \\t]*\\n([\\s\\S]*?)\`\`\``, 'g');
  const last = [...answer.matchAll(fence)].at(-1);
  if (!last) return null;
  let json: unknown;
  try {
    json = JSON.parse(last[1]!);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const v = json as Record<string, unknown>;
  const given = Array.isArray(v.names) ? v.names : [v.name];
  const names = [...new Set(given.filter((name): name is string => typeof name === 'string' && NAME.test(name)))].slice(0, MAX_NAMES);
  const reason = typeof v.reason === 'string' ? v.reason.trim().slice(0, 500) : '';
  return names.length ? { names, reason } : null;
}

/** How a lead asks for a key; for the lead prompt of a step that can wait for the answer. */
export function keyRequestLines(): string {
  return `When you cannot go on without a secret value the project does not provide (an API key, a database URL), do not invent one and do not ask for it in your answer: end your reply with exactly one fenced block \`\`\`${KEY_REQUEST_FENCE} holding ${KEY_REQUEST_BLOCK.example}, close it with \`\`\` and stop there. The person stores it and your next attempt has it in its environment.`;
}
