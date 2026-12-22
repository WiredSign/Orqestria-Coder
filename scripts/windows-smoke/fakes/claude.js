// Fake `claude` for the Windows smoke job (see fake.js). A task run is `claude -p …`: the prompt
// follows -p, or comes on stdin when -p has no value (Windows).
import { readStdin, say, task, VERSION } from './fake.js';

const args = process.argv.slice(2);

if (args[0] === '--version') {
  say(`${VERSION} (Claude Code)`);
} else if (args[0] === 'auth') {
  say(JSON.stringify({ loggedIn: true, authMethod: 'smoke', subscriptionType: 'max' }));
} else if (args[0] === 'mcp') {
  say('No MCP servers configured. Use `claude mcp add` to add a server.');
} else if (args.includes('-p')) {
  const value = args[args.indexOf('-p') + 1];
  const onStdin = value === undefined || value.startsWith('--');
  const prompt = onStdin ? readStdin() : value;
  say(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'smoke', model: 'smoke' }));
  await task({
    cli: 'claude',
    args,
    prompt,
    via: onStdin ? 'stdin' : 'argument',
    cwd: process.cwd(),
    answer: (text) => say(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 'smoke' })),
  });
}
