/**
 * The words for everything the Publish server sends as a code: error reasons and their causes, plan
 * notices, verification checks, compatibility and recommendation codes, summary codes, cost lines,
 * resource changes, steps, states and phases. The server (packages/server/src/publish) sends only
 * typed codes; app/publish/texts.ts gives each a text in the page's language and, for a failure, one
 * next action.
 *
 * The code lists below are copied from the server as built (the UI does not import the server
 * package): types.ts for the unions, adapters/vercel.ts and engine.ts and service/*.ts for the
 * notices, causes and step keys, verify.ts for the checks, analysis/compat.ts and
 * analysis/detect.ts for the compatibility, recommendation and summary codes. When the server grows
 * a code, add it here: this file is the checklist that every code has a text in all three languages.
 */
import { m } from '@orqestria/i18n';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachStateText,
  bindingStateText,
  blockerAction,
  cardStateText,
  checkText,
  compatText,
  compatTexts,
  costText,
  dnsStateText,
  domainRunStateText,
  downtimeText,
  effectText,
  fieldText,
  httpsProblemText,
  migrationText,
  noticeText,
  paidText,
  phaseText,
  providerName,
  reasonText,
  recommendationText,
  resourceText,
  rollbackText,
  runStateText,
  stepStateText,
  stepTitle,
  summaryLines,
  summaryText,
  tlsStateText,
  type ActionKind,
  type Check,
  type SummaryCode,
} from '../app/publish/texts';
import type { AttachState, CostLine, DnsState, ErrorReason, Phase, ResourceChange, RunState, StepKind, StepState, TlsState } from '../app/publish/types';
import { aBinding } from './publishFixtures';
import dePublish from '../../i18n/messages/publish/de.json';

const LOCALES = ['en', 'hu', 'de'] as const;
type Locale = (typeof LOCALES)[number];
type Params = Record<string, string | number>;

const inLocale = <T>(locale: Locale, fn: () => T): T => {
  localStorage.setItem('orqestria.locale', locale);
  return fn();
};
afterEach(() => localStorage.clear());

