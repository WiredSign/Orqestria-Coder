/**
 * Logging in for Roadmap checks (Roadmap design §7.5, C27). Most of an app sits behind its login, and
 * the launched copy runs on a copy of the database whose passwords nobody knows, so before checks that
 * need a signed-in user the runtime makes a test user there and logs in with it.
 *
 * - Only in a database copy the launch made for this run, or in the app's own data files inside a throwaway
 *   copy of its folder (`throwaway`), where the command is confined to that folder and reaches no network
 *   (confinedRun.ts). With neither (a hosted database, an address the copy cannot replace) no user is made,
 *   and those checks are not run, with the reason.
 * - The e-mail and the password are made for the run, never stored, and masked in every log, in the
 *   evidence and in what an agent is shown.
 * - The recipe is read from the code that runs (`cwd`): a sign-in page may exist only on the branch under review.
 * - The recipe (a command with {{password}}, and {{email}} when the sign-in has a user name, and the
 *   login steps) is written once per project by a read-only agent from the code; when it fails, the
 *   agent sees the masked output once and may correct it; then the reason stands.
 * - An app that keeps its sign-in in its settings (a password hash in `.env`) gets a `beforeStart`
 *   recipe: its command prints those settings before the app starts (`CheckLogin.beforeStart`), and the
 *   launch writes them into that start's copy only. Such a sign-in needs no database copy.
 * - An app whose kinds of user see different pages names them in `roles` (the names its own code uses) and
 *   puts {{role}} in the command: each run makes one user per role, and a check or a screen names the role
 *   it signs in as (`stepsFor`). A role a check needs that the recipe lacks has the recipe written again once.
 */
import { m } from '@orqestria/i18n';
import { randomBytes } from 'node:crypto';
import { allowedProjectKey, type runProcess } from '@orqestria/providers';
import { jsonObjectIn } from '../mcpReadme.ts';
import type { Project } from '../projects.ts';
import { parseCommandLine } from '../testCommand.ts';
import { readOnlyPass, type AgentPassDeps } from './agentPass.ts';
import { parseChecks } from './checks.ts';
import type { ConfinedRun } from './confinedRun.ts';
import type { RoadmapEvidence } from './evidence.ts';
import type { BrowserStep } from './types.ts';

const COMMAND_TIMEOUT_MS = 60_000;
const AGENT_TIMEOUT_MS = 3 * 60_000;

/** `beforeStart`: the command prints the settings that hold the sign-in (`KEY=VALUE` lines) before the app starts. */
export interface Recipe { createCommand: string[]; loginSteps: BrowserStep[]; beforeStart?: true; roles?: string[] }
/** This run's sign-in, for an agent's browser to type by name: `email` only when the sign-in has a user name. */
export interface SignInValues { password: string; email?: string }
/** `restart`: the sign-in lives in the settings, so it is made only by a new start of the app. */
export type Login = { before: BrowserStep[]; mask: string[]; values: SignInValues; roles?: Record<string, BrowserStep[]> } | { reason: string; restart?: true };
const MAX_ROLES = 6;
const roleKey = (role: string) => role.trim().toLowerCase();

/** The login steps for a check or screen that signs in as `role` (true: the first role, or the only user), or why there are none. */
export function stepsFor(login: { before: BrowserStep[]; roles?: Record<string, BrowserStep[]> }, role: true | string): BrowserStep[] | { reason: string } {
  if (role === true) return login.before;
  const roles = login.roles ?? {};
  const found = Object.keys(roles).find((name) => roleKey(name) === roleKey(role));
  return found ? roles[found]! : { reason: m.srv_roadmap_login_no_role({ role, roles: Object.keys(roles).join(', ') || '-' }) };
}
/** Settings for the start, and the sign-in they make (or why there is none). */
export interface EarlyLogin { env: Record<string, string>; login: Login }

/** A recipe from an agent's answer: the command (an argv, or one line) holding the password, and login steps that fill and click. */
export function parseRecipe(answer: string): Recipe | null {
  const json = jsonObjectIn(answer) as { createCommand?: unknown; loginSteps?: unknown; beforeStart?: unknown; roles?: unknown } | null;
  if (!json) return null;
  const command = Array.isArray(json.createCommand) && json.createCommand.every((p) => typeof p === 'string') ? (json.createCommand as string[])
    : typeof json.createCommand === 'string' ? parseCommandLine(json.createCommand) : null;
  if (!command?.length || command.length > 40) return null;
  if (!command.join(' ').includes('{{password}}')) return null;
  // The steps go through the checks' own rules: an interaction, then an expectation after it.
  const { checks } = parseChecks(`\`\`\`orqestria-checks\n${JSON.stringify([{ criterionId: 'login', kind: 'browser', steps: json.loginSteps }])}\n\`\`\``, new Set(['login']));
  const steps = checks[0]?.kind === 'browser' ? checks[0].steps : null;
  if (!steps || !steps.some((s) => 'fill' in s) || !steps.some((s) => 'click' in s || 'press' in s)) return null;
  // Roles count only when the command makes a different user for each (one sign-in kept in the settings has none).
  const roles: string[] = [];
  if (Array.isArray(json.roles) && json.beforeStart !== true && command.join(' ').includes('{{role}}')) {
    for (const role of json.roles) {
      if (typeof role !== 'string' || !role.trim() || role.trim().length > 40 || roles.some((r) => roleKey(r) === roleKey(role))) continue;
      if (roles.length < MAX_ROLES) roles.push(role.trim());
    }
  }
  return { createCommand: command, loginSteps: steps, ...(json.beforeStart === true ? { beforeStart: true as const } : {}), ...(roles.length ? { roles } : {}) };
}

