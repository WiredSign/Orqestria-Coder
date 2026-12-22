import { redact } from '@orqestria/providers';
import { maskKeys } from '../execution/backend.ts';
import { detectRecipe } from '../launch/detect.ts';
import { resolveRecipe, RECIPE_FILE, RECIPE_FORMAT_FOR_AGENTS } from '../launch/recipe.ts';
import type { Project } from '../projects.ts';
import { data } from './prompts.ts';

/** Callers supply a host-produced artifact, or verify its run/attempt/event provenance before use.
 * The result identity stays separate from changing artifact IDs so unchanged failures remain comparable.
 */
export function verificationContext(input: {
  check: 'tests' | 'preview' | 'roadmap'; outcome: string; runId: string; attemptId: string;
  artifactId: string; contentHash: string; report: string; project: Project; dir: string;
}): { evidence: string; prompt: string } {
  let resolved: ReturnType<typeof resolveRecipe> = null;
  try { resolved = resolveRecipe({ dir: input.dir, settings: input.project.settings, defaultBranchFile: null, detect: detectRecipe }); } catch { /* Never quote raw invalid configuration. The lead can inspect and repair it. */ }
  const recipe = resolved?.recipe;
  const safe = (text: string) => redact(maskKeys(text, Object.values(recipe?.env ?? {})));
  const argv = (tokens: string[]) => tokens.slice(0, 12).map(token => safe(token).slice(0, 100));
  const sanitized = safe(input.report);
  const truncated = sanitized.length > 6000;
  const report = truncated ? `${sanitized.slice(0, 1000)}\n[report middle omitted]\n${sanitized.slice(-5000)}` : sanitized;
  const context = {
    verification: { check: input.check, outcome: input.outcome, runId: input.runId, attemptId: input.attemptId,
      artifactId: input.artifactId, contentHash: input.contentHash, truncated, report },
    launch: { file: RECIPE_FILE, recipeFormat: RECIPE_FORMAT_FOR_AGENTS,
      ...(recipe ? { source: resolved!.source, envKeys: Object.keys(recipe.env).slice(0, 50), omittedEnvKeys: Math.max(0, Object.keys(recipe.env).length - 50),
        steps: recipe.steps.slice(0, 6).map(step => ({ id: step.id, run: argv(step.run), ...(step.when ? { when: safe(step.when) } : {}) })),
        services: recipe.services.slice(0, 3).map(service => ({ id: service.id, run: argv(service.run), kind: service.kind })),
        ...(recipe.database ? { database: { connection: recipe.database.connection, taskStrategy: recipe.database.taskStrategy ?? 'copy', migrations: safe(recipe.database.migrations), ...(recipe.database.path ? { path: safe(recipe.database.path) } : {}) } } : {}),
        omittedSteps: Math.max(0, recipe.steps.length - 6), omittedServices: Math.max(0, recipe.services.length - 3),
      } : {}),
    },
  };
  return { evidence: report, prompt: [data('CURRENT HOST VERIFICATION', JSON.stringify(context)),
    'The host report is the actual failed check; earlier model advice is only a proposal, not evidence that the check passed. Repair its cause and rerun the original required verification. A missing local prerequisite (for example a generated asset, configuration input or new isolated test database) can be repair_current when its reproducible initialization preserves the original outcome, checks and permissions. This is not automatically a change of method or an owner decision. The implementation lead can repair the task-owned launch recipe and initialization code using the supported recipe format, then use prepare_environment, try_launch and launch_status where available. Diagnosis stays read-only. Never substitute an in-memory or mock result for the required running app, waive verification, write to the shared environment, or overwrite, reset or delete existing data; those permissions are not granted by this context.',
  ].join('\n\n') };
}
