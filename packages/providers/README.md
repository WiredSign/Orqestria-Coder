# @orqestria/providers

CLI provider adapters for Claude Code (`claude`), Codex CLI (`codex`) and Antigravity (`agy`). This is the proof of concept for the provider contract in `ai-dev-spec/ENGINEERING.md`.

```bash
npm run probe -w @orqestria/providers    # versions and auth state, no model calls
npm test -w @orqestria/providers         # parser contract tests against real captured output
node packages/providers/src/smoke.ts --cwd <empty dir> --raw-dir <dir outside repo> --out <summary.json>
```

A smoke run sends one prompt with no tools ("Reply with exactly the word OK") to each CLI, using the smallest model, so each run uses a little real subscription quota. Raw output is written only to `--raw-dir`, because it holds session ids and account metadata. The `--out` summary is redacted.

- **Results of the 2026-10-16 run:** `smoke-results/2026-10-16.json` and `ai-dev-spec/PROVIDER-SMOKE-REPORT.md`.
- **Fixtures:** `test/fixtures/*.jsonl` is real, sanitized CLI output tagged with the CLI version. When a CLI update changes its stream, capture new output and add a fixture; do not edit the old ones.

## Confined task runs

`adapter.taskArgs(prompt, { cwd, mode, resumeSessionId?, persistSession? })` builds the argv for a run with tools enabled.

- **`read_only`** blocks every write.
- **`workspace_write`** allows writes only inside `cwd`, which is the task worktree. The limit is enforced by the CLI's own permission and sandbox layer.

`src/phase0.ts` checks this against the real CLIs and also covers cancellation and resume:

```bash
node packages/providers/src/phase0.ts --scratch ~/CodersAI/.scratch/phase0 --out ~/CodersAI/.scratch/phase0/summary.json
```

The scratch folder must not be under `/tmp` or `$TMPDIR`, because both Claude's and Codex's sandboxes treat temp dirs as writable. Results from 2026-10-16 are in `smoke-results/2026-10-16-phase0.json`.

`runProcess` starts each CLI as the leader of its own process group. Cancelling (`signal`) or a timeout signals the whole group: SIGTERM first, then SIGKILL after `killGraceMs`.

Not implemented yet: tmux-managed long sessions, checkpoints, and task-scoped permission rules for Antigravity.