const fill = (text: string, values: { email: string; password: string; role?: string }) => text.split('{{email}}').join(values.email).split('{{password}}').join(values.password).split('{{role}}').join(values.role ?? '');
const masked = (text: string, mask: string[]) => mask.reduce((out, secret) => out.split(secret).join('•••'), text);
const restart = (): Login => ({ reason: m.srv_roadmap_login_restart(), restart: true });
const MAX_SETTINGS = 20;
// keyword-ok: the KEY=VALUE lines a recipe's command prints (machine output)
const SETTING = /^([A-Z][A-Z0-9_]*)=(.*)$/;

/** The settings a before-start command printed (`KEY=VALUE` lines; anything else it printed is ignored), or why they cannot be used. */
export function settingsOf(stdout: string): Record<string, string> | { refused: string } {
  const settings: Record<string, string> = {};
  for (const line of stdout.split('\n')) {
    const match = SETTING.exec(line.replace(/\r$/, ''));
    if (!match) continue;
    // The launch's own settings (database, ports, start options) are never a sign-in's to replace.
    if (!allowedProjectKey(match[1]!)) return { refused: m.srv_roadmap_login_setting_refused({ key: match[1]! }) };
    settings[match[1]!] = match[2]!;
  }
  const count = Object.keys(settings).length;
  return count === 0 || count > MAX_SETTINGS ? { refused: m.srv_roadmap_login_no_settings() } : settings;
}

export class CheckLogin {
  private readonly d: {
    evidence: Pick<RoadmapEvidence, 'loginRecipe' | 'saveLoginRecipe' | 'loginFailed'>;
    agent: AgentPassDeps;
    run: typeof runProcess;
    /** For an app that keeps its data in its own folder; without it no test user is made there. */
    confined?: ConfinedRun;
  };
  // shortcut: the roles already asked for live as long as the runtime, so a restart may ask once more.
  private readonly askedRoles = new Map<string, Set<string>>();

  constructor(d: CheckLogin['d']) {
    this.d = d;
  }

  /**
   * Makes a test user for this run in `cwd` (the launched app's folder, whose `.env` points at the copy)
   * and gives the steps that log in with it, or why it could not. `throwaway`: `cwd` is a copy nothing of is kept.
   */
  async prepare(project: Project, input: { cwd: string; dbCopy: boolean; throwaway?: boolean; env: NodeJS.ProcessEnv; signal: AbortSignal; allowAuthoring?: boolean; roles?: string[] }): Promise<Login> {
    let recipe: Recipe | null = this.stored(project.id);
    if (recipe?.beforeStart) return restart();
    const confined = !input.dbCopy && input.throwaway && this.d.confined && await this.d.confined.available() ? this.d.confined.run : undefined;
    if (!input.dbCopy && !confined) return { reason: m.srv_roadmap_login_no_copy() };
    if (!input.env) return { reason: m.srv_roadmap_login_environment() };
    const target = { cwd: input.cwd, env: input.env, signal: input.signal, ...(confined ? { run: confined } : {}) };
    // Passive proof refresh may use an existing recipe but cannot spend an agent pass on one.
    if (!recipe && input.allowAuthoring !== false) {
      const written = await this.write(project, null, input, this.missingRoles(project.id, null, input.roles));
      if ('none' in written) return { reason: written.none };
      recipe = written;
    }
    else if (recipe && input.allowAuthoring !== false) {
      const missing = this.missingRoles(project.id, recipe, input.roles);
      const written = missing.length ? await this.write(project, null, input, missing) : recipe;
      if (!('none' in written)) recipe = written;
    }
    if (!recipe) return { reason: m.srv_roadmap_login_no_recipe() };
    if (recipe.beforeStart) return restart();
    let failure = await this.make(recipe, target);
    if ('before' in failure) return failure;
    if (input.allowAuthoring !== false) {
      const corrected = await this.write(project, failure.output, input);
      if (!('none' in corrected)) {
        if (corrected.beforeStart) return restart();
        failure = await this.make(corrected, target);
        if ('before' in failure) return failure;
      }
    }
    return this.failed(project.id, failure.output);
  }