/** What every text must be, whatever the code: words, in the page's language, with no code or key in them. */
function expectPlain(text: string, codes: readonly string[], where: string): void {
  expect(text.trim(), `${where}: empty`).not.toBe('');
  expect(text, `${where}: a message key`).not.toMatch(/publish_/);
  expect(text, `${where}: a placeholder`).not.toMatch(/[{}]|undefined|null|NaN|\[object/);
  // D19: the word for the feature is Publish / Közzététel / Veröffentlichen, never Deploy.
  expect(text, `${where}: the word Deploy`).not.toMatch(/deploy/i);
  for (const code of codes) {
    if (/[_.]/.test(code)) expect(text, `${where}: shows the code ${code}`).not.toContain(code);
  }
}

/** The params that are codes (a cause, a check, a reason), not data a text should show (a name, a host, a status). */
const codesOf = (params: Record<string, unknown> = {}): string[] =>
  ['cause', 'check', 'reason', 'signature'].flatMap((key) => (typeof params[key] === 'string' ? [params[key]] : []));

// ------------------------------------------------------------------ the codes the server sends

/** packages/server/src/publish/types.ts ErrorReason. */
const ERROR_REASONS = [
  'login_expired', 'not_signed_in', 'permission_denied', 'network', 'provider_unavailable', 'rate_limited', 'build_failed',
  'health_check_failed', 'version_mismatch', 'plan_changed', 'plan_expired', 'quote_expired', 'price_increased', 'missing_secret',
  'tool_missing', 'name_taken', 'domain_in_other_account', 'subdomain_needs_project', 'invalid_domain', 'unknown',
] as const satisfies readonly ErrorReason[];

/** The reasons with the `params` the server gives them (adapters/vercel.ts, tools.ts, login.ts, engine.ts). Every reason appears at least once without. */
const REASON_CASES: Array<[ErrorReason, Params]> = [
  ...ERROR_REASONS.map((reason): [ErrorReason, Params] => [reason, {}]),
  ['login_expired', { cause: 'other_account' }],
  ['permission_denied', { cause: 'deployment_protection' }],
  ['permission_denied', { cause: 'payment_required' }],
  ['permission_denied', { plan: 'hobby' }],
  ['network', { cause: 'timeout' }],
  ['provider_unavailable', { cause: 'production_not_moved' }],
  ['build_failed', { cause: 'build_failed' }],
  ['build_failed', { cause: 'container_start_failed' }],
  ['health_check_failed', { check: 'status_ok', status: 500 }],
  ['health_check_failed', { check: 'status_ok', reason: 'timeout' }],
  ['health_check_failed', { check: 'status_ok', reason: 'network', errorCode: 'ECONNRESET' }],
  ['health_check_failed', { check: 'status_ok', reason: 'invalid_url' }],
  ['health_check_failed', { check: 'status_ok', status: 301, reason: 'too_many_redirects' }],
  ['health_check_failed', { check: 'text_found' }],
  ['health_check_failed', { check: 'not_error_page', reason: 'error_page', signature: 'vercel_login_page' }],
  ['health_check_failed', { check: 'not_error_page', reason: 'empty_body' }],
  ['health_check_failed', { check: 'redirected_elsewhere', host: 'example.org' }],
  ['health_check_failed', { check: 'unknown' }],
  ['health_check_failed', { cause: 'compensation_failed' }],
  ['version_mismatch', { source: 'body', name: 'data-deployment-id', expected: 'dpl_1', found: 'dpl_0' }],
  ['version_mismatch', { version: '44.0.0' }],
  ['plan_changed', { cause: 'project_missing' }],
  ['plan_changed', { cause: 'files_rollback_conflict' }],
  ['plan_changed', { cause: 'project_replaced' }],
  ['plan_changed', { cause: 'project_exists' }],
  ['plan_changed', { cause: 'vercel_needs_live_first' }],
  // The Vercel DNS apply: a record at a planned name changed since the plan (adapters/vercel.ts, set.problem).
  ['plan_changed', { cause: 'zone_changed', name: 'www' }],
  ['missing_secret', { name: 'API_KEY' }],
  ['unknown', { cause: 'cancelled' }],
  ['unknown', { cause: 'env_not_saved', name: 'API_KEY' }],
  ['unknown', { cause: 'project_not_created' }],
  ['unknown', { cause: 'no_deployment' }],
  ['unknown', { cause: 'deployment_missing' }],
  ['unknown', { cause: 'alias_not_moved' }],
  ['unknown', { cause: 'bypass_not_created' }],
  // The domain steps (adapters/vercel.ts, M2 Task 7): a Vercel record in the way, and what a step could not see done.
  ['unknown', { cause: 'system_record', name: 'www' }],
  ['unknown', { cause: 'mail_on_apex', domain: 'pelda.hu' }],
  ['unknown', { cause: 'mail_on_apex', domain: 'pelda.hu', alias: 'mail.pelda.hu' }],
  ['unknown', { cause: 'mail_on_apex', domain: 'pelda.hu', host: 'www.pelda.hu' }],
  ['unknown', { cause: 'domain_not_attached' }],
  ['unknown', { cause: 'redirect_not_saved' }],
  ['unknown', { cause: 'records_not_applied' }],
  ['unknown', { cause: 'domain_still_attached' }],
  // Causes the server sends that need no words of their own, and one the CLI's own JSON may carry.
  ['unknown', { cause: 'record_id' }],
  ['unknown', { cause: 'lookup_incomplete' }],
  ['unknown', { cause: 'whoami_unreadable' }],
  ['unknown', { cause: 'deployment_state', state: 'CANCELED' }],
  ['unknown', { cause: 'bad_input' }],
  ['unknown', { cause: 'unknown_step' }],
  ['unknown', { cause: 'no_team' }],
  ['unknown', { cause: 'project_missing' }],
  ['unknown', { cause: 'env_not_found' }],
];

/** The cause that changes the advice, and the plain reason it must differ from. */
const CAUSE_CHANGES_TEXT: Array<[ErrorReason, Params]> = [
  ['login_expired', { cause: 'other_account' }],
  ['permission_denied', { cause: 'deployment_protection' }],
  ['permission_denied', { cause: 'payment_required' }],
  ['permission_denied', { plan: 'hobby' }],
  ['network', { cause: 'timeout' }],
  ['provider_unavailable', { cause: 'production_not_moved' }],
  ['plan_changed', { cause: 'project_missing' }],
  ['plan_changed', { cause: 'project_replaced' }],
  ['plan_changed', { cause: 'project_exists' }],
  ['plan_changed', { cause: 'vercel_needs_live_first' }],
  ['unknown', { cause: 'cancelled' }],
  ['unknown', { cause: 'env_not_saved', name: 'API_KEY' }],
  ['unknown', { cause: 'project_not_created' }],
  ['unknown', { cause: 'no_deployment' }],
  ['unknown', { cause: 'alias_not_moved' }],
  ['unknown', { cause: 'bypass_not_created' }],
  ['plan_changed', { cause: 'zone_changed', name: 'www' }],
  ['unknown', { cause: 'system_record', name: 'www' }],
  ['unknown', { cause: 'mail_on_apex', domain: 'pelda.hu' }],
  ['unknown', { cause: 'mail_on_apex', domain: 'pelda.hu', alias: 'mail.pelda.hu' }],
  ['unknown', { cause: 'mail_on_apex', domain: 'pelda.hu', host: 'www.pelda.hu' }],
  ['unknown', { cause: 'domain_not_attached' }],
  ['unknown', { cause: 'redirect_not_saved' }],
  ['unknown', { cause: 'records_not_applied' }],
  ['unknown', { cause: 'domain_still_attached' }],
];

const ACTION_KINDS: readonly ActionKind[] = ['reconnect', 'retry', 'edit', 'details', 'fix_with_team'];

/**
 * Every PlanNotice `code` the server puts in a plan's warnings or blockers or in a draft's notices,
 * with the params it gives (engine.ts, adapters/vercel.ts, analysis/compat.ts analysisNotices,
 * service/drafts.ts, service/mcpGuard.ts).
 */
const NOTICES: Array<[string, Params | undefined]> = [
  ...['do_setup_required', 'do_docker_required', 'do_recipe_required', 'do_features_unsupported', 'do_environment_required', 'do_build_values_unsupported', 'do_database_required',
    'do_permission_denied', 'do_previous_release_missing', 'do_resource_mismatch', 'do_quote_unavailable', 'do_cost_changed', 'do_usage_charges', 'do_code_rollback_only'].map((code): [string, undefined] => [code, undefined]),
  ...['files_setup_required', 'files_static_only', 'files_build_recipe_required', 'files_build_values_unsupported', 'files_build_scope', 'files_partial_switch',
    'files_limited_rollback', 'files_previous_release_missing', 'files_permission_denied'].map((code): [string, undefined] => [code, undefined]),
  ['ssh_migration_maintenance_required', undefined], ['ssh_mysql_restore_tables', undefined],
  ...['ssh_setup_required', 'ssh_runner_version', 'ssh_os_unsupported', 'ssh_ports_occupied', 'ssh_previous_release_missing',
    'ssh_dockerfile_missing', 'ssh_port_required', 'ssh_http_test_only', 'ssh_live_domain_required', 'ssh_database_unsupported',
    'ssh_persistent_path_required', 'ssh_migration_invalid', 'ssh_code_rollback_only', 'ssh_operation_invalid', 'ssh_permission_denied', 'ssh_database_needs_attention', 'ssh_inspection_required', 'ssh_dns_manual', 'ssh_dns_address_unavailable'].map((code): [string, undefined] => [code, undefined]),
  ['uncommitted_changes', undefined],
  ['missing_secret', { name: 'API_KEY' }],
  ['no_start_command', undefined],
  ['health_path_missing', undefined],
  ['no_lockfile', undefined],
  ['runtime_unpinned', undefined],
  ['incompatible', { reason: 'needs_websockets' }],
  ['please_check', { reason: 'needs_server_process' }],
  ['vercel_project_name_missing', undefined],
  ['vercel_project_name_invalid', undefined],
  ['vercel_account_missing', undefined],
  ['vercel_signed_out', undefined],
  ['vercel_other_account', { name: 'someone' }],
  ['vercel_project_mismatch', { name: 'my-app' }],
  ['vercel_project_exists', { name: 'my-portfolio' }],
  ['stop_too_late', {}],
  ['stop_too_late_test', {}],
  ['stop_too_late_rollback', {}],
  ['stop_too_late_take_down', {}],
  // Taking a site offline (takeDown.ts): why not, and what the plan warns of.
  ['take_down_nothing_live', {}],
  ['take_down_unsupported', {}],
  ['take_down_with_live', {}],
  ['take_down_not_created', {}],
  ['take_down_permanent', {}],
  ['take_down_test_too', {}],
  ['take_down_domains', { names: 'pelda.hu, shop.example.com' }],
  ['take_down_address_answers', {}],
  ['plan_kind_unsupported', { kind: 'dns' }],
  ['provider_check_failed', { provider: 'vercel', reason: 'network' }],
  ['vercel_needs_live_first', undefined],
  ['provider_link_unknown', undefined],
  ['provider_deploys_on_push', { provider: 'Vercel' }],
  ['provider_deploys_on_push', { provider: 'Vercel', branch: 'main' }],
  ['vercel_invalid_env_name', { name: '1BAD' }],
  ['checked_through_provider', undefined],
  ['vercel_rollback_live_only', undefined],
  ['vercel_nothing_to_roll_back', undefined],
  ['analysis_failed', undefined],
  ['analysis_failed', { reason: 'no_commit' }],
  ['analysis_failed', { reason: 'unknown_commit' }],
  ['mcp_set_read_only', { servers: 'vercel' }],
  ['mcp_not_restricted', { servers: 'vercel, vercel-two' }],
  // A dns plan's blockers (adapters/vercel.ts dnsRefusal and the records plan, M2 Task 7).
  ['domain_binding_missing', undefined],
  ['domain_live_only', undefined],
  ['domain_detached', undefined],
  ['domain_publish_first', undefined],
  ['domain_invalid', undefined],
  ['domain_not_on_vercel_dns', undefined],
  ['domain_records_unknown', undefined],
  ['dns_protected_record', { type: 'CNAME', name: 'www' }],
  ['vercel_dns_system_record', { name: 'www' }],
  ['dns_zone_changed', { name: 'www' }],
  ['domain_redirect_apex_only', undefined],
  // The final review: a Vercel DNS zone this account cannot list (I2).
  ['vercel_dns_zone_unlisted', { zone: 'pelda.hu' }],
  // Mail delivered to the apex: the records plan would move it (I3).
  ['mail_on_apex', { domain: 'pelda.hu' }],
  ['mail_on_apex', { domain: 'pelda.hu', alias: 'mail.pelda.hu' }],
  ['mail_on_apex', { domain: 'pelda.hu', host: 'www.pelda.hu' }],
  ['mail_on_apex', { domain: 'pelda.hu', host: 'www.pelda.hu', alias: 'mail.pelda.hu' }],
];

/** domains/checks.ts HttpsProblem: why an address's HTTPS does not work (yet); `bad_status` with the status. */
const HTTPS_PROBLEMS: Array<[string, Params]> = [
  ['no_certificate', {}], ['name_mismatch', {}], ['expired', {}], ['not_reachable', {}], ['bad_status', { status: 502 }], ['bad_status', {}],
];

/** analysis/compat.ts: the requirements a host can fail to meet (Option.disabled.code, the reason of incompatible and please_check), and `not_yet_available` (wizard.ts). */
const COMPAT_CODES = [
  'needs_server_process', 'unsupported_runtime', 'needs_persistent_disk', 'needs_background_worker', 'needs_cron', 'needs_websockets',
  'no_git_remote', 'not_yet_available',
] as const;
/** The ones a guessed or soft requirement can bring as a please_check (analysis/compat.ts unmetRequirements). */
const MAYBE_CODES = ['needs_server_process', 'unsupported_runtime', 'needs_persistent_disk', 'needs_background_worker', 'needs_cron', 'needs_websockets'] as const;
/** analysis/compat.ts RecommendationReason (Option.recommended.code). */
const RECOMMENDATION_REASONS = [
  'static_site', 'supported_framework', 'needs_server_process', 'needs_background_worker', 'needs_cron', 'needs_database', 'php_app',
  'needs_persistent_disk', 'no_git_remote', 'plain_file_site', 'general_purpose',
] as const;

/** verify.ts and adapters/vercel.ts: the codes of VerificationResult.checks, with the params they carry. */
const CHECKS: Check[] = [
  ...['files_public_index', 'files_public_release'].flatMap((code): Check[] => [{ code, ok: true }, { code, ok: false }]),
  ...['do_owned_deployment', 'do_https'].flatMap((code): Check[] => [{ code, ok: true }, { code, ok: false }]),
  ...['docker', 'compose', 'space', 'ports', 'https_required', 'ssh_release_healthy'].flatMap((code): Check[] => [{ code, ok: true }, { code, ok: false }]),
  { code: 'status_ok', ok: true, params: { status: 200 } },
  { code: 'status_ok', ok: false, params: { status: 500 } },
  { code: 'status_ok', ok: false, params: { reason: 'invalid_url' } },
  { code: 'status_ok', ok: false, params: { reason: 'timeout' } },
  { code: 'status_ok', ok: false, params: { reason: 'network', errorCode: 'ECONNRESET' } },
  { code: 'status_ok', ok: false, params: { status: 302, reason: 'too_many_redirects' } },
  { code: 'status_ok', ok: false },
  { code: 'text_found', ok: true },
  { code: 'text_found', ok: false },
  { code: 'text_found', ok: false, params: { limitBytes: 1048576 } },
  { code: 'version_matches', ok: true, params: { source: 'body', name: 'data-deployment-id', expected: 'dpl_1' } },
  { code: 'version_matches', ok: false, params: { source: 'body', name: 'data-deployment-id', expected: 'dpl_1', found: 'dpl_0' } },
  { code: 'version_matches', ok: false, params: { source: 'body', name: 'data-deployment-id', expected: 'dpl_1', limitBytes: 1048576 } },
  { code: 'version_unchecked', ok: true },
  { code: 'not_error_page', ok: true },
  { code: 'not_error_page', ok: false, params: { reason: 'error_page', signature: 'DEPLOYMENT_NOT_FOUND' } },
  { code: 'not_error_page', ok: false, params: { reason: 'error_page', signature: 'vercel_login_page' } },
  { code: 'not_error_page', ok: false, params: { reason: 'empty_body' } },
  { code: 'redirected_elsewhere', ok: false, params: { host: 'vercel.com' } },
  { code: 'health_path_missing', ok: true },
  { code: 'checked_through_provider', ok: true },
  { code: 'checked_through_provider', ok: false },
  { code: 'checked_through_provider', ok: false, params: { reason: 'network' } },
];

/** analysis/types.ts ProjectAnalysis.runtime and .database.kind. */
const RUNTIMES = ['static', 'node', 'php', 'python', 'other'] as const;
const DATABASE_KINDS = ['postgres', 'mysql', 'sqlite', 'other'] as const;
/** analysis/detect.ts summaryCodes: `app_<runtime>` for every runtime, with and without a framework and the guess mark. */
const SUMMARY_CODES: SummaryCode[] = [
  { code: 'choose_package', params: { count: '3' } },
  { code: 'app_unknown' },
  ...RUNTIMES.flatMap((runtime): SummaryCode[] => [
    { code: `app_${runtime}` },
    { code: `app_${runtime}`, params: { framework: 'next' } },
    { code: `app_${runtime}`, params: { framework: 'next', certainty: 'guess' } },
  ]),
  { code: 'needs_server_process' },
  { code: 'needs_server_process', params: { certainty: 'guess' } },
  ...DATABASE_KINDS.map((kind): SummaryCode => ({ code: 'needs_database', params: { kind } })),
  { code: 'needs_database', params: { kind: 'postgres', certainty: 'guess' } },
  { code: 'needs_file_storage' },
  { code: 'needs_background_worker' },
  { code: 'needs_cron' },
  { code: 'uses_websockets' },
  { code: 'not_found', params: { field: 'start' } },
  { code: 'not_found', params: { field: 'output_dir' } },
];
/** analysis/detect.ts FRAMEWORKS ids: the product names are the same in every language. */
const FRAMEWORK_IDS = [
  'next', 'nuxt', 'astro', 'sveltekit', 'remix', 'laravel', 'symfony', 'wordpress', 'django', 'flask', 'fastapi', 'rails', 'gatsby',
  'docusaurus', 'eleventy', 'angular', 'cra', 'vue-cli', 'vite', 'nestjs', 'fastify', 'hono', 'express',
] as const;

/** The product name each framework id is shown as. */
const FRAMEWORK_NAMES: Record<(typeof FRAMEWORK_IDS)[number], string> = {
  next: 'Next.js', nuxt: 'Nuxt', astro: 'Astro', sveltekit: 'SvelteKit', remix: 'Remix', laravel: 'Laravel', symfony: 'Symfony',
  wordpress: 'WordPress', django: 'Django', flask: 'Flask', fastapi: 'FastAPI', rails: 'Ruby on Rails', gatsby: 'Gatsby',
  docusaurus: 'Docusaurus', eleventy: 'Eleventy', angular: 'Angular', cra: 'Create React App', 'vue-cli': 'Vue CLI', vite: 'Vite',
  nestjs: 'NestJS', fastify: 'Fastify', hono: 'Hono', express: 'Express',
};

/** adapters/vercel.ts costOf: the items of a plan's cost lines. */
const COST_LINES: CostLine[] = [
  { kind: 'fixed', item: 'do_app', amount: 5, currency: 'USD', period: 'month', source: 'DigitalOcean', fetchedAt: '2026-10-25T10:00:00Z' },
  { kind: 'fixed', item: 'do_registry', amount: 5, currency: 'USD', period: 'month', source: 'DigitalOcean', fetchedAt: '2026-10-25T10:00:00Z' },
  { kind: 'billed_elsewhere', item: 'do_existing_database' },
  { kind: 'usage_based', item: 'do_usage' },
  { kind: 'billed_elsewhere', item: 'file_hosting' },
  { kind: 'billed_elsewhere', item: 'ssh_server' },
  { kind: 'usage_based', item: 'vercel_usage' },
  { kind: 'billed_elsewhere', item: 'vercel_pro' },
  { kind: 'billed_elsewhere', item: 'server' },
  { kind: 'unknown', item: 'vercel_usage' },
  { kind: 'fixed', item: 'domain', amount: 12, currency: 'USD', period: 'year', source: 'Registrar', fetchedAt: '2026-10-21T10:30:00.000Z' },
  { kind: 'fixed', item: 'database', amount: 15.5, currency: 'EUR', period: 'month', source: 'doctl', fetchedAt: '2026-10-21T10:30:00.000Z' },
  { kind: 'fixed', item: 'setup', amount: 5, currency: 'EUR', period: 'once', source: 'Registrar', fetchedAt: '2026-10-21T10:30:00.000Z' },
];

/** adapters/vercel.ts planned resource changes (ResourceChange.item). */
const RESOURCE_CHANGES: ResourceChange[] = [
  { action: 'create', item: 'do_app', name: 'my-app', paid: true },
  { action: 'change', item: 'do_app', name: 'my-app', paid: true },
  { action: 'create', item: 'do_registry', name: 'my-storage', paid: false },
  { action: 'create', item: 'do_database', name: 'db', paid: true },
  { action: 'change', item: 'do_database', name: 'existing-db', paid: true },
  { action: 'change', item: 'file_hosting', name: 'example.com:/public_html', paid: false },
  { action: 'change', item: 'ssh_persistent_storage', name: 'storage/app', paid: false },
  { action: 'create', item: 'ssh_database', name: 'postgres', paid: false },
  { action: 'change', item: 'ssh_database', name: 'mysql', paid: false },
  { action: 'change', item: 'ssh_runtime', name: 'example.com', paid: false },
  { action: 'create', item: 'ssh_application', name: 'example.com', paid: false },
  { action: 'remove', item: 'ssh_application', name: 'example.com', paid: false },
  { action: 'remove', item: 'vercel_project', name: 'my-app', paid: false },
  { action: 'remove', item: 'ssh_operation', name: 'db.delete', paid: false },
  { action: 'create', item: 'vercel_project', name: 'my-app', paid: false },
  { action: 'change', item: 'vercel_env', name: 'API_KEY', paid: false },
  { action: 'create', item: 'vercel_deployment', name: 'my-app', paid: false },
  { action: 'change', item: 'vercel_alias', name: 'my-app-test-me.vercel.app', paid: false },
  { action: 'create', item: 'vercel_protection_bypass', name: 'my-app', paid: false },
  { action: 'change', item: 'vercel_production', name: 'dpl_123', paid: false },
  { action: 'create', item: 'vercel_domain', name: 'pelda.hu', paid: false },
  { action: 'remove', item: 'vercel_domain', name: 'pelda.hu', paid: false },
  { action: 'change', item: 'vercel_domain_redirect', name: 'www.pelda.hu', paid: false },
  { action: 'change', item: 'vercel_domain_redirect_waiting', name: 'pelda.hu', paid: false },
  { action: 'create', item: 'something_new', name: 'x', paid: true },
  { action: 'change', item: 'something_new', name: 'x', paid: false },
  { action: 'remove', item: 'something_new', name: 'x', paid: false },
];

const PHASES: Phase[] = ['project', 'hosting', 'connect', 'domain', 'review', 'publish'];
const RUN_STATES: RunState[] = ['running', 'verifying', 'needs_decision', 'succeeded', 'partially_succeeded', 'failed', 'cancel_requested', 'cancelled', 'rolling_back', 'rolled_back'];
const STEP_STATES: StepState[] = ['pending', 'running', 'waiting_user', 'waiting_provider', 'succeeded', 'failed', 'skipped', 'outcome_unknown'];
const CARD_STATES = ['live', 'updating', 'needs_attention', 'offline', 'ready', 'not_set_up'] as const;
const STEP_KINDS: StepKind[] = ['preflight', 'build', 'prepare_resources', 'backup', 'upload', 'push', 'settings', 'migrate', 'release', 'verify_app', 'domain_dns', 'verify_https'];
/** adapters/vercel.ts STEP. */
const VERCEL_STEP_KEYS = [
  'vercel.preflight', 'vercel.project', 'vercel.env', 'vercel.bypass', 'vercel.upload', 'vercel.release', 'vercel.alias', 'vercel.rollback', 'vercel.verify',
  'vercel.domain_add', 'vercel.domain_redirect', 'vercel.domain_records', 'vercel.dns_apply', 'vercel.domain_detach', 'vercel.take_down',
] as const;
const FILE_STEP_KEYS = ['files.build', 'files.backup', 'files.upload', 'files.release', 'files.verify', 'files.rollback'] as const;
const DO_STEP_KEYS = ['do.build', 'do.registry', 'do.push', 'do.create', 'do.create_db', 'do.update', 'do.update_db', 'do.update_create_db', 'do.verify', 'do.rollback'] as const;

// ------------------------------------------------------------------ errors

describe('reasonText', () => {
  it('every ErrorReason has a text and an action, in every language', () => {
    for (const [reason, params] of REASON_CASES) {
      for (const locale of LOCALES) {
        const said = inLocale(locale, () => reasonText(reason, params));
        const where = `${locale} ${reason} ${JSON.stringify(params)}`;
        expectPlain(said.text, [reason, ...codesOf(params)], where);
        expectPlain(said.action.label, [reason], `${where} (action)`);
        expect(ACTION_KINDS, where).toContain(said.action.kind);
      }
    }
  });

  it('says the connection expired, with Sign In Again (Ruling 94)', () => {
    expect(inLocale('en', () => reasonText('login_expired'))).toEqual({ text: 'The connection has expired.', action: { label: 'Sign In Again', kind: 'reconnect' } });
    expect(inLocale('hu', () => reasonText('login_expired'))).toEqual({ text: 'A kapcsolat lejárt.', action: { label: 'Jelentkezz be újra', kind: 'reconnect' } });
    expect(inLocale('de', () => reasonText('login_expired')).action).toEqual({ label: 'Erneut anmelden', kind: 'reconnect' });
    expect(inLocale('en', () => reasonText('login_expired', { cause: 'other_account' })).action.label).toBe('Sign In Again');
    expect(inLocale('en', () => reasonText('missing_secret', { name: 'API_KEY' })).action).toEqual({ label: 'Add Value', kind: 'edit' });
  });

  it('a cause that changes the advice changes the text', () => {
    for (const locale of LOCALES) {
      for (const [reason, params] of CAUSE_CHANGES_TEXT) {
        const plain = inLocale(locale, () => reasonText(reason));
        const specific = inLocale(locale, () => reasonText(reason, params));
        expect(specific.text, `${locale} ${reason} ${JSON.stringify(params)}`).not.toBe(plain.text);
      }
    }
  });

  it('says what Vercel protection means and how to go on', () => {
    const said = inLocale('en', () => reasonText('permission_denied', { cause: 'deployment_protection' }));
    expect(said.text).toContain("Vercel's protection");
    expect(said.text).toContain('cannot check it');
    expect(said.action).toEqual({ label: 'Check Again', kind: 'retry' });
  });

  it('says what the Hobby plan limits (going back to that version) and what to do', () => {
    const said = inLocale('en', () => reasonText('permission_denied', { plan: 'hobby' }));
    expect(said.text).toContain('available on Vercel Pro');
    // What is limited: going back to this version; on Hobby only the one right before the current one.
    expect(said.text).toContain('Going back to this version');
    expect(said.text).toContain('right before the current one');
    // What to do: upgrade, or publish that version again.
    expect(said.text).toContain('Upgrade');
    expect(said.text).toContain('publish that version again');
    // The ordinary refusal does not talk about plans.
    expect(inLocale('en', () => reasonText('permission_denied')).text).not.toContain('Vercel Pro');
  });

  it('says the build finished but the address does not point to it yet', () => {
    const said = inLocale('en', () => reasonText('provider_unavailable', { cause: 'production_not_moved' }));
    expect(said.text).toContain('Vercel finished the build, but your address does not point to the new version yet');
    expect(inLocale('en', () => reasonText('provider_unavailable')).text).not.toContain('Vercel');
  });

  it('puts the failing check after a failed health check', () => {
    const said = inLocale('en', () => reasonText('health_check_failed', { check: 'status_ok', status: 500 }));
    expect(said.text).toContain('The health check after publishing failed.');
    expect(said.text).toContain('status 500');
    // A check it has no words for adds nothing, and never shows its code.
    const unknown = inLocale('en', () => reasonText('health_check_failed', { check: 'from_the_future', status: 500 }));
    expect(unknown.text).toBe('The health check after publishing failed.');
  });

  it('tells a stale address from a command-line tool that is too old, though both are version_mismatch', () => {
    const address = inLocale('en', () => reasonText('version_mismatch', { expected: 'dpl_1', found: 'dpl_0' }));
    const tool = inLocale('en', () => reasonText('version_mismatch', { version: '44.0.0' }));
    expect(address.text).toContain('older version');
    expect(tool.text).toContain('44.0.0');
    expect(tool.text).toContain('command-line tool');
  });

  it('names the missing value when the server does', () => {
    expect(inLocale('en', () => reasonText('missing_secret', { name: 'API_KEY' })).text).toBe('The value API_KEY is missing.');
    expect(inLocale('en', () => reasonText('missing_secret')).text).toBe('A value your app needs is missing.');
  });

  it('an unknown reason or cause never shows the raw code', () => {
    for (const locale of LOCALES) {
      const reason = inLocale(locale, () => reasonText('from_the_future' as ErrorReason, { cause: 'lookup_incomplete' }));
      const known = inLocale(locale, () => reasonText('unknown'));
      expect(reason.text, locale).toBe(known.text);
      expect(reason.text, locale).not.toMatch(/from_the_future|lookup_incomplete|undefined/);
      const odd = inLocale(locale, () => reasonText('unknown', { cause: 'constructor' }));
      expect(odd.text, locale).toBe(known.text);
      expect(inLocale(locale, () => reasonText('toString' as ErrorReason)).text, locale).toBe(known.text);
    }
  });

  it('offers eleven action labels in Title Case; of those that open the wizard, the two that leave the question open end with an ellipsis', () => {
    const labels = new Set<string>();
    for (const [reason, params] of REASON_CASES) labels.add(inLocale('en', () => reasonText(reason, params)).action.label);
    // Show the Records (M2) opens the domain's own records, as Add Value opens the one value: no ellipsis.
    expect([...labels].sort()).toEqual([
      'Add Value', 'Check Again', 'Connect Again', 'Continue Setup', 'Edit Setup…', 'Fix It with the Team', 'Review the Plan…', 'Show Details', 'Show the Records', 'Sign In Again', 'Try Again',
    ]);
  });
});

describe('blockerAction (Ruling 94)', () => {
  it('a missing value is Add Value and a sign-in problem Sign In Again, both into the setup, in every language', () => {
    for (const locale of LOCALES) {
      const add = inLocale(locale, () => blockerAction('missing_secret', { name: 'API_KEY' }));
      expect(add, locale).toEqual(inLocale(locale, () => reasonText('missing_secret', { name: 'API_KEY' }).action));
      expect(add?.kind).toBe('edit');
      for (const code of ['vercel_signed_out', 'vercel_other_account']) {
        expect(inLocale(locale, () => blockerAction(code, { name: 'someone' })), `${locale} ${code}`).toEqual(inLocale(locale, () => reasonText('login_expired').action));
      }
    }
    expect(inLocale('en', () => blockerAction('missing_secret'))?.label).toBe('Add Value');
    expect(inLocale('en', () => blockerAction('vercel_signed_out'))?.label).toBe('Sign In Again');
  });

  it('every other blocker gets the action its kind maps to, or none, and never a text with a code in it', () => {
    for (const [code, params] of NOTICES) {
      for (const locale of LOCALES) {
        const action = inLocale(locale, () => blockerAction(code, params));
        if (action === null) continue;
        expectPlain(action.label, [code, ...codesOf(params)], `${locale} ${code}`);
        expect(['reconnect', 'edit', 'retry', 'fix_with_team'], `${locale} ${code}`).toContain(action.kind);
      }
    }
    expect(blockerAction('provider_check_failed', { provider: 'vercel', reason: 'login_expired' })?.kind).toBe('reconnect');
    expect(blockerAction('provider_check_failed', { provider: 'vercel', reason: 'network' })?.kind).toBe('retry');
    expect(blockerAction('provider_check_failed', { provider: 'vercel', reason: 'unknown' })).toBeNull();
    for (const code of ['incompatible', 'vercel_needs_live_first', 'vercel_invalid_env_name', 'from_the_future', 'constructor']) expect(blockerAction(code), code).toBeNull();
  });

  it('a records plan Orqestria cannot run on Vercel DNS offers the guide: Show the Records, into the domain’s setup (I2)', () => {
    for (const [code, params] of [['vercel_dns_zone_unlisted', { zone: 'pelda.hu' }], ['vercel_dns_system_record', { name: '@' }], ['domain_not_on_vercel_dns', {}]] as const) {
      for (const locale of LOCALES) {
        expect(inLocale(locale, () => blockerAction(code, params)), `${locale} ${code}`).toEqual({ label: inLocale(locale, () => m.publish_action_show_records()), kind: 'edit' });
      }
    }
  });
});

// ------------------------------------------------------------------ plan notices

describe('the mail text of a plan that would move the apex (Ruling 25)', () => {
  it('asks the host to give an alias of the apex an address of its own, not to point the MX at it', () => {
    const alias = inLocale('en', () => noticeText('mail_on_apex', { domain: 'pelda.hu', alias: 'mail.pelda.hu' }));
    expect(alias).toBe('Your email for pelda.hu is delivered to mail.pelda.hu, which is an alias of pelda.hu. Moving pelda.hu to Vercel would stop your email. Ask your host to give mail.pelda.hu an address of its own (an A record with the address pelda.hu has now) first, then check again.');
    expect(alias).not.toContain('point the MX record');
    // Mail delivered to the apex itself keeps Ruling 20b's words.
    expect(inLocale('en', () => noticeText('mail_on_apex', { domain: 'pelda.hu' }))).toContain('point the MX record to a mail server name');
    for (const locale of LOCALES) {
      expect(inLocale(locale, () => noticeText('mail_on_apex', { domain: 'pelda.hu', alias: 'mail.pelda.hu' })), locale).not.toBe(inLocale(locale, () => noticeText('mail_on_apex', { domain: 'pelda.hu' })));
      const reason = inLocale(locale, () => reasonText('unknown', { cause: 'mail_on_apex', domain: 'pelda.hu', alias: 'mail.pelda.hu' }).text);
      expect(reason, locale).toContain('mail.pelda.hu');
    }
  });
});

describe('the mail text of a plan that would move a name other than the apex (Ruling 25)', () => {
  it('names the host that would move, and the alias when the mail reaches it only through one', () => {
    const host = inLocale('en', () => noticeText('mail_on_apex', { domain: 'pelda.hu', host: 'www.pelda.hu' }));
    expect(host).toBe('Your email for pelda.hu is delivered to www.pelda.hu itself. Moving www.pelda.hu to Vercel would stop your email. Ask your host to point the MX record to a different mail server name first, then check again.');
    const alias = inLocale('en', () => noticeText('mail_on_apex', { domain: 'pelda.hu', host: 'www.pelda.hu', alias: 'mail.pelda.hu' }));
    expect(alias).toBe('Your email for pelda.hu is delivered to mail.pelda.hu, which is an alias of www.pelda.hu. Moving www.pelda.hu to Vercel would stop your email. Ask your host to give mail.pelda.hu an address of its own (an A record with the address www.pelda.hu has now) first, then check again.');
    for (const locale of LOCALES) {
      const texts = new Set([
        inLocale(locale, () => noticeText('mail_on_apex', { domain: 'pelda.hu' })),
        inLocale(locale, () => noticeText('mail_on_apex', { domain: 'pelda.hu', host: 'www.pelda.hu' })),
        inLocale(locale, () => noticeText('mail_on_apex', { domain: 'pelda.hu', alias: 'mail.pelda.hu' })),
      ]);
      expect(texts.size, locale).toBe(3);
    }
  });
});

describe('noticeText', () => {
  it('every plan notice the server sends has a text, in every language', () => {
    for (const [code, params] of NOTICES) {
      for (const locale of LOCALES) {
        const text = inLocale(locale, () => noticeText(code, params));
        expectPlain(text, [code, ...codesOf(params)], `${locale} ${code}`);
      }
    }
  });

  it('every notice the server sends has a text of its own, not the generic one (Ruling 88)', () => {
    for (const locale of LOCALES) {
      const generic = inLocale(locale, () => noticeText('from_the_future'));
      for (const [code, params] of NOTICES) {
        expect(inLocale(locale, () => noticeText(code, params)), `${locale} ${code}`).not.toBe(generic);
      }
    }
  });

  it('says why an analysis failed and promises no details it does not show (Ruling 99, M1)', () => {
    for (const locale of LOCALES) {
      const plain = inLocale(locale, () => noticeText('analysis_failed'));
      const noCommit = inLocale(locale, () => noticeText('analysis_failed', { reason: 'no_commit' }));
      expect(noCommit, locale).not.toBe(plain);
      expect(inLocale(locale, () => noticeText('analysis_failed', { reason: 'from_the_future' })), locale).toBe(plain);
    }
    expect(inLocale('en', () => noticeText('analysis_failed'))).not.toMatch(/details/i);
    expect(inLocale('en', () => noticeText('analysis_failed', { reason: 'no_commit' }))).toContain('no commit');
  });

  it('says that an existing Vercel project has its Live address replaced (Ruling 97)', () => {
    expect(inLocale('en', () => noticeText('vercel_project_exists', { name: 'my-portfolio' }))).toBe(
      'A Vercel project called my-portfolio already exists in your account. Publishing replaces what its Live address shows.',
    );
    for (const locale of LOCALES) expect(inLocale(locale, () => noticeText('vercel_project_exists', { name: 'my-portfolio' })), locale).toContain('my-portfolio');
  });

  it('says the uncommitted-changes warning the way the design does', () => {
    expect(inLocale('en', () => noticeText('uncommitted_changes'))).toBe("Your latest changes are not committed and won't be published.");
    expect(inLocale('hu', () => noticeText('uncommitted_changes'))).toContain('nincsenek commitolva');
  });

  it('puts the details of a notice into its text', () => {
    expect(inLocale('en', () => noticeText('missing_secret', { name: 'API_KEY' }))).toContain('API_KEY');
    expect(inLocale('en', () => noticeText('vercel_other_account', { name: 'someone' }))).toContain('someone');
    expect(inLocale('en', () => noticeText('provider_deploys_on_push', { provider: 'Vercel', branch: 'main' }))).toContain('main');
    expect(inLocale('en', () => noticeText('provider_deploys_on_push', { provider: 'Vercel' }))).not.toContain('branch');
    expect(inLocale('en', () => noticeText('mcp_not_restricted', { servers: 'a, b' }))).toContain('a, b');
  });

  it('words an incompatible host and a "please check" from the requirement, differently', () => {
    for (const locale of LOCALES) {
      for (const reason of MAYBE_CODES) {
        const blocker = inLocale(locale, () => noticeText('incompatible', { reason }));
        const warning = inLocale(locale, () => noticeText('please_check', { reason }));
        expect(blocker, `${locale} ${reason}`).toBe(inLocale(locale, () => compatText(reason)));
        expect(warning, `${locale} ${reason}`).not.toBe(blocker);
      }
    }
  });

  it('says why a provider check failed in the words of the reason', () => {
    const text = inLocale('en', () => noticeText('provider_check_failed', { provider: 'vercel', reason: 'login_expired' }));
    expect(text).toContain('Vercel');
    expect(text).toContain('The connection has expired.');
    expect(text).not.toContain('login_expired');
  });

  it('a notice that names a host without a name for it says what it can', () => {
    for (const locale of LOCALES) {
      const unknownNotice = inLocale(locale, () => noticeText('from_the_future'));
      expect(inLocale(locale, () => noticeText('provider_deploys_on_push')), locale).toBe(unknownNotice);
      expect(inLocale(locale, () => noticeText('provider_deploys_on_push', { provider: '' })), locale).toBe(unknownNotice);
      expect(inLocale(locale, () => noticeText('provider_check_failed', { provider: 'from_the_future', reason: 'login_expired' })), locale).toBe(inLocale(locale, () => reasonText('login_expired').text));
    }
  });

  it('an unknown notice never shows its code', () => {
    for (const locale of LOCALES) {
      const text = inLocale(locale, () => noticeText('from_the_future', { reason: 'x_y' }));
      expectPlain(text, ['from_the_future', 'x_y'], locale);
      expect(inLocale(locale, () => noticeText('constructor')), locale).toBe(text);
      expect(inLocale(locale, () => noticeText('incompatible', { reason: 'from_the_future' })), locale).not.toMatch(/from_the_future/);
      expect(inLocale(locale, () => noticeText('provider_check_failed', { provider: 'do_app_x', reason: 'from_the_future' })), locale).not.toMatch(/do_app_x|from_the_future/);
    }
  });
});

describe('providerName', () => {
  it('preserves product names and localizes the own-server option', () => {
    for (const locale of LOCALES) {
      expect(['vercel', 'do_app', 'ssh_docker', 'sftp'].map((id) => inLocale(locale, () => providerName(id))), locale).toEqual(['Vercel', 'DigitalOcean App Platform', inLocale(locale, () => m.publish_ssh_provider_name()), inLocale(locale, () => m.publish_files_provider_name())]);
      const generic = inLocale(locale, () => providerName('from_the_future'));
      expectPlain(generic, ['from_the_future'], locale);
      expect(inLocale(locale, () => providerName('constructor')), locale).toBe(generic);
    }
  });
});

describe('compatText and recommendationText', () => {
  it('every compatibility code has a text of its own, in every language', () => {
    for (const locale of LOCALES) {
      const texts = COMPAT_CODES.map((code) => inLocale(locale, () => compatText(code)));
      texts.forEach((text, at) => expectPlain(text, [COMPAT_CODES[at]!], `${locale} ${COMPAT_CODES[at]}`));
      expect(new Set(texts).size, locale).toBe(COMPAT_CODES.length);
    }
  });

  it('every recommendation reason has a text of its own, in every language', () => {
    for (const locale of LOCALES) {
      const texts = RECOMMENDATION_REASONS.map((code) => inLocale(locale, () => recommendationText(code)));
      texts.forEach((text, at) => expectPlain(text, [RECOMMENDATION_REASONS[at]!], `${locale} ${RECOMMENDATION_REASONS[at]}`));
      expect(new Set(texts).size, locale).toBe(RECOMMENDATION_REASONS.length);
    }
  });

  it('every compatibility code and recommendation reason has a text of its own, not the generic one (Ruling 88)', () => {
    for (const locale of LOCALES) {
      const compatGeneric = inLocale(locale, () => compatText('from_the_future'));
      for (const code of COMPAT_CODES) expect(inLocale(locale, () => compatText(code)), `${locale} ${code}`).not.toBe(compatGeneric);
      const maybeGeneric = inLocale(locale, () => noticeText('please_check', { reason: 'from_the_future' }));
      for (const reason of MAYBE_CODES) expect(inLocale(locale, () => noticeText('please_check', { reason })), `${locale} please_check ${reason}`).not.toBe(maybeGeneric);
      const recommendationGeneric = inLocale(locale, () => recommendationText('from_the_future'));
      for (const code of RECOMMENDATION_REASONS) expect(inLocale(locale, () => recommendationText(code)), `${locale} ${code}`).not.toBe(recommendationGeneric);
    }
  });

  it('compatTexts words the comma-joined reasons of hosting.unavailable, each once, and skips empty ones', () => {
    for (const locale of LOCALES) {
      const texts = inLocale(locale, () => compatTexts('needs_websockets,not_yet_available,,needs_websockets'));
      expect(texts, locale).toEqual([inLocale(locale, () => compatText('needs_websockets')), inLocale(locale, () => compatText('not_yet_available'))]);
      expect(inLocale(locale, () => compatTexts('')), locale).toEqual([]);
      expect(inLocale(locale, () => compatTexts(' from_the_future ')), locale).toEqual([inLocale(locale, () => compatText('from_the_future'))]);
    }
  });

  it('says "not yet available" for a host this release does not offer', () => {
    expect(inLocale('en', () => compatText('not_yet_available'))).toBe('Publishing to this host is not available yet.');
  });

  it('an unknown code gets a generic text, never the code', () => {
    for (const locale of LOCALES) {
      expectPlain(inLocale(locale, () => compatText('from_the_future')), ['from_the_future'], locale);
      expectPlain(inLocale(locale, () => recommendationText('from_the_future')), ['from_the_future'], locale);
      expect(inLocale(locale, () => compatText('constructor')), locale).toBe(inLocale(locale, () => compatText('from_the_future')));
    }
  });
});

// ------------------------------------------------------------------ checks

describe('checkText', () => {
  it('every verification check has a text, in every language', () => {
    for (const check of CHECKS) {
      for (const locale of LOCALES) {
        expectPlain(inLocale(locale, () => checkText(check)), [check.code, ...codesOf(check.params)], `${locale} ${JSON.stringify(check)}`);
      }
    }
  });

  it('every check has a text of its own, passed or failed, not the generic one (Ruling 88)', () => {
    for (const locale of LOCALES) {
      for (const check of CHECKS) {
        const generic = inLocale(locale, () => checkText({ code: 'from_the_future', ok: check.ok }));
        expect(inLocale(locale, () => checkText(check)), `${locale} ${JSON.stringify(check)}`).not.toBe(generic);
      }
    }
  });

  it('puts the status, the host and the reason into the text', () => {
    expect(inLocale('en', () => checkText({ code: 'status_ok', ok: false, params: { status: 500 } }))).toContain('status 500');
    expect(inLocale('en', () => checkText({ code: 'redirected_elsewhere', ok: false, params: { host: 'example.org' } }))).toContain('example.org');
    expect(inLocale('en', () => checkText({ code: 'status_ok', ok: false, params: { reason: 'timeout' } }))).toContain('did not answer in time');
    expect(inLocale('en', () => checkText({ code: 'not_error_page', ok: false, params: { reason: 'error_page', signature: 'vercel_login_page' } }))).toContain('login page');
  });

  it('a passed check and a failed check do not read alike', () => {
    for (const locale of LOCALES) {
      for (const code of ['status_ok', 'text_found', 'version_matches', 'not_error_page', 'checked_through_provider']) {
        expect(inLocale(locale, () => checkText({ code, ok: true })), `${locale} ${code}`).not.toBe(inLocale(locale, () => checkText({ code, ok: false })));
      }
    }
  });

  it('an unknown check never shows its code', () => {
    for (const locale of LOCALES) {
      for (const ok of [true, false]) {
        expectPlain(inLocale(locale, () => checkText({ code: 'from_the_future', ok })), ['from_the_future'], locale);
      }
      expect(inLocale(locale, () => checkText({ code: 'constructor', ok: false })), locale).toBe(inLocale(locale, () => checkText({ code: 'from_the_future', ok: false })));
    }
  });
});

// ------------------------------------------------------------------ costs

describe('costText', () => {
  it('says usage-based, unknown and billed-elsewhere costs with the fixed words', () => {
    expect(inLocale('en', () => costText({ kind: 'usage_based', item: 'vercel_usage' }))).toContain('Depends on traffic, not known in advance');
    expect(inLocale('en', () => costText({ kind: 'unknown', item: 'vercel_usage' }))).toContain('Not known');
    expect(inLocale('en', () => costText({ kind: 'billed_elsewhere', item: 'vercel_pro' }))).toBe('Vercel Pro, billed by Vercel, amount not known here');
  });

  it('every cost line has a text in every language, and none shows its item code', () => {
    for (const line of COST_LINES) {
      for (const locale of LOCALES) expectPlain(inLocale(locale, () => costText(line)), [line.item], `${locale} ${JSON.stringify(line)}`);
    }
  });

  it('a fixed cost shows amount, currency, period and the time it was fetched, formatted with getLocale()', () => {
    const line: CostLine = { kind: 'fixed', item: 'domain', amount: 1234.5, currency: 'EUR', period: 'year', source: 'Registrar', fetchedAt: '2026-10-21T10:30:00.000Z' };
    for (const locale of LOCALES) {
      const text = inLocale(locale, () => costText(line));
      const amount = new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR' }).format(1234.5);
      const time = new Date(line.fetchedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
      expect(text, locale).toContain(amount);
      expect(text, locale).toContain(time);
      expect(text, locale).toContain('Registrar');
    }
    // The three languages write the amount differently, so a fixed 'en' would fail two of them.
    const texts = LOCALES.map((locale) => inLocale(locale, () => costText(line)));
    expect(new Set(texts).size).toBe(3);
    expect(texts[0]).toContain('€1,234.50');
    expect(texts[2]).toContain('1.234,50');
  });

  it('says when a price was looked up, in Hungarian "lekérdezve" (Ruling 88)', () => {
    const line: CostLine = { kind: 'fixed', item: 'domain', amount: 12, currency: 'USD', period: 'year', source: 'Registrar', fetchedAt: '2026-10-21T10:30:00.000Z' };
    expect(inLocale('hu', () => costText(line))).toContain('lekérdezve:');
    expect(inLocale('hu', () => costText(line))).not.toContain('állapot');
  });

  it('names DigitalOcean as the price source without exposing API endpoint identifiers', () => {
    for (const locale of LOCALES) for (const source of ['digitalocean:apps/propose', 'digitalocean:registries/options']) {
      const text = inLocale(locale, () => costText({ kind: 'fixed', item: 'do_app', amount: 5, currency: 'USD', period: 'month', source, fetchedAt: '2026-10-21T10:30:00.000Z' }));
      expect(text).toContain('DigitalOcean');
      expect(text).not.toContain(source);
    }
  });

  it('says the period in words', () => {
    const base = { kind: 'fixed', item: 'x', amount: 5, currency: 'EUR', source: 'S', fetchedAt: '2026-10-21T10:30:00.000Z' } as const;
    const month = inLocale('en', () => costText({ ...base, period: 'month' }));
    const year = inLocale('en', () => costText({ ...base, period: 'year' }));
    const once = inLocale('en', () => costText({ ...base, period: 'once' }));
    expect(month).toContain('per month');
    expect(year).toContain('per year');
    expect(once).toContain('once');
    expect(new Set([month, year, once]).size).toBe(3);
  });

  it('a currency or a time it cannot format is shown as the server sent it, without failing', () => {
    const odd: CostLine = { kind: 'fixed', item: 'x', amount: 5, currency: 'not a currency', period: 'month', source: 'S', fetchedAt: 'yesterday' };
    for (const locale of LOCALES) {
      const text = inLocale(locale, () => costText(odd));
      expect(text, locale).toContain('not a currency');
      expect(text, locale).toContain('yesterday');
    }
  });

  it('a fixed cost without a time says so instead of leaving a gap', () => {
    for (const locale of LOCALES) {
      const text = inLocale(locale, () => costText({ kind: 'fixed', item: 'x', amount: 5, currency: 'EUR', period: 'month', source: '', fetchedAt: '' }));
      expectPlain(text, [], locale);
      expect(text, locale).not.toMatch(/: ,|\(\s|\s\)|\s,/);
    }
  });

  it('an unknown cost never shows 0', () => {
    for (const locale of LOCALES) {
      const unknown = inLocale(locale, () => costText({ kind: 'unknown', item: 'vercel_usage' }));
      expect(unknown, locale).not.toMatch(/\d/);
      // A fixed line without a real amount is not a price of zero either.
      const broken = (amount: number): CostLine => ({ kind: 'fixed', item: 'x', amount, currency: 'EUR', period: 'month', source: 'S', fetchedAt: '2026-10-21T10:30:00.000Z' });
      for (const amount of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
        const text = inLocale(locale, () => costText(broken(amount)));
        expect(text, `${locale} ${amount}`).not.toMatch(/0|NaN|Infinity|-1/);
        expect(text, `${locale} ${amount}`).toContain(inLocale(locale, () => costText({ kind: 'unknown', item: 'x' })).split(': ').pop()!);
      }
    }
  });

  it('a line of a kind it does not know never shows the raw item', () => {
    for (const locale of LOCALES) {
      const text = inLocale(locale, () => costText({ kind: 'from_the_future', item: 'some_item' } as unknown as CostLine));
      expectPlain(text, ['some_item', 'from_the_future'], locale);
    }
  });
});

describe('resourceText', () => {
  it('every planned resource change has a text, in every language', () => {
    for (const change of RESOURCE_CHANGES) {
      for (const locale of LOCALES) expectPlain(inLocale(locale, () => resourceText(change)), [change.item], `${locale} ${change.item} ${change.action}`);
    }
  });

  it('every resource the Vercel adapter plans has a text of its own, not the one by action (Ruling 88)', () => {
    for (const locale of LOCALES) {
      for (const change of RESOURCE_CHANGES.filter((candidate) => candidate.item !== 'something_new')) {
        const generic = inLocale(locale, () => resourceText({ ...change, item: 'from_the_future' }));
        expect(inLocale(locale, () => resourceText(change)), `${locale} ${change.item}:${change.action}`).not.toBe(generic);
      }
    }
  });

  it('names the resource and what happens to it', () => {
    expect(inLocale('en', () => resourceText({ action: 'create', item: 'vercel_project', name: 'my-app', paid: false }))).toBe('Create the Vercel project my-app');
    expect(inLocale('en', () => resourceText({ action: 'change', item: 'vercel_env', name: 'API_KEY', paid: false }))).toContain('API_KEY');
    // The earlier release is named by an id Vercel made up: the text does not show it.
    expect(inLocale('en', () => resourceText({ action: 'change', item: 'vercel_production', name: 'dpl_123', paid: false }))).not.toContain('dpl_123');
  });

  it('an apex kept for its mail is said to be redirected once it points here, never as redirecting now (R24)', () => {
    const kept = inLocale('en', () => resourceText({ action: 'change', item: 'vercel_domain_redirect_waiting', name: 'pelda.hu', paid: false }));
    expect(kept).toBe('Vercel will redirect pelda.hu once it points here; until then your host answers it');
    expect(kept).not.toBe(inLocale('en', () => resourceText({ action: 'change', item: 'vercel_domain_redirect', name: 'pelda.hu', paid: false })));
  });

  it('a resource it does not know is said by what happens to it', () => {
    const create = inLocale('en', () => resourceText({ action: 'create', item: 'something_new', name: 'x', paid: true }));
    const remove = inLocale('en', () => resourceText({ action: 'remove', item: 'something_new', name: 'x', paid: false }));
    expect(create).toBe('Create x');
    expect(remove).toBe('Remove x');
  });
});

describe('downtimeText, rollbackText, migrationText, effectText, paidText and fieldText', () => {
  it('every downtime, rollback capability, migration class, step effect, paid mark and checked field has a text of its own, in every language', () => {
    for (const locale of LOCALES) {
      const groups: Array<[string, string[], string]> = [
        ['downtime', (['none', 'brief', 'unknown'] as const).map((value) => inLocale(locale, () => downtimeText(value))), ''],
        ['rollback', (['code', 'files_limited', 'none'] as const).map((value) => inLocale(locale, () => rollbackText(value))), ''],
        ['migration', [null, ...(['none', 'backward_compatible', 'destructive'] as const)].map((value) => inLocale(locale, () => migrationText(value === null ? null : { command: ['x'], position: 'before_switch', class: value }))), ''],
        ['effect', (['none', 'remote', 'paid', 'dns', 'destructive'] as const).map((value) => inLocale(locale, () => effectText(value))), ''],
        ['paid', [true, false].map((value) => inLocale(locale, () => paidText(value))), ''],
        ['field', ['runtime', 'framework', 'build', 'start', 'outputDir', 'database'].map((value) => inLocale(locale, () => fieldText(value))), inLocale(locale, () => fieldText('from_the_future'))],
      ];
      for (const [name, texts, generic] of groups) {
        texts.forEach((text) => expectPlain(text, [], `${locale} ${name}`));
        if (generic) expect(texts.filter((text) => text === generic), `${locale} ${name}`).toEqual([]);
      }
      // No migration and the class `none` say the same; every other value is its own.
      const migrations = groups[2]![1];
      expect(migrations[0], locale).toBe(migrations[1]);
      expect(new Set(migrations).size, locale).toBe(3);
      for (const [name, texts] of groups.filter(([group]) => group !== 'migration')) expect(new Set(texts).size, `${locale} ${name}`).toBe(texts.length);
    }
  });

  it('a value it does not know is said cautiously, never as its code', () => {
    for (const locale of LOCALES) {
      expect(inLocale(locale, () => downtimeText('from_the_future' as 'none')), locale).toBe(inLocale(locale, () => downtimeText('unknown')));
      expect(inLocale(locale, () => rollbackText('from_the_future' as 'none')), locale).toBe(inLocale(locale, () => rollbackText('none')));
      expect(inLocale(locale, () => migrationText({ command: [], position: 'before_switch', class: 'from_the_future' as 'none' })), locale).toBe(inLocale(locale, () => migrationText({ command: [], position: 'before_switch', class: 'destructive' })));
      expect(inLocale(locale, () => effectText('from_the_future' as 'none')), locale).toBe(inLocale(locale, () => effectText('remote')));
      expectPlain(inLocale(locale, () => fieldText('constructor')), ['constructor'], locale);
    }
  });
});

// ------------------------------------------------------------------ steps, states, phases

describe('stepTitle', () => {
  it('every step key the Vercel adapter plans has a title of its own, in every language', () => {
    for (const locale of LOCALES) {
      const titles = VERCEL_STEP_KEYS.map((key) => inLocale(locale, () => stepTitle('release', key)));
      titles.forEach((title, at) => expectPlain(title, [VERCEL_STEP_KEYS[at]!], `${locale} ${VERCEL_STEP_KEYS[at]}`));
      expect(new Set(titles).size, locale).toBe(VERCEL_STEP_KEYS.length);
    }
  });

  it('every step key and kind has a title of its own, not the generic one (Ruling 88)', () => {
    for (const locale of LOCALES) {
      for (const key of VERCEL_STEP_KEYS) {
        expect(inLocale(locale, () => stepTitle('release', key)), `${locale} ${key}`).not.toBe(inLocale(locale, () => stepTitle('release', 'other.key')));
      }
      const generic = inLocale(locale, () => stepTitle('from_the_future' as StepKind, 'other.key'));
      for (const kind of STEP_KINDS) expect(inLocale(locale, () => stepTitle(kind, 'other.key')), `${locale} ${kind}`).not.toBe(generic);
    }
  });

  it('every kind of step has a title, used when the key is not known', () => {
    for (const locale of LOCALES) {
      const titles = STEP_KINDS.map((kind) => inLocale(locale, () => stepTitle(kind, 'other.key')));
      titles.forEach((title, at) => expectPlain(title, [STEP_KINDS[at]!, 'other.key'], `${locale} ${STEP_KINDS[at]}`));
      // verify_app has the same words as the Vercel check of the app.
      expect(new Set(titles).size, locale).toBe(STEP_KINDS.length);
    }
  });

  it('the key wins over the kind', () => {
    expect(inLocale('en', () => stepTitle('release', 'vercel.alias'))).toBe('Point the Test address at the new version');
    expect(inLocale('en', () => stepTitle('release', 'future.release'))).toBe('Release the new version');
  });

  it('a kind and a key it does not know never show the code', () => {
    for (const locale of LOCALES) {
      const title = inLocale(locale, () => stepTitle('from_the_future' as StepKind, 'future.step'));
      expectPlain(title, ['from_the_future', 'future.step'], locale);
      expect(inLocale(locale, () => stepTitle('constructor' as StepKind, 'toString')), locale).toBe(title);
    }
  });
});

describe('cardStateText, runStateText and stepStateText', () => {
  it('says the overview states the way the design does', () => {
    expect(CARD_STATES.map((state) => inLocale('en', () => cardStateText(state)))).toEqual(['Online', 'Updating', 'Needs attention', 'Offline', 'Ready', 'Not set up']);
    // Every card state is its own word (Ruling 91f added Ready: set up, never published).
    for (const locale of LOCALES) expect(new Set(CARD_STATES.map((state) => inLocale(locale, () => cardStateText(state)))).size, locale).toBe(CARD_STATES.length);
    expect(inLocale('hu', () => cardStateText('live'))).toBe('Elérhető');
    // The published state is never the name of an environment (Ruling 114).
    for (const locale of LOCALES) {
      const environments = inLocale(locale, () => [m.publish_env_live(), m.publish_env_test()]);
      for (const state of CARD_STATES) expect(environments, `${locale} ${state}`).not.toContain(inLocale(locale, () => cardStateText(state)));
    }
  });

  it('every run state and every step state has a text of its own, in every language', () => {
    for (const locale of LOCALES) {
      const runs = RUN_STATES.map((state) => inLocale(locale, () => runStateText(state)));
      runs.forEach((text, at) => expectPlain(text, [RUN_STATES[at]!], `${locale} run ${RUN_STATES[at]}`));
      expect(new Set(runs).size, `${locale} run`).toBe(RUN_STATES.length);
      const steps = STEP_STATES.map((state) => inLocale(locale, () => stepStateText(state)));
      steps.forEach((text, at) => expectPlain(text, [STEP_STATES[at]!], `${locale} step ${STEP_STATES[at]}`));
      expect(new Set(steps).size, `${locale} step`).toBe(STEP_STATES.length);
      // A real text, not the generic one (Ruling 88).
      const generic = inLocale(locale, () => runStateText('from_the_future' as RunState));
      expect(runs.filter((text) => text === generic), `${locale} run`).toEqual([]);
      expect(steps.filter((text) => text === inLocale(locale, () => stepStateText('from_the_future' as StepState))), `${locale} step`).toEqual([]);
      expect(CARD_STATES.filter((state) => inLocale(locale, () => cardStateText(state)) === inLocale(locale, () => cardStateText('from_the_future' as 'live'))), locale).toEqual([]);
    }
  });

  it('a run and a step that share a state name say it in their own words', () => {
    expect(inLocale('en', () => runStateText('succeeded'))).toBe('Published');
    expect(inLocale('en', () => stepStateText('succeeded'))).toBe('Done');
    expect(inLocale('en', () => runStateText('running'))).toBe('Publishing');
    expect(inLocale('en', () => stepStateText('running'))).toBe('Running');
  });

  it('an unknown state never shows its code', () => {
    for (const locale of LOCALES) {
      for (const say of [runStateText, stepStateText, cardStateText] as Array<(state: string) => string>) {
        const text = inLocale(locale, () => say('from_the_future'));
        expectPlain(text, ['from_the_future'], locale);
        expect(inLocale(locale, () => say('constructor')), locale).toBe(text);
      }
    }
  });
});

describe('phaseText', () => {
  it('names the six phases the way the spec does (§3.0)', () => {
    expect(PHASES.map((phase) => inLocale('en', () => phaseText(phase)))).toEqual(['Project', 'Hosting', 'Connect', 'Domain', 'Review', 'Publish']);
    expect(PHASES.map((phase) => inLocale('hu', () => phaseText(phase))).join(' · ')).toBe('Projekt · Tárhely · Kapcsolódás · Domain · Ellenőrzés · Közzététel');
    expect(PHASES.map((phase) => inLocale('de', () => phaseText(phase))).join(' · ')).toBe('Projekt · Hosting · Verbinden · Domain · Prüfen · Veröffentlichen');
  });

  it('every phase has a text of its own, not the generic one (Ruling 88)', () => {
    for (const locale of LOCALES) {
      const generic = inLocale(locale, () => phaseText('from_the_future' as Phase));
      for (const phase of PHASES) expect(inLocale(locale, () => phaseText(phase)), `${locale} ${phase}`).not.toBe(generic);
    }
  });

  it('an unknown phase never shows its code', () => {
    for (const locale of LOCALES) {
      expectPlain(inLocale(locale, () => phaseText('from_the_future' as Phase)), ['from_the_future'], locale);
      expect(inLocale(locale, () => phaseText('constructor' as Phase)), locale).toBe(inLocale(locale, () => phaseText('from_the_future' as Phase)));
    }
  });
});

// ------------------------------------------------------------------ a domain's states (M2)

describe('a domain\u2019s states, its HTTPS problems and its runs (M2)', () => {
  const ATTACH: AttachState[] = ['not_attached', 'attached', 'failed'];
  const DNS: DnsState[] = ['unknown', 'missing', 'wrong', 'propagating', 'ok'];
  const TLS: TlsState[] = ['unknown', 'pending', 'ok', 'failed'];

  it('every attach, DNS and HTTPS state has a text of its own, in every language', () => {
    for (const locale of LOCALES) {
      for (const [name, texts] of [
        ['attach', ATTACH.map((state) => inLocale(locale, () => attachStateText(aBinding({ attachState: state }))))],
        ['dns', DNS.map((state) => inLocale(locale, () => dnsStateText(state)))],
        ['tls', TLS.map((state) => inLocale(locale, () => tlsStateText(state)))],
      ] as const) {
        texts.forEach((text, at) => expectPlain(text, [], `${locale} ${name} ${at}`));
        expect(new Set(texts).size, `${locale} ${name}`).toBe(texts.length);
      }
      // Not attached, with the ownership TXT Vercel asked for: waiting for it, not "not connected".
      const owned = inLocale(locale, () => attachStateText(aBinding({ ownership: { type: 'TXT', name: '_vercel', value: 'x' } })));
      expect(owned, locale).not.toBe(inLocale(locale, () => attachStateText(aBinding())));
      expect(inLocale(locale, () => dnsStateText('from_the_future' as DnsState)), locale).toBe(inLocale(locale, () => dnsStateText('unknown')));
    }
    // Set right at the zone's own nameservers is never "wrong" (Review Focus 3).
    expect(inLocale('en', () => dnsStateText('propagating'))).toBe('Set correctly, still spreading');
  });

  it('every HTTPS problem has a text, in every language, with the status when there is one', () => {
    for (const [code, params] of HTTPS_PROBLEMS) {
      for (const locale of LOCALES) expectPlain(inLocale(locale, () => httpsProblemText(code, params)), [code], `${locale} ${code}`);
    }
    expect(inLocale('en', () => httpsProblemText('bad_status', { status: 502 }))).toContain('502');
    for (const locale of LOCALES) {
      expectPlain(inLocale(locale, () => httpsProblemText('from_the_future')), ['from_the_future'], locale);
      expect(inLocale(locale, () => httpsProblemText('constructor')), locale).toBe(inLocale(locale, () => httpsProblemText('from_the_future')));
    }
  });

  it('a domain run is never said as a publish', () => {
    for (const locale of LOCALES) {
      for (const state of RUN_STATES) {
        const text = inLocale(locale, () => domainRunStateText(state));
        expectPlain(text, [state], `${locale} ${state}`);
        expect([inLocale(locale, () => runStateText('running')), inLocale(locale, () => runStateText('succeeded')), inLocale(locale, () => runStateText('partially_succeeded'))], `${locale} ${state}`).not.toContain(text);
      }
    }
  });

  it('a binding\u2019s state in one word: working, waiting, or what needs the person', () => {
    const cases = [
      aBinding({ detection: 'pending', facts: null }), aBinding(), aBinding({ attachState: 'failed' }),
      aBinding({ attachState: 'attached', dnsState: 'missing' }), aBinding({ attachState: 'attached', dnsState: 'wrong' }),
      aBinding({ attachState: 'attached', dnsState: 'ok', tlsState: 'pending' }), aBinding({ attachState: 'attached', dnsState: 'ok', tlsState: 'failed' }),
      aBinding({ attachState: 'attached', dnsState: 'ok', tlsState: 'ok' }),
    ];
    for (const locale of LOCALES) for (const binding of cases) expectPlain(inLocale(locale, () => bindingStateText(binding).text), [], locale);
    expect(bindingStateText(aBinding({ attachState: 'attached', dnsState: 'ok', tlsState: 'ok' })).tone).toBe('ok');
    expect(bindingStateText(aBinding({ attachState: 'failed' })).tone).toBe('bad');
    expect(bindingStateText(aBinding({ attachState: 'attached', dnsState: 'propagating' })).tone).toBe('pending');
  });

  it('the ownership TXT in place has words of its own: connect again, never "waiting for the ownership record" (I4)', () => {
    const owned = { ownership: { type: 'TXT' as const, name: '_vercel', value: 'x' } };
    for (const locale of LOCALES) {
      const inPlace = inLocale(locale, () => bindingStateText(aBinding({ ...owned, dnsState: 'ok', ownershipInPlace: true })));
      const waiting = inLocale(locale, () => bindingStateText(aBinding({ ...owned })));
      expectPlain(inPlace.text, [], locale);
      expect(inPlace.text, locale).toBe(inLocale(locale, () => m.publish_domain_state_ownership_set()));
      expect(inPlace.text, locale).not.toBe(waiting.text);
      const line = inLocale(locale, () => attachStateText(aBinding({ ...owned, ownershipInPlace: true })));
      expect(line, locale).toBe(inLocale(locale, () => m.publish_domain_attach_ownership_set()));
      expect(line, locale).not.toBe(inLocale(locale, () => attachStateText(aBinding({ ...owned }))));
    }
  });

  it('a records plan that met a changed zone is made again', () => {
    expect(blockerAction('dns_zone_changed', { name: 'www' })?.kind).toBe('retry');
    // A record Vercel made, or a DNS host Orqestria cannot change, offers the guide instead (I2).
    for (const code of ['domain_live_only', 'domain_publish_first', 'dns_protected_record']) expect(blockerAction(code), code).toBeNull();
  });
});

// ------------------------------------------------------------------ the summary

describe('summaryText', () => {
  it('every summary code has a text, in every language', () => {
    for (const summary of SUMMARY_CODES) {
      for (const locale of LOCALES) {
        expectPlain(inLocale(locale, () => summaryText([summary])), [summary.code, ...codesOf(summary.params)], `${locale} ${JSON.stringify(summary)}`);
      }
    }
  });

  it('every summary code and database kind has a text of its own, not the generic one (Ruling 88)', () => {
    for (const locale of LOCALES) {
      const generic = inLocale(locale, () => summaryText([{ code: 'from_the_future' }]));
      for (const summary of SUMMARY_CODES) {
        expect(inLocale(locale, () => summaryText([summary])), `${locale} ${JSON.stringify(summary)}`).not.toBe(generic);
      }
      // A database kind has its own words; `other` is the plain "a database", which is also what a kind it does not know gets.
      const anyDatabase = inLocale(locale, () => summaryText([{ code: 'needs_database', params: { kind: 'from_the_future' } }]));
      for (const kind of DATABASE_KINDS.filter((candidate) => candidate !== 'other')) {
        expect(inLocale(locale, () => summaryText([{ code: 'needs_database', params: { kind } }])), `${locale} ${kind}`).not.toBe(anyDatabase);
      }
      const notFound = inLocale(locale, () => summaryText([{ code: 'not_found', params: { field: 'from_the_future' } }]));
      for (const field of ['start', 'output_dir']) {
        expect(inLocale(locale, () => summaryText([{ code: 'not_found', params: { field } }])), `${locale} not_found ${field}`).not.toBe(notFound);
      }
      for (const runtime of RUNTIMES) {
        expect(inLocale(locale, () => summaryText([{ code: `app_${runtime}` }])), `${locale} app_${runtime}`).not.toBe(inLocale(locale, () => summaryText([{ code: 'app_unknown' }])));
      }
    }
  });

  it('says a node app built with Next.js and the things it needs, one sentence after the other', () => {
    const lines = inLocale('en', () => summaryLines([
      { code: 'app_node', params: { framework: 'next' } },
      { code: 'needs_server_process' },
      { code: 'needs_database', params: { kind: 'postgres' } },
    ]));
    expect(lines).toEqual([
      'Your project is a Node.js app built with Next.js.',
      'It needs a server that keeps running.',
      'It uses a PostgreSQL database.',
    ]);
    expect(inLocale('en', () => summaryText([{ code: 'app_php' }, { code: 'needs_cron' }]))).toBe('Your project is a PHP app. It runs scheduled jobs.');
    expect(inLocale('en', () => summaryText([]))).toBe('');
  });

  it('a guessed item asks the person to check it', () => {
    const sure = inLocale('en', () => summaryText([{ code: 'needs_cron' }]));
    const guess = inLocale('en', () => summaryText([{ code: 'needs_cron', params: { certainty: 'guess' } }]));
    expect(guess).toContain(sure);
    expect(guess).toContain('please check');
    expect(guess).not.toContain('guess');
  });

  it('names the framework by its product name in every language, and a framework it does not know as it came', () => {
    for (const [id, name] of Object.entries(FRAMEWORK_NAMES)) {
      for (const locale of LOCALES) expect(inLocale(locale, () => summaryText([{ code: 'app_node', params: { framework: id } }])), `${locale} ${id}`).toContain(name);
    }
    expect(Object.keys(FRAMEWORK_NAMES)).toEqual([...FRAMEWORK_IDS]);
    expect(inLocale('en', () => summaryText([{ code: 'app_node', params: { framework: 'Bun Elysia' } }]))).toContain('Bun Elysia');
    // An empty framework is none.
    expect(inLocale('en', () => summaryText([{ code: 'app_node', params: { framework: '' } }]))).toBe('Your project is a Node.js app.');
  });

  it('a summary code it does not know never shows the code', () => {
    for (const locale of LOCALES) {
      const text = inLocale(locale, () => summaryText([{ code: 'from_the_future' }, { code: 'app_cobol' }, { code: 'needs_database', params: { kind: 'from_the_future' } }, { code: 'not_found', params: { field: 'from_the_future' } }]));
      expectPlain(text, ['from_the_future', 'app_cobol'], locale);
      expect(inLocale(locale, () => summaryText([{ code: 'constructor' }])), locale).toBe(inLocale(locale, () => summaryText([{ code: 'from_the_future' }])));
    }
  });
});

// ------------------------------------------------------------------ the lists above are the server as built

/**
 * The server's publish sources, read as text (not imported: the UI does not depend on the server
 * package; test/storedTexts.test.ts reads a server fixture the same way). They keep the lists above
 * honest: a code the server starts to send and this file does not list fails here, by name.
 */
const SERVER = Object.fromEntries(
  Object.entries(import.meta.glob('../../server/src/publish/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>)
    .map(([file, text]) => [file.slice('../../server/src/publish/'.length), text]),
);
const serverText = (file: string): string => {
  const text = SERVER[file];
  if (text === undefined) throw new Error(`packages/server/src/publish/${file} not found`);
  return text;
};
/** The quoted words in `source`. */
const quoted = (source: string): string[] => [...source.matchAll(/'([^']+)'/g)].map((found) => found[1]!);
/** The members of `export type <name> = 'a' | 'b';` in a server file. */
const unionOf = (file: string, name: string): string[] => quoted(new RegExp(`export type ${name} =([^;]+);`).exec(serverText(file))?.[1] ?? '');
/** The first capture group of every match of `pattern` in the server sources, flattened and unique. */
const found = (pattern: RegExp): string[] => [...new Set(Object.values(SERVER).flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1]!)))].sort();
const sorted = (list: readonly string[]): string[] => [...list].sort();

describe('the code lists in this file are the server as built', () => {
  it('reads the server sources', () => {
    expect(Object.keys(SERVER).length).toBeGreaterThan(20);
    expect(SERVER['types.ts']).toBeDefined();
  });

  it('lists every ErrorReason, run state, step state, step kind, phase and recommendation reason', () => {
    expect(sorted(unionOf('types.ts', 'ErrorReason'))).toEqual(sorted(ERROR_REASONS));
    expect(sorted(unionOf('types.ts', 'RunState'))).toEqual(sorted(RUN_STATES));
    expect(sorted(unionOf('types.ts', 'StepState'))).toEqual(sorted(STEP_STATES));
    expect(sorted(unionOf('types.ts', 'StepKind'))).toEqual(sorted(STEP_KINDS));
    expect(sorted(unionOf('wizard.ts', 'Phase'))).toEqual(sorted(PHASES));
    expect(sorted(unionOf('analysis/compat.ts', 'RecommendationReason'))).toEqual(sorted(RECOMMENDATION_REASONS));
  });

  it('lists every code a notice, a check, a compatibility reason or a summary item can carry', () => {
    const https = HTTPS_PROBLEMS.map(([code]) => code);
    const known = new Set<string>([...NOTICES.map(([code]) => code), ...CHECKS.map((check) => check.code), ...COMPAT_CODES, ...SUMMARY_CODES.map((item) => item.code), ...https]);
    // Every `code: 'x'` the server writes, the items `add('x')` puts in the summary, and the codes of the conditionals ("code: name === null ? 'a' : 'b'") of a blocker or a warning
    // (what a condition compares with, "set.problem === 'system_record'", is no code).
    const written = [...found(/\bcode: '([a-z_]+)'/g), ...[...(serverText('analysis/detect.ts').split('export function summaryCodes')[1] ?? '').matchAll(/\badd\('([a-z_]+)'/g)].map((match) => match[1]!), ...Object.values(SERVER).flatMap((text) => [...text.matchAll(/(?:blockers|warnings)\.push\(\{ code: ([^}]*?)(?:, params|\s*\})/g)].flatMap((match) => quoted(match[1]!.replace(/[!=]==\s*'[^']*'/g, ''))))];
    expect([...new Set(written)].filter((code) => !known.has(code)).sort()).toEqual([]);
    // And the other way: nothing is listed that the server does not send (a code of its own that was renamed).
    const sent = new Set([...written, ...found(/'(files_public_[a-z_]+)'/g), ...found(/'(do_[a-z_]+)'/g), ...found(/'(take_down_[a-z_]+)'/g)]);
    // (An HTTPS problem is mostly written through a variable: its union is the list, below.)
    expect([...known].filter((code) => !sent.has(code) && !code.startsWith('app_') && !https.includes(code)).sort()).toEqual([]);
    expect(sorted(unionOf('domains/checks.ts', 'HttpsProblem'))).toEqual(sorted([...new Set(https)]));
  });

  it('lists every cause an error carries', () => {
    const worded = REASON_CASES.flatMap(([, params]) => (typeof params.cause === 'string' ? [params.cause] : []));
    // `no_team` is written as a conditional ("cause: orgId ? 'project_missing' : 'no_team'"); `scope_invalid` is the detail of a DomainError, which the server words itself.
    expect(found(/\bcause: '([a-z_]+)'/g).filter((cause) => !worded.includes(cause) && cause !== 'scope_invalid')).toEqual([]);
    expect(worded).toContain('no_team');
  });

  it('lists every resource, cost item, step key, runtime, database kind and framework', () => {
    expect(found(/\bitem: '([a-z_]+)'/g).filter((item) => ![...RESOURCE_CHANGES.map((change) => change.item), ...COST_LINES.map((line) => line.item)].includes(item))).toEqual([]);
    // Vercel's own hosts (an address it gives an app, its site) are no step keys.
    expect(found(/'(vercel\.[a-z_]+)'/g).filter((key) => key !== 'vercel.com' && key !== 'vercel.app')).toEqual(sorted(VERCEL_STEP_KEYS));
    for (const key of FILE_STEP_KEYS) {
      expect(serverText('adapters/fileHosting.ts')).toContain(`'${key}'`);
      for (const locale of LOCALES) expectPlain(inLocale(locale, () => stepTitle('release', key)), [key], `${locale} ${key}`);
    }
    for (const key of DO_STEP_KEYS) {
      expect(serverText('adapters/digitalOcean.ts')).toContain(`'${key}'`);
      for (const locale of LOCALES) expect(inLocale(locale, () => stepTitle('release', key))).not.toBe(inLocale(locale, () => stepTitle('release', 'unknown')));
    }
    expect(sorted(quoted(/runtime: Field<([^>]+)>/.exec(serverText('analysis/types.ts'))?.[1] ?? ''))).toEqual(sorted(RUNTIMES));
    expect(sorted(quoted(/kind: ('postgres'[^;]+);/.exec(serverText('analysis/types.ts'))?.[1] ?? ''))).toEqual(sorted(DATABASE_KINDS));
    const frameworks = /const FRAMEWORKS: Framework\[\] = \[([\s\S]*?)\n\];/.exec(serverText('analysis/detect.ts'))?.[1] ?? '';
    expect([...frameworks.matchAll(/\{ id: '([a-z-]+)'/g)].map((match) => match[1]!)).toEqual([...FRAMEWORK_IDS]);
  });
});

describe('the domain texts (fix round 1 of Tasks 9 and 10)', () => {
  it('a domain nobody answers for reads the same from the server and from the page (Minor 10)', () => {
    for (const locale of LOCALES) {
      expect(inLocale(locale, () => m.publish_domain_not_found({ domain: 'pelda.hu' })), locale).toBe(inLocale(locale, () => m.srv_publish_domain_not_found({ domain: 'pelda.hu' })));
    }
  });

  it('the German domain texts say du, never Sie or Ihre (Minor 8)', () => {
    const domainTexts = Object.entries(dePublish as Record<string, string>).filter(([key]) => /^publish_(domain|domains|run_heading|q_domain)/.test(key));
    expect(domainTexts.length).toBeGreaterThan(100);
    for (const [key, text] of domainTexts) expect(text, key).not.toMatch(/(^|[.!?:]\s+)(Sie|Ihre?|Ihnen)\b/);
  });
});
