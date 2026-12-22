// Fake `agy` (Antigravity) for the Windows smoke job (see fake.js). A task run is `agy -p <prompt>`;
// a prompt too long for the Windows command line comes as an instruction to read a prompt file.
import { readFileSync } from 'node:fs';
import { say, task, VERSION } from './fake.js';

const args = process.argv.slice(2);

if (args[0] === '--version') {
  say(VERSION);
} else if (args[0] === 'models') {
  say('gemini-3.8-flash-low\tGemini 3.8 Flash (low)');
} else if (args[0] === 'mcp') {
  say('No MCP servers configured.');
} else if (args.includes('-p')) {
  const value = args[args.indexOf('-p') + 1] ?? '';
  if (value === '/usage') {
    // The quota poller's question; this fake reports no limits.
    say('{}');
  } else {
    const file = /^Read your full instructions in (.+) and follow them exactly\.$/.exec(value)?.[1];
    await task({
      cli: 'agy',
      args,
      prompt: file ? readFileSync(file, 'utf8') : value,
      via: file ? 'file' : 'argument',
      cwd: process.cwd(),
      answer: (text) => say(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } })),
    });
  }
}