  /**
   * Before the app starts in `cwd` (a folder with the code it will run): when the project's sign-in lives in the
   * app's settings, the settings that make a test sign-in for this start, and how to log in with it. null when the
   * recipe makes a user in the running app instead (`prepare`), or there is none and `allowAuthoring` is false.
   */
  async beforeStart(project: Project, input: { cwd: string; signal: AbortSignal; allowAuthoring?: boolean }): Promise<EarlyLogin | null> {
    let recipe = this.stored(project.id);
    if (!recipe) {
      if (input.allowAuthoring === false) return null;
      const written = await this.write(project, null, input);
      if ('none' in written) return { env: {}, login: { reason: written.none } };
      recipe = written;
    }
    if (!recipe.beforeStart) return null;
    let made = await this.settings(recipe, input);
    if ('env' in made) return made;
    if (input.allowAuthoring !== false) {
      const corrected = await this.write(project, made.output, input);
      if (!('none' in corrected)) {
        if (!corrected.beforeStart) return null;
        made = await this.settings(corrected, input);
        if ('env' in made) return made;
      }
    }
    return { env: {}, login: this.failed(project.id, made.output) };
  }

  /** The roles asked for that the recipe does not make and nobody asked its author for yet; marks them asked. */
  private missingRoles(projectId: string, recipe: Recipe | null, wanted: string[] | undefined): string[] {
    const asked = this.askedRoles.get(projectId) ?? new Set<string>();
    this.askedRoles.set(projectId, asked);
    const missing = (wanted ?? []).filter((role) => !asked.has(roleKey(role)) && !(recipe?.roles ?? []).some((r) => roleKey(r) === roleKey(role)));
    for (const role of missing) asked.add(roleKey(role));
    return missing;
  }

  private failed(projectId: string, output: string): Login {
    this.d.evidence.loginFailed(projectId, output);
    return { reason: m.srv_roadmap_login_create_failed({ reason: output.split('\n').filter(Boolean).slice(-1)[0] ?? m.srv_roadmap_login_command_failed() }) };
  }

  private stored(projectId: string): Recipe | null {
    const recipe = this.d.evidence.loginRecipe(projectId);
    return recipe ? { createCommand: recipe.createCommand, loginSteps: recipe.loginSteps, ...(recipe.beforeStart ? { beforeStart: true as const } : {}), ...(recipe.roles?.length ? { roles: recipe.roles } : {}) } : null;
  }

