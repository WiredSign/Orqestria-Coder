/**
 * The agent's side of the development environment (spec section 6.4): the agent names the tools in
 * its folder's recipe and asks for them; the runtime prepares only the gap, outside the sandbox,
 * and never takes an installer command, a URL or a root step from the agent. Tool texts are model
 * input, so they are English and not in the message catalogs.
 */
import { z } from 'zod';
import type { PrepareJob } from './manager.ts';

export const prepareEnvironmentTool = {
  name: 'prepare_environment',
  description: [
    'Prepare the development tools this task needs, as declared in your folder\'s .orqestria/launch.json under "environment": {"tools":[{"name":"node","version":"24"},{"name":"php","version":">=8.3","extensions":["redis"]}],"services":[{"id":"cache","type":"valkey"}]}. Names are neutral program names (node, php, composer, python, valkey, git, or any program name); versions are ranges (24, 8.4, >=8.3, <9). Declare only what the project really uses.', // i18n-ignore: model input or a Nix expression
    'Edit that file first, then call this. The runtime uses what the computer already has, installs only what is missing, outside your sandbox, and puts the tools first on your PATH for your next commands. It never installs project dependencies: run npm install, composer install or pip inside the project yourself.', // i18n-ignore: model input or a Nix expression
    'It returns a jobId; call environment_status with it until state is done or failed. The person may be asked once by the operating system to approve installing the environment itself; do not retry while a job runs.', // i18n-ignore: model input or a Nix expression
  ].join('\n\n'),
  inputSchema: z.toJSONSchema(z.object({}).strict()),
  annotations: { readOnlyHint: false, destructiveHint: false },
};

export const environmentStatusTool = {
  name: 'environment_status',
  description: 'The state of a prepare_environment job of this task: running, done (with which tools came from where) or failed (with the reason).', // i18n-ignore: model input or a Nix expression
  inputSchema: z.toJSONSchema(z.object({ jobId: z.string().min(1).max(64) }).strict()),
  annotations: { readOnlyHint: true, destructiveHint: false },
};

export const environmentStatusInput = z.object({ jobId: z.string().min(1).max(64) }).strict();

/** What the agent sees of a job: the state, what came from where, the last lines of the log. */
export function jobView(job: PrepareJob): object {
  return { jobId: job.id, state: job.state, summary: job.summary, error: job.error, bin: job.bin, log: job.lines.slice(-20) };
}
