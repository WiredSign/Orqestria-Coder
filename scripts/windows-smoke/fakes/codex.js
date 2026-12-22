// Fake `codex` for the Windows smoke job (see fake.js). A task run is `codex exec … <prompt>`, or
// `codex exec … -` with the prompt on stdin (Windows); it works in the folder given by --cd.
import { readStdin, say, task, VERSION } from './fake.js';

const args = process.argv.slice(2);

if (args[0] === '--version') {
  say(`codex-cli ${VERSION}`);
} else if (args[0] === 'login') {
  say('Logged in using ChatGPT');
} else if (args[0] === 'mcp') {
  say('[]');
} else if (args[0] === 'debug') {
  say(JSON.stringify({ models: [] }));
} else if (args[0] === 'exec') {
  const last = args.at(-1) ?? '';
  const onStdin = last === '-';
  const prompt = onStdin ? readStdin() : last;
  const at = args.indexOf('--cd');
  say(JSON.stringify({ type: 'thread.started', thread_id: 'smoke' }));
  await task({
    cli: 'codex',
    args,
    prompt,
    via: onStdin ? 'stdin' : 'argument',
    cwd: at === -1 ? process.cwd() : args[at + 1],
    answer: (text) => {
      say(JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } }));
      say(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
    },
  });
}