  /** Makes a user in the running app with this run's values: the login when it worked, else the masked output. */
  private async make(recipe: Recipe, input: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; run?: typeof runProcess }): Promise<Extract<Login, { before: BrowserStep[] }> | { output: string }> {
    if (!recipe.roles?.length) {
      const run = await this.runCommand(recipe, input);
      return 'output' in run ? run : run.login;
    }
    // One user per role; the first role is the sign-in of a check that names none.
    const roles: Record<string, BrowserStep[]> = {};
    const mask: string[] = [];
    let first: Extract<Login, { before: BrowserStep[] }> | null = null;
    for (const role of recipe.roles) {
      const run = await this.runCommand(recipe, input, role);
      if ('output' in run) return { output: masked(run.output, mask) };
      roles[role] = run.login.before;
      mask.push(...run.login.mask);
      first ??= run.login;
    }
    return { ...first!, mask, roles };
  }

  /** Prints the settings that hold this run's sign-in: them and the login when it worked, else the masked output. */
  private async settings(recipe: Recipe, input: { cwd: string; signal: AbortSignal }): Promise<EarlyLogin | { output: string }> {
    const run = await this.runCommand(recipe, { ...input, env: process.env });
    if ('output' in run) return run;
    const settings = settingsOf(run.stdout);
    if ('refused' in settings) return { output: `${masked(run.stdout.trim().split('\n').slice(-20).join('\n'), run.login.mask)}\n${settings.refused}`.trim() };
    // A short value (a flag, a number) would mask ordinary text everywhere; the secret ones are long.
    const mask = [...run.login.mask, ...Object.values(settings).filter((value) => value.length >= 8)];
    return { env: settings, login: { ...run.login, mask } };
  }

  /** Runs the recipe's command with new values; its output and the login with them, or the masked output of its failure. */
  private async runCommand(recipe: Recipe, input: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; run?: typeof runProcess }, role?: string): Promise<{ stdout: string; login: Extract<Login, { before: BrowserStep[] }> } | { output: string }> {
    const values = { email: `orqestria-check-${randomBytes(4).toString('hex')}@example.test`, password: randomBytes(12).toString('base64url'), ...(role ? { role } : {}) };
    const mask = [values.email, values.password];
    const [bin, ...args] = recipe.createCommand.map((part) => fill(part, values));
    const result = await (input.run ?? this.d.run)(bin!, args, { cwd: input.cwd, env: input.env, timeoutMs: COMMAND_TIMEOUT_MS, signal: input.signal });
    if (result.exitCode !== 0 || result.timedOut) {
      const output = masked(`${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-30).join('\n'), mask) || (result.timedOut ? m.srv_roadmap_login_command_timeout() : m.srv_roadmap_login_command_unavailable({ command: bin! }));
      return { output };
    }
    const before = recipe.loginSteps.map((step) => JSON.parse(fill(JSON.stringify(step), values)) as BrowserStep);
    const named = JSON.stringify(recipe).includes('{{email}}');
    return { stdout: result.stdout, login: { before, mask, values: { password: values.password, ...(named ? { email: values.email } : {}) } } };
  }

  /** Asks the agent for a recipe from the code in `cwd` (or a corrected one, given the masked output of the failed one) and keeps it; `none`: why there is none. */
  private async write(project: Project, failedOutput: string | null, { cwd, signal }: { cwd: string; signal: AbortSignal }, neededRoles: string[] = []): Promise<Recipe | { none: string }> {
    const old = this.stored(project.id);
    const prompt = [
      `Checks of the software project "${project.name}" need a signed-in user. Write how the runtime makes a test sign-in and logs in with it. Read the repository in the current folder (read-only: change nothing) to find where the app keeps its sign-ins and how its login page works.`,
      'Users in its database (a factory, a seeder, an artisan or a CLI command, an SQL insert): the command makes one after the app started, against a copy of the database made for the check run, never the person\'s own. An app that keeps its data in files of its own folder runs in a copy of that folder: there the command writes only inside the folder and reaches no network, and the app is running, so it may hold a lock on its data.',
      'A sign-in kept in its settings (a password, or its hash, in .env or an environment variable): add "beforeStart": true. The command runs before the app starts, writes nothing, and prints only the KEY=VALUE lines of the settings that make the password work (the hash the app checks it against, for example); the runtime gives them to that start alone.',
      'The command runs in the project folder, without a shell. Put {{password}} where the password goes, and {{email}} where a user name or an e-mail goes when the sign-in has one; the runtime makes new values for each run. The login steps use the same placeholders.',
      'Answer with one JSON object only, in a ```json block, for example:',
      '{"createCommand": ["php", "artisan", "tinker", "--execute=App\\\\Models\\\\User::factory()->create([\'email\' => \'{{email}}\', \'password\' => bcrypt(\'{{password}}\')]);"], "loginSteps": [{"goto": "/login"}, {"fill": "Email", "value": "{{email}}"}, {"fill": "Password", "value": "{{password}}"}, {"click": "Log in"}, {"expectUrl": "/dashboard"}]}',
      '{"beforeStart": true, "createCommand": ["node", "scripts/hash-password.js", "{{password}}"], "loginSteps": [{"goto": "/admin"}, {"fill": "Password", "value": "{{password}}"}, {"click": "Sign in"}, {"expectUrl": "/admin/today"}]}',
      'When the app has several kinds of signed-in user who see different pages (roles, permissions, user types), add "roles": the names its own code uses for them, the most privileged first, at most 6, and put {{role}} in the command where the role goes: the runtime makes one user per role. Leave "roles" out when every signed-in user sees the same.',
      ...(neededRoles.length ? [`Checks need a signed-in user of these kinds: ${neededRoles.join(', ')}. Make a user of each that the app has, under the name its code uses${old ? `; the current recipe makes none of them:\n${JSON.stringify(old)}` : ''}.`] : []),
      ...(failedOutput && old ? [`The recipe below failed; correct it.\n${JSON.stringify(old)}\nIts output:\n${failedOutput}`] : []),
    ].join('\n\n');
    const pass = await readOnlyPass(this.d.agent, { cwd, prompt, timeoutMs: AGENT_TIMEOUT_MS, signal });
    if ('error' in pass) return { none: m.srv_roadmap_login_author_failed() };
    const recipe = parseRecipe(pass.answer);
    if (!recipe) return { none: m.srv_roadmap_login_no_recipe() };
    this.d.evidence.saveLoginRecipe(project.id, recipe, 'agent');
    return recipe;
  }
}

/** A check's log and reason with the run's values masked, whatever the runner did. */
export function maskOutcome<T extends { log: string[]; reason: string | null }>(outcome: T, mask: string[]): T {
  if (!mask.length) return outcome;
  return { ...outcome, log: outcome.log.map((line) => masked(line, mask)), reason: outcome.reason === null ? null : masked(outcome.reason, mask) };
}
