/**
 * The words for everything the Publish server sends as a code. The server (packages/server/src/publish)
 * sends only typed codes: error reasons with their causes, plan notices, verification checks,
 * compatibility and recommendation codes, summary codes, cost lines, resource changes, phases,
 * steps and states. This module gives each one a text in the page's language (`m.publish_*` from
 * @orqestria/i18n) and, for a failure, one next action. The page, the wizard and the run view all
 * word a code through here, so one code never reads two ways.
 *
 * Three rules hold for every function:
 *
 * - **No raw code on the screen.** A code this module does not know (a newer server, a cause the
 *   adapter added) gets a generic text of its own kind, never the code, a message key or a
 *   placeholder. The tables are looked up with `Object.hasOwn`, so `constructor` is as unknown as
 *   any other word.
 * - **A cause is read where it changes the advice.** `permission_denied` is one thing when Vercel's
 *   protection keeps the address private, another on the Hobby plan; the rest of the params only
 *   fill in a name, a status or a version.
 * - **Numbers, money and times follow the page's language** (`getLocale()` with `Intl`), never a
 *   fixed `en`.
 *
 * Wizard question titles are not here (they belong to the wizard); everything a question *shows*
 * from a code is: `compatText` for an option's `disabled.code`, `recommendationText` for its
 * `recommended.code`, `partText` for its `about.code` and `leftOutText` for the parts the package
 * question did not list, `summaryText` for the project summary.
 */
import { getLocale, m } from '@orqestria/i18n';
import { sshOperationLabel } from './sshPermissions';
import type {
  CostLine, DeploymentPlan, DnsState, DomainBindingView, ErrorReason, Phase, ProviderKind, ResourceChange, RunState, StepEffect, StepKind, StepState, TlsState,
} from './types';

type Params = Record<string, string | number>;

/** What the page does when the person takes the one next action of a failure. */
export type ActionKind = 'reconnect' | 'retry' | 'edit' | 'details' | 'fix_with_team';
export interface ReasonText { text: string; action: { label: string; kind: ActionKind } }

/** A check of the app after a release (adapters/contract.ts VerificationResult.checks). */
export interface Check { code: string; ok: boolean; params?: Params }

/** One item of the project summary (analysis/detect.ts summaryCodes). */
export interface SummaryCode { code: string; params?: Record<string, string> }

/** The states of an environment's card on the overview page (design §9.2), Ready: set up, never published (Ruling 91f), and Offline: taken down, or deleted at the provider. */
export type CardState = 'live' | 'updating' | 'needs_attention' | 'offline' | 'ready' | 'not_set_up';

/** The entry of a table by a code from outside, or undefined: an inherited name (`constructor`) is no entry. */
function pick<T>(table: Readonly<Record<string, T>>, key: unknown): T | undefined {
  return typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** A value a text names (a value name, a status, a version), or "unknown" when the server sent none. */
function word(params: Params, key: string): string {
  const value = params[key];
  return value === undefined || value === '' ? m.publish_param_unknown() : String(value);
}

// ------------------------------------------------------------------ failures

const reply = (text: string, kind: ActionKind, label: () => string): ReasonText => ({ text, action: { label: label(), kind } });
const reconnect = (text: string): ReasonText => reply(text, 'reconnect', m.publish_action_connect_again);
/** Signed out, or signed in to another account: the setup's sign-in question (Ruling 94). */
const signInAgain = (text: string): ReasonText => reply(text, 'reconnect', m.publish_action_sign_in_again);
/** A value is missing: the setup's values question (Ruling 94). */
const addValue = (text: string): ReasonText => reply(text, 'edit', m.publish_action_add_value);
const retry = (text: string): ReasonText => reply(text, 'retry', m.publish_action_try_again);
const recheck = (text: string): ReasonText => reply(text, 'retry', m.publish_action_check_again);
/** The plan has to be made and approved again: the wizard's last screen, not a retry of the step (which would meet the same plan). */
const review = (text: string): ReasonText => reply(text, 'edit', m.publish_action_review_plan);
const editSetup = (text: string): ReasonText => reply(text, 'edit', m.publish_action_edit_setup);
const details = (text: string): ReasonText => reply(text, 'details', m.publish_action_show_details);
/** A domain whose records are the way on (the ownership TXT another account asks for): the domain's own flow. */
const showRecords = (text: string): ReasonText => reply(text, 'edit', m.publish_action_show_records);
const fixWithTeam = (text: string): ReasonText => reply(text, 'fix_with_team', m.publish_action_fix_with_team);

/** `plan_changed` with the reason the adapter found (adapters/vercel.ts preflight). */
const PLAN_CHANGED: Record<string, () => string> = {
  project_missing: m.publish_reason_plan_changed_project_missing,
  project_replaced: m.publish_reason_plan_changed_project_replaced,
  project_exists: m.publish_reason_plan_changed_project_exists,
  vercel_needs_live_first: m.publish_reason_plan_changed_needs_live_first,
};

/** `plan_changed`, with the zone record that changed under a records plan (adapters/vercel.ts, the Vercel DNS apply). */
function planChangedText(params: Params): string {
  if (params.cause === 'zone_changed') return m.publish_reason_plan_changed_zone_changed({ name: word(params, 'name') });
  return (pick(PLAN_CHANGED, params.cause) ?? m.publish_reason_plan_changed)();
}

/** `unknown` with a cause that has advice of its own. The causes that have none (`lookup_incomplete`, `bad_input`, the CLI's own words) take the plain text. */
const UNKNOWN_CAUSES: Record<string, (params: Params) => ReasonText> = {
  ssh_outcome_unknown: () => recheck(m.publish_ssh_notice_outcome_unknown()),
  cancelled: () => retry(m.publish_reason_unknown_cancelled()),
  env_not_saved: (params) => retry(m.publish_reason_unknown_env_not_saved({ name: word(params, 'name') })),
  project_not_created: () => retry(m.publish_reason_unknown_project_not_created()),
  no_deployment: () => retry(m.publish_reason_unknown_no_release()),
  deployment_missing: () => retry(m.publish_reason_unknown_no_release()),
  alias_not_moved: () => recheck(m.publish_reason_unknown_alias_not_moved()),
  bypass_not_created: () => retry(m.publish_reason_unknown_bypass_not_created()),
  // The domain steps (M2): a record Vercel made itself, and what a step could not see done yet.
  system_record: (params) => details(m.publish_reason_unknown_system_record({ name: word(params, 'name') })),
  domain_not_attached: () => recheck(m.publish_reason_unknown_domain_not_attached()),
  redirect_not_saved: () => retry(m.publish_reason_unknown_redirect_not_saved()),
  records_not_applied: () => retry(m.publish_reason_unknown_records_not_applied()),
  // The zone sends mail to the apex since the plan (I3): the domain's setup says why and offers www.
  mail_on_apex: (params) => reply(mailOnApexText(word(params, 'domain'), mailParams(params)), 'edit', m.publish_card_continue_setup),
  domain_still_attached: () => retry(m.publish_reason_unknown_domain_still_attached()),
};

/** The health check's text, with the failing check said after it (`params.check` is the check's code, the rest are its params). */
function healthCheckFailed(params: Params): string {
  const head = m.publish_reason_health_check_failed();
  const detail = typeof params.check === 'string' && pick(CHECKS, params.check) !== undefined ? checkText({ code: params.check, ok: false, params }) : '';
  return detail === '' ? head : `${head} ${detail}`;
}

const REASONS: Record<ErrorReason, (params: Params) => ReasonText> = {
  login_expired: (params) => signInAgain(params.cause === 'other_account' ? m.publish_reason_login_other_account() : m.publish_reason_login_expired()),
  not_signed_in: () => signInAgain(m.publish_reason_not_signed_in()),
  permission_denied: (params) => {
    if (params.cause === 'deployment_protection') return recheck(m.publish_reason_permission_protection());
    if (params.cause === 'payment_required') return retry(m.publish_reason_permission_payment());
    if (params.plan === 'hobby') return details(m.publish_reason_permission_hobby());
    return details(m.publish_reason_permission_denied());
  },
  network: (params) => retry(params.cause === 'timeout' ? m.publish_reason_network_timeout() : m.publish_reason_network()),
  provider_unavailable: (params) =>
    params.cause === 'production_not_moved' ? recheck(m.publish_reason_provider_production_not_moved()) : retry(m.publish_reason_provider_unavailable()),
  rate_limited: () => retry(m.publish_reason_rate_limited()),
  build_failed: (params) => fixWithTeam(params.cause === 'container_start_failed' ? m.publish_ssh_reason_container_start_failed()
    : params.cause === 'build_failed' ? m.publish_ssh_reason_build_failed() : m.publish_reason_build_failed()),
  health_check_failed: (params) => params.cause === 'compensation_failed' ? details(m.publish_ssh_reason_compensation_failed()) : recheck(healthCheckFailed(params)),
  // Two things end in version_mismatch: the address still shows an older version, and an installed CLI that is too old (its `version`).
  version_mismatch: (params) =>
    params.version !== undefined && params.expected === undefined
      ? retry(m.publish_reason_version_mismatch_tool({ version: word(params, 'version') }))
      : recheck(m.publish_reason_version_mismatch()),
  plan_changed: (params) => params.cause === 'files_rollback_conflict' ? details(m.publish_files_notice_rollback_conflict()) : review(planChangedText(params)),
  plan_expired: () => review(m.publish_reason_plan_expired()),
  quote_expired: () => review(m.publish_reason_quote_expired()),
  price_increased: () => review(m.publish_reason_price_increased()),
  missing_secret: (params) => addValue(params.name === undefined ? m.publish_reason_missing_secret() : m.publish_reason_missing_secret_named({ name: word(params, 'name') })),
  tool_missing: () => reconnect(m.publish_reason_tool_missing()),
  name_taken: () => editSetup(m.publish_reason_name_taken()),
  // A domain's attach refused (M2): another account has it (its TXT is the way on), or Vercel takes it not.
  domain_in_other_account: () => showRecords(m.publish_reason_domain_in_other_account()),
  subdomain_needs_project: () => details(m.publish_reason_subdomain_needs_project()),
  invalid_domain: () => details(m.publish_reason_invalid_domain()),
  unknown: (params) => pick(UNKNOWN_CAUSES, params.cause)?.(params) ?? details(m.publish_reason_unknown()),
};

/**
 * What went wrong in plain words and the one thing to do next (design D24, spec §3.0). `params` are
 * the error's (`SanitizedError.params`): they pick the advice where a cause changes it and fill in
 * names. A reason this module does not know reads as `unknown`.
 */
export function reasonText(reason: ErrorReason, params: Params = {}): ReasonText {
  const known = pick(REASONS, reason);
  return known ? known(params) : REASONS.unknown({});
}

/**
 * Why a name cannot move while the domain's mail goes through it (I3): the host is asked to point the MX at a mail
 * server name. `host` is the name that would move when it is not the apex itself; when the mail reaches it only through
 * an alias of it (`alias`, a CNAME of it), the host is asked to give that alias an address of its own (Ruling 25).
 */
export function mailOnApexText(domain: string, which: { host?: string | null; alias?: string | null } = {}): string {
  const { host = null, alias = null } = which;
  if (alias !== null) return m.publish_domain_mail_on_alias({ domain, host: alias, target: host ?? domain });
  return host === null ? m.publish_domain_mail_on_apex({ domain }) : m.publish_domain_mail_on_host({ domain, host });
}

/** The `host` and `alias` a mail refusal's params may carry. */
function mailParams(params: Params): { host: string | null; alias: string | null } {
  return { host: typeof params.host === 'string' ? params.host : null, alias: typeof params.alias === 'string' ? params.alias : null };
}

/** The action of a blocker, by the reason a failed step of the same kind has (Ruling 94). */
const actionOf = (reason: ErrorReason, params: Params = {}): ReasonText['action'] => reasonText(reason, params).action;

/** A plan's blocker and the reason whose action it shares; a blocker with nothing the page can do has none. */
const BLOCKER_ACTIONS: Record<string, (params: Params) => ReasonText['action'] | null> = {
  do_setup_required: () => editSetup('').action,
  do_docker_required: () => editSetup('').action,
  do_recipe_required: () => fixWithTeam('').action,
  do_features_unsupported: () => fixWithTeam('').action,
  do_environment_required: () => fixWithTeam('').action,
  do_build_values_unsupported: () => fixWithTeam('').action,
  do_database_required: () => editSetup('').action,
  do_permission_denied: () => editSetup('').action,
  do_resource_mismatch: () => editSetup('').action,
  do_quote_unavailable: () => editSetup('').action,
  do_cost_changed: () => editSetup('').action,
  files_setup_required: () => editSetup('').action,
  files_permission_denied: () => editSetup('').action,
  files_static_only: () => editSetup('').action,
  files_build_recipe_required: () => fixWithTeam('').action,
  files_build_values_unsupported: () => fixWithTeam('').action,
  ssh_setup_required: () => editSetup('').action,
  ssh_runner_version: () => editSetup('').action,
  ssh_live_domain_required: () => editSetup('').action,
  ssh_dockerfile_missing: () => fixWithTeam('').action,
  ssh_port_required: () => fixWithTeam('').action,
  missing_secret: (params) => actionOf('missing_secret', params),
  vercel_signed_out: () => actionOf('login_expired'),
  vercel_other_account: () => actionOf('login_expired', { cause: 'other_account' }),
  vercel_account_missing: () => actionOf('login_expired'),
  vercel_project_name_missing: () => actionOf('name_taken'),
  vercel_project_name_invalid: () => actionOf('name_taken'),
  vercel_project_mismatch: () => actionOf('name_taken'),
  // The host could not be asked: what its reason says, when the page can do it (sign in, ask again).
  provider_check_failed: (params) => {
    const action = actionOf(params.reason as ErrorReason);
    return action.kind === 'reconnect' || action.kind === 'edit' || action.kind === 'retry' ? action : null;
  },
  // A records plan that met a zone that changed since it was looked at: a new plan reads the zone again.
  dns_zone_changed: () => ({ label: m.publish_action_try_again(), kind: 'retry' }),
  // Orqestria cannot set these records (another DNS host, a Vercel DNS zone this account cannot list or that holds
  // Vercel's own record): the domain's guide shows each one, to set where the zone is managed (I2).
  domain_not_on_vercel_dns: () => showRecords('').action,
  vercel_dns_zone_unlisted: () => showRecords('').action,
  vercel_dns_system_record: () => showRecords('').action,
  // Mail goes through the apex (I3): the domain's setup offers Use www Instead.
  mail_on_apex: () => ({ label: m.publish_card_continue_setup(), kind: 'edit' }),
};

/**
 * Whether the Edit of a domain plan's blocker is the Publish setup of the environment rather than the domain's own
 * setup: a project that does not match the one the domain is attached to is fixed there, and nowhere in the domain's flow
 * (Ruling 25).
 */
export function editsPublishSetup(code: string): boolean {
  return code === 'vercel_project_mismatch';
}

/**
 * The one thing to do about a plan's blocker (Ruling 94): the same action a failed step of that kind
 * gets (`reconnect` and `edit` open the setup of the environment, `retry` makes the plan again), or
 * null for a blocker the page cannot help with (the project needs a change, Live comes first…). A domain
 * plan's `edit` opens the domain's own setup instead (I2): its records, never the wizard.
 */
export function blockerAction(code: string, params: Params = {}): ReasonText['action'] | null {
  return pick(BLOCKER_ACTIONS, code)?.(params) ?? null;
}

// ------------------------------------------------------------------ checks after a release

const CHECKS: Record<string, (check: Check) => string> = {
  do_owned_deployment: ({ ok }) => ok ? m.pub_do_check_owned_ok() : m.pub_do_check_owned_failed(),
  do_https: ({ ok }) => ok ? m.pub_do_check_https_ok() : m.pub_do_check_https_failed(),
  files_public_index: ({ ok }) => ok ? m.publish_files_check_index_ok() : m.publish_files_check_index_failed(),
  files_public_release: ({ ok }) => ok ? m.publish_files_check_release_ok() : m.publish_files_check_release_failed(),
  docker: ({ ok }) => `${m.publish_ssh_check_docker()}: ${ok ? m.publish_ssh_check_ok() : m.publish_ssh_check_needed()}`,
  compose: ({ ok }) => `${m.publish_ssh_check_compose()}: ${ok ? m.publish_ssh_check_ok() : m.publish_ssh_check_needed()}`,
  space: ({ ok }) => `${m.publish_ssh_check_disk()}: ${ok ? m.publish_ssh_check_ok() : m.publish_ssh_check_needed()}`,
  ports: ({ ok }) => `${m.publish_ssh_check_ports()}: ${ok ? m.publish_ssh_check_ok() : m.publish_ssh_check_needed()}`,
  https_required: () => m.publish_ssh_notice_live_domain_required(),
  ssh_release_healthy: ({ ok }) => ok ? m.publish_ssh_check_release_ok() : m.publish_ssh_check_release_failed(),
  status_ok: ({ ok, params = {} }) => {
    if (ok) return m.publish_check_status_ok();
    switch (params.reason) {
      case 'invalid_url': return m.publish_check_status_invalid_url();
      case 'timeout': return m.publish_check_status_timeout();
      case 'network': return m.publish_check_status_network();
      case 'too_many_redirects': return m.publish_check_status_redirects();
      default: return params.status === undefined ? m.publish_check_status_failed() : m.publish_check_status_code({ status: word(params, 'status') });
    }
  },
  text_found: ({ ok }) => (ok ? m.publish_check_text_found_ok() : m.publish_check_text_found_failed()),
  version_matches: ({ ok }) => (ok ? m.publish_check_version_ok() : m.publish_check_version_failed()),
  // A page that does not say its version: the check passes with a note (adapters/vercel.ts markerOptional).
  version_unchecked: () => m.publish_check_version_unchecked(),
  not_error_page: ({ ok, params = {} }) => {
    if (ok) return m.publish_check_error_page_ok();
    if (params.reason === 'empty_body') return m.publish_check_error_page_empty();
    return params.signature === 'vercel_login_page' ? m.publish_check_error_page_login() : m.publish_check_error_page_failed();
  },
  redirected_elsewhere: ({ params = {} }) => m.publish_check_redirected_elsewhere({ host: word(params, 'host') }),
  health_path_missing: () => m.publish_check_health_path_missing(),
  checked_through_provider: ({ ok }) => (ok ? m.publish_check_provider_ok() : m.publish_check_provider_failed()),
};

/** One check of a release (`VerificationResult.checks[]`) in plain words, passed or failed. */
export function checkText(check: Check): string {
  const known = pick(CHECKS, check.code);
  if (known) return known(check);
  return check.ok ? m.publish_check_unknown_ok() : m.publish_check_unknown_failed();
}

// ------------------------------------------------------------------ plan notices

/** The names Publish shows for its hosts; product names are not translated. */
const PROVIDER_NAMES: Record<ProviderKind, string> = {
  vercel: 'Vercel', // i18n-ignore: a product name
  do_app: 'DigitalOcean App Platform', // i18n-ignore: a product name
  ssh_docker: 'SSH + Docker', // i18n-ignore: a product name
  sftp: 'SFTP', // i18n-ignore: a product name
};
/** The name of a host by its id ("vercel" -> "Vercel"), or the word "Provider" for an id this module does not know. */
export function providerName(provider: string): string {
  if (provider === 'ssh_docker') return m.publish_ssh_provider_name();
  if (provider === 'sftp') return m.publish_files_provider_name();
  return pick(PROVIDER_NAMES, provider) ?? m.publish_provider_generic();
}

/** What a host is for, in one line: said under its name where it is neither recommended nor ruled out. */
const PROVIDER_ABOUT: Record<ProviderKind, () => string> = {
  vercel: m.publish_provider_about_vercel,
  do_app: m.publish_provider_about_do_app,
  ssh_docker: m.publish_provider_about_ssh_docker,
  sftp: m.publish_provider_about_sftp,
};
/** The line about a host by its id, or null for an id this module does not know. */
export function providerAbout(provider: string): string | null {
  return pick(PROVIDER_ABOUT, provider)?.() ?? null;
}

/** Why a host cannot be used (`Option.disabled.code`, the `reason` of an `incompatible` blocker). */
const COMPAT: Record<string, () => string> = {
  needs_server_process: m.publish_compat_needs_server_process,
  unsupported_runtime: m.publish_compat_unsupported_runtime,
  needs_persistent_disk: m.publish_compat_needs_persistent_disk,
  needs_background_worker: m.publish_compat_needs_background_worker,
  needs_cron: m.publish_compat_needs_cron,
  needs_websockets: m.publish_compat_needs_websockets,
  no_git_remote: m.publish_compat_no_git_remote,
  not_yet_available: m.publish_compat_not_yet_available,
};
/** The same requirements said as a doubt: a `please_check` warning (a guessed or soft requirement). */
const COMPAT_MAYBE: Record<string, () => string> = {
  needs_server_process: m.publish_compat_maybe_needs_server_process,
  unsupported_runtime: m.publish_compat_maybe_unsupported_runtime,
  needs_persistent_disk: m.publish_compat_maybe_needs_persistent_disk,
  needs_background_worker: m.publish_compat_maybe_needs_background_worker,
  needs_cron: m.publish_compat_maybe_needs_cron,
  needs_websockets: m.publish_compat_maybe_needs_websockets,
};

/**
 * Why a host does not fit the project, from the code of an option's `disabled` or of an
 * `incompatible` blocker (analysis/compat.ts, and `not_yet_available` for a host this release does
 * not offer). The `hosting.unavailable` question lists several, comma-joined in `params.reasons`.
 */
export function compatText(code: string): string {
  return (pick(COMPAT, code) ?? m.publish_compat_other)();
}

/** The reasons of `hosting.unavailable` (`params.reasons`, codes joined by commas), each said once, in order. */
export function compatTexts(list: string): string[] {
  const codes = String(list ?? '').split(',').map((code) => code.trim()).filter((code) => code !== '');
  return [...new Set(codes.map(compatText))];
}

/** Why a host is recommended (`Option.recommended.code`, analysis/compat.ts RecommendationReason). */
const RECOMMENDATIONS: Record<string, () => string> = {
  static_site: m.publish_recommend_static_site,
  supported_framework: m.publish_recommend_supported_framework,
  needs_server_process: m.publish_recommend_needs_server_process,
  needs_background_worker: m.publish_recommend_needs_background_worker,
  needs_cron: m.publish_recommend_needs_cron,
  needs_database: m.publish_recommend_needs_database,
  php_app: m.publish_recommend_php_app,
  needs_persistent_disk: m.publish_recommend_needs_persistent_disk,
  no_git_remote: m.publish_recommend_no_git_remote,
  plain_file_site: m.publish_recommend_plain_file_site,
  general_purpose: m.publish_recommend_general_purpose,
};

export function recommendationText(code: string): string {
  return (pick(RECOMMENDATIONS, code) ?? m.publish_recommend_unknown)();
}

/** What a part of a monorepo the web can serve is (`Option.about.code`, analysis/types.ts PackageKind), and one sentence on it. */
const PARTS: Record<string, { name: () => string; about: () => string }> = {
  website: { name: m.publish_part_website, about: m.publish_part_website_about },
  web_app: { name: m.publish_part_web_app, about: m.publish_part_web_app_about },
  server: { name: m.publish_part_server, about: m.publish_part_server_about },
};

/** A part's name and sentence, or null for a kind this page does not know: the screen then shows the folder alone. */
export function partText(code: string): { name: string; about: string } | null {
  const part = pick(PARTS, code);
  return part ? { name: part.name(), about: part.about() } : null;
}

/** The kinds the package question left out, each a plural that fits one package or several. */
const LEFT_OUT_PARTS: Record<string, () => string> = {
  desktop: m.publish_parts_desktop,
  mobile: m.publish_parts_mobile,
  tests: m.publish_parts_tests,
  library: m.publish_parts_library,
};

/** The kinds left out (`leftOut`, comma-joined) as one list in the page's language, or '' for none. */
export function leftOutText(list: string): string {
  const codes = String(list ?? '').split(',').map((code) => code.trim()).filter((code) => code !== '');
  const names = [...new Set(codes.map((code) => (pick(LEFT_OUT_PARTS, code) ?? m.publish_parts_other)()))];
  return new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(names);
}

/** The reason a start of the analysis was refused for (service/analysis.ts refused()). */
const ANALYSIS_FAILURES: Record<string, () => string> = {
  no_commit: m.publish_notice_analysis_failed_no_commit,
  unknown_commit: m.publish_notice_analysis_failed_unknown_commit,
};

const NOTICES: Record<string, (params: Params) => string> = {
  do_setup_required: m.pub_do_notice_setup_required,
  do_docker_required: m.pub_do_notice_docker_required,
  do_recipe_required: m.pub_do_notice_recipe_required,
  do_features_unsupported: m.pub_do_notice_features_unsupported,
  do_environment_required: m.pub_do_notice_environment_required,
  do_build_values_unsupported: m.pub_do_notice_build_values_unsupported,
  do_database_required: m.pub_do_notice_database_required,
  do_permission_denied: m.pub_do_notice_permission_denied,
  do_previous_release_missing: m.pub_do_notice_previous_release_missing,
  do_resource_mismatch: m.pub_do_notice_resource_mismatch,
  do_quote_unavailable: m.pub_do_notice_quote_unavailable,
  do_cost_changed: m.pub_do_notice_cost_changed,
  do_usage_charges: m.pub_do_notice_usage_charges,
  do_code_rollback_only: m.pub_do_notice_code_rollback_only,
  files_setup_required: m.publish_files_notice_setup_required,
  files_static_only: m.publish_files_notice_static_only,
  files_build_recipe_required: m.publish_files_notice_build_recipe_required,
  files_build_values_unsupported: m.publish_files_notice_build_values_unsupported,
  files_build_scope: m.publish_files_notice_build_scope,
  files_partial_switch: m.publish_files_notice_partial_switch,
  files_limited_rollback: m.publish_files_notice_limited_rollback,
  files_previous_release_missing: m.publish_files_notice_previous_release_missing,
  files_permission_denied: m.publish_files_notice_permission_denied,
  files_rollback_conflict: m.publish_files_notice_rollback_conflict,
  ssh_migration_maintenance_required: () => m.publish_ssh_notice_migration_maintenance_required(),
  ssh_mysql_restore_tables: () => m.publish_ssh_notice_mysql_restore_tables(),
  ssh_inspection_required: () => m.publish_ssh_notice_inspection_required(),
  ssh_dns_manual: (params) => m.publish_ssh_notice_dns_manual({ domain: word(params, 'domain'), type: word(params, 'type'), address: word(params, 'address') }),
  ssh_dns_address_unavailable: (params) => m.publish_ssh_notice_dns_address_unavailable({ host: word(params, 'host') }),
  ssh_permission_denied: (params) => m.publish_ssh_notice_permission_denied({ operation: sshOperationLabel(String(params.operation ?? '')) }),
  ssh_database_needs_attention: () => m.publish_ssh_notice_database_needs_attention(),
  ssh_setup_required: () => m.publish_ssh_notice_setup_required(),
  ssh_runner_version: () => m.publish_ssh_notice_runner_version(),
  ssh_os_unsupported: () => m.publish_ssh_notice_os_unsupported(),
  ssh_ports_occupied: () => m.publish_ssh_notice_ports_occupied(),
  ssh_previous_release_missing: () => m.publish_ssh_notice_previous_release_missing(),
  ssh_dockerfile_missing: () => m.publish_ssh_notice_dockerfile_missing(),
  ssh_port_required: () => m.publish_ssh_notice_port_required(),
  ssh_http_test_only: () => m.publish_ssh_notice_http_test_only(),
  ssh_live_domain_required: () => m.publish_ssh_notice_live_domain_required(),
  ssh_database_unsupported: () => m.publish_ssh_notice_database_unsupported(),
  ssh_persistent_path_required: () => m.publish_ssh_notice_persistent_path_required(),
  ssh_migration_invalid: () => m.publish_ssh_notice_migration_invalid(),
  ssh_code_rollback_only: () => m.publish_ssh_notice_code_rollback_only(),
  ssh_operation_unsupported: () => m.publish_ssh_notice_operation_unsupported(),
  ssh_operation_invalid: () => m.publish_ssh_notice_operation_invalid(),
  ssh_outcome_unknown: () => m.publish_ssh_notice_outcome_unknown(),
  application_monitoring_source_required: () => m.publish_notice_application_monitoring_source_required(),
  application_monitoring_preparation_unavailable: () => m.publish_notice_application_monitoring_preparation_unavailable(),
  uncommitted_changes: () => m.publish_notice_uncommitted_changes(),
  missing_secret: (params) => m.publish_notice_missing_secret({ name: word(params, 'name') }),
  no_start_command: () => m.publish_notice_no_start_command(),
  health_path_missing: () => m.publish_notice_health_path_missing(),
  no_lockfile: () => m.publish_notice_no_lockfile(),
  runtime_unpinned: () => m.publish_notice_runtime_unpinned(),
  incompatible: (params) => compatText(String(params.reason ?? '')),
  please_check: (params) => (pick(COMPAT_MAYBE, params.reason) ?? (() => compatText(String(params.reason ?? ''))))(),
  vercel_project_name_missing: () => m.publish_notice_project_name_missing(),
  vercel_project_name_invalid: () => m.publish_notice_project_name_invalid(),
  vercel_account_missing: () => m.publish_notice_account_missing(),
  vercel_signed_out: () => m.publish_notice_signed_out(),
  vercel_other_account: (params) => m.publish_notice_other_account({ name: word(params, 'name') }),
  vercel_project_mismatch: (params) => m.publish_notice_project_mismatch({ name: word(params, 'name') }),
  vercel_project_exists: (params) => m.publish_notice_project_exists({ name: word(params, 'name') }),
  // A run's own notices (`run.notices`): a stop that came too late, in words of what happened anyway (Rulings 98, 102).
  stop_too_late: () => m.publish_notice_stop_too_late(),
  stop_too_late_test: () => m.publish_notice_stop_too_late_test(),
  stop_too_late_rollback: () => m.publish_notice_stop_too_late_rollback(),
  stop_too_late_take_down: () => m.publish_notice_stop_too_late_take_down(),
  take_down_nothing_live: () => m.publish_notice_take_down_nothing_live(),
  take_down_unsupported: () => m.publish_notice_take_down_unsupported(),
  take_down_with_live: () => m.publish_notice_take_down_with_live(),
  take_down_not_created: () => m.publish_notice_take_down_not_created(),
  take_down_permanent: () => m.publish_notice_take_down_permanent(),
  take_down_test_too: () => m.publish_notice_take_down_test_too(),
  take_down_domains: (params) => m.publish_notice_take_down_domains({ names: word(params, 'names') }),
  take_down_address_answers: () => m.publish_notice_take_down_address_answers(),
  plan_kind_unsupported: () => m.publish_notice_plan_kind_unsupported(),
  provider_check_failed: (params) => {
    const reason = reasonText(params.reason as ErrorReason, {}).text;
    // A host this module does not know has no name to put in the sentence; the reason says enough.
    return pick(PROVIDER_NAMES, params.provider) === undefined ? reason : m.publish_notice_provider_check_failed({ provider: providerName(String(params.provider)), reason });
  },
  vercel_needs_live_first: () => m.publish_notice_needs_live_first(),
  provider_link_unknown: () => m.publish_notice_provider_link_unknown(),
  // The server sends the host's display name here ("Vercel"), not its id.
  provider_deploys_on_push: (params) => {
    const provider = params.provider;
    if (typeof provider !== 'string' || provider === '') return m.publish_notice_unknown();
    return params.branch === undefined ? m.publish_notice_publishes_on_push({ provider }) : m.publish_notice_publishes_on_push_branch({ provider, branch: word(params, 'branch') });
  },
  vercel_invalid_env_name: (params) => m.publish_notice_invalid_env_name({ name: word(params, 'name') }),
  checked_through_provider: () => m.publish_notice_checked_through_provider(),
  vercel_rollback_live_only: () => m.publish_notice_rollback_live_only(),
  vercel_nothing_to_roll_back: () => m.publish_notice_nothing_to_roll_back(),
  // Why the analysis could not even start (Ruling 99, M1); a failure while it ran has no reason.
  analysis_failed: (params) => (pick(ANALYSIS_FAILURES, params.reason) ?? m.publish_notice_analysis_failed)(),
  mcp_set_read_only: (params) => m.publish_notice_mcp_set_read_only({ servers: word(params, 'servers') }),
  mcp_not_restricted: (params) => m.publish_notice_mcp_not_restricted({ servers: word(params, 'servers') }),
  // A dns plan's blockers (M2).
  domain_binding_missing: () => m.publish_notice_domain_binding_missing(),
  domain_live_only: () => m.publish_notice_domain_live_only(),
  domain_detached: () => m.publish_notice_domain_detached(),
  domain_publish_first: () => m.publish_notice_domain_publish_first(),
  domain_invalid: () => m.publish_notice_domain_invalid(),
  domain_not_on_vercel_dns: () => m.publish_notice_domain_not_on_vercel_dns(),
  domain_records_unknown: () => m.publish_notice_domain_records_unknown(),
  dns_protected_record: (params) => m.publish_notice_dns_protected_record({ type: word(params, 'type'), name: word(params, 'name') }),
  vercel_dns_system_record: (params) => m.publish_notice_vercel_dns_system_record({ name: word(params, 'name') }),
  vercel_dns_zone_unlisted: (params) => m.publish_notice_vercel_dns_zone_unlisted({ zone: word(params, 'zone') }),
  mail_on_apex: (params) => mailOnApexText(word(params, 'domain'), mailParams(params)),
  dns_zone_changed: (params) => m.publish_notice_dns_zone_changed({ name: word(params, 'name') }),
  domain_redirect_apex_only: () => m.publish_notice_domain_redirect_apex_only(),
};

/**
 * A warning or a blocker of a plan, or a notice of the wizard (`PlanNotice`), in plain words. The
 * text does not say which of the two it is: the list it sits in does.
 */
export function noticeText(code: string, params: Params = {}): string {
  return (pick(NOTICES, code) ?? m.publish_notice_unknown)(params);
}

// ------------------------------------------------------------------ costs and resources

function amountText(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(getLocale(), { style: 'currency', currency }).format(amount);
  } catch {
    // A currency code Intl does not know: the number in the page's format, the code as it came.
    return `${new Intl.NumberFormat(getLocale()).format(amount)} ${currency}`.trim();
  }
}

/** A moment (a price fetched, a step started, a version published): day and time in the page's language; the server's text when it is no time. */
export function momentText(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

const COST_ITEMS: Record<string, () => string> = {
  do_app: m.pub_do_cost_app,
  do_registry: m.pub_do_cost_registry,
  do_existing_database: m.pub_do_cost_database,
  do_usage: m.pub_do_cost_usage,
  file_hosting: m.publish_files_cost,
  ssh_server: () => m.publish_ssh_cost_server(),
  vercel_usage: m.publish_cost_item_vercel_usage,
  vercel_pro: m.publish_cost_item_vercel_pro,
};
const COST_PERIODS: Record<string, (inputs: { amount: string; source: string; time: string }) => string> = {
  month: m.publish_cost_fixed_month,
  year: m.publish_cost_fixed_year,
  once: m.publish_cost_fixed_once,
};

/**
 * One cost line of a plan (design D23): "what: how much". A price shows its amount with the
 * currency, the period and when and where it was fetched; usage-based and billed-elsewhere lines say
 * so; anything else, and a price without a real amount, says "not known" and never 0.
 */
export function costText(line: CostLine): string {
  const item = (pick(COST_ITEMS, line.item) ?? m.publish_cost_item_other)();
  switch (line.kind) {
    case 'fixed': {
      if (typeof line.amount !== 'number' || !Number.isFinite(line.amount) || line.amount < 0) break;
      const rawSource = String(line.source ?? '').trim();
      const source = ['digitalocean:apps/propose', 'digitalocean:registries/options'].includes(rawSource) ? 'DigitalOcean' : rawSource; // i18n-ignore: provider product name
      const inputs = { amount: amountText(line.amount, String(line.currency ?? '')), source: source || m.publish_param_unknown(), time: momentText(String(line.fetchedAt ?? '')) || m.publish_param_unknown() };
      return m.publish_cost_line({ item, cost: (pick(COST_PERIODS, line.period) ?? m.publish_cost_fixed_plain)(inputs) });
    }
    case 'usage_based':
      return m.publish_cost_line({ item, cost: m.publish_cost_usage_based() });
    case 'billed_elsewhere':
      // This line names what is billed and by whom; a label in front would say it twice.
      return line.item === 'vercel_pro' ? m.publish_cost_billed_elsewhere_vercel_pro() : m.publish_cost_line({ item, cost: m.publish_cost_billed_elsewhere() });
    default:
      break;
  }
  return m.publish_cost_line({ item, cost: m.publish_cost_unknown() });
}

/** `${item}:${action}` of a planned resource change (ResourceChange). */
const RESOURCES: Record<string, (name: string) => string> = {
  'do_app:create': (name) => m.pub_do_resource_app({ name }),
  'do_app:change': (name) => m.pub_do_resource_app({ name }),
  'do_registry:create': (name) => m.pub_do_resource_registry({ name }),
  'do_registry:change': (name) => m.pub_do_resource_registry({ name }),
  'do_database:create': (name) => m.pub_do_resource_database({ name }),
  'do_database:change': (name) => m.pub_do_resource_database({ name }),
  'file_hosting:create': (name) => m.publish_files_resource({ name }),
  'file_hosting:change': (name) => m.publish_files_resource({ name }),
  'ssh_persistent_storage:change': (name) => m.publish_ssh_resource_persistent_storage({ name }),
  'ssh_database:create': (name) => m.publish_ssh_resource_database({ name }),
  'ssh_database:change': (name) => m.publish_ssh_resource_database({ name }),
  'ssh_operation:change': sshOperationLabel,
  'ssh_operation:remove': sshOperationLabel,
  'ssh_runtime:create': (name) => m.publish_ssh_resource_runtime({ name }),
  'ssh_runtime:change': (name) => m.publish_ssh_resource_runtime({ name }),
  'ssh_application:create': (name) => m.publish_ssh_resource_application({ name }),
  'ssh_application:change': (name) => m.publish_ssh_resource_application({ name }),
  'ssh_application:remove': (name) => m.publish_ssh_resource_application_remove({ name }),
  'vercel_project:remove': (name) => m.publish_resource_vercel_project_remove({ name }),
  'vercel_project:create': (name) => m.publish_resource_vercel_project_create({ name }),
  'vercel_env:change': (name) => m.publish_resource_vercel_env_change({ name }),
  'vercel_deployment:create': (name) => m.publish_resource_vercel_upload_create({ name }),
  'vercel_alias:change': (name) => m.publish_resource_vercel_alias_change({ name }),
  'vercel_protection_bypass:create': (name) => m.publish_resource_vercel_protection_bypass_create({ name }),
  // The earlier release is named by an id of the provider's; the sentence does not need it.
  'vercel_production:change': () => m.publish_resource_vercel_production_change(),
  // A domain on the Vercel project (M2); the redirect is named by the host that redirects.
  'vercel_domain:create': (name) => m.publish_resource_vercel_domain_create({ name }),
  'vercel_domain:remove': (name) => m.publish_resource_vercel_domain_remove({ name }),
  'vercel_domain_redirect:change': (name) => m.publish_resource_vercel_domain_redirect_change({ name }),
  // An apex kept with the current host for its mail: Vercel's redirect on it takes effect once it points here (R24).
  'vercel_domain_redirect_waiting:change': (name) => m.publish_resource_vercel_domain_redirect_waiting_change({ name }),
};
const RESOURCE_ACTIONS: Record<string, (name: string) => string> = {
  create: (name) => m.publish_resource_create({ name }),
  change: (name) => m.publish_resource_change({ name }),
  remove: (name) => m.publish_resource_remove({ name }),
};

/** A planned change of a resource ("Create the Vercel project my-app"). Whether it is paid is the plan screen's to mark. */
export function resourceText(change: ResourceChange): string {
  const name = String(change.name ?? '').trim() || m.publish_param_unknown();
  const known = pick(RESOURCES, `${change.item}:${change.action}`) ?? pick(RESOURCE_ACTIONS, change.action) ?? RESOURCE_ACTIONS.change!;
  return known(name);
}

// ------------------------------------------------------------------ the rest of a plan

const DOWNTIME: Record<DeploymentPlan['downtime'], () => string> = {
  none: m.publish_downtime_none,
  brief: m.publish_downtime_brief,
  unknown: m.publish_downtime_unknown,
};
/** Whether the app may be unreachable while the plan runs (`plan.downtime`); a value it does not know reads as not known. */
export function downtimeText(downtime: DeploymentPlan['downtime']): string {
  return (pick(DOWNTIME, downtime) ?? m.publish_downtime_unknown)();
}

const ROLLBACK: Record<DeploymentPlan['rollbackPlan']['capability'], () => string> = {
  code: m.publish_rollback_code,
  files_limited: m.publish_rollback_files_limited,
  none: m.publish_rollback_none,
};
/** What can be put back after the plan ran (`plan.rollbackPlan.capability`, a target's `rollback`). */
export function rollbackText(capability: DeploymentPlan['rollbackPlan']['capability']): string {
  return (pick(ROLLBACK, capability) ?? m.publish_rollback_none)();
}

type MigrationClass = NonNullable<DeploymentPlan['migrationPlan']>['class'];
const MIGRATIONS: Record<MigrationClass, () => string> = {
  none: m.publish_migration_none,
  backward_compatible: m.publish_migration_backward_compatible,
  destructive: m.publish_migration_destructive,
};
/** What the plan does to the database (`plan.migrationPlan`; none at all is "not changed"). An unknown class is said as the cautious one. */
export function migrationText(migration: DeploymentPlan['migrationPlan']): string {
  if (migration === null) return m.publish_migration_none();
  return (pick(MIGRATIONS, migration.class) ?? m.publish_migration_destructive)();
}

const EFFECTS: Record<StepEffect, () => string> = {
  none: m.publish_effect_none,
  remote: m.publish_effect_remote,
  paid: m.publish_effect_paid,
  dns: m.publish_effect_dns,
  destructive: m.publish_effect_destructive,
};
/** What a planned step changes (`PlannedStep.effect`). An effect it does not know is said as one that changes something. */
export function effectText(effect: StepEffect): string {
  return (pick(EFFECTS, effect) ?? m.publish_effect_remote)();
}

/** The mark of a planned resource change: paid or free (design §6.1). */
export function paidText(paid: boolean): string {
  return paid ? m.publish_paid_mark() : m.publish_free_mark();
}

/** The analysis fields the summary asks the person to check (Ruling 87, wizard.ts CHECKED_FIELDS). */
const FIELDS: Record<string, () => string> = {
  runtime: m.publish_field_runtime,
  framework: m.publish_field_framework,
  build: m.publish_field_build,
  start: m.publish_field_start,
  outputDir: m.publish_field_output_dir,
  database: m.publish_field_database,
};
/** A field of the analysis in words ("the build command"); one it does not know is "a setting". */
export function fieldText(field: string): string {
  return (pick(FIELDS, field) ?? m.publish_field_other)();
}

// ------------------------------------------------------------------ steps, states, phases

/** The steps the Vercel adapter plans (adapters/vercel.ts STEP). */
const STEP_KEYS: Record<string, () => string> = {
  'do.build': m.pub_do_step_build,
  'do.registry': m.pub_do_step_registry,
  'do.push': m.pub_do_step_push,
  'do.create': m.pub_do_step_create,
  'do.create_db': m.pub_do_step_create_db,
  'do.update': m.pub_do_step_update,
  'do.update_db': m.pub_do_step_update_db,
  'do.update_create_db': m.pub_do_step_update_create_db,
  'do.verify': m.pub_do_step_verify,
  'do.rollback': m.pub_do_step_rollback,
  'files.build': m.publish_files_step_build,
  'files.backup': m.publish_files_step_backup,
  'files.upload': m.publish_files_step_upload,
  'files.release': m.publish_files_step_release,
  'files.verify': m.publish_files_step_verify,
  'files.rollback': m.publish_files_step_rollback,
  'ssh.preflight': () => m.publish_ssh_step_preflight(),
  'ssh.bootstrap': () => m.publish_ssh_step_bootstrap(),
  'ssh.setup_verify': () => m.publish_ssh_step_setup_verify(),
  'ssh.upload': () => m.publish_ssh_step_upload(),
  'ssh.database': () => m.publish_ssh_step_database(),
  'ssh.prepare': () => m.publish_ssh_step_prepare(),
  'ssh.backup': () => m.publish_ssh_step_backup(),
  'ssh.migrate': () => m.publish_ssh_step_migrate(),
  'ssh.release': () => m.publish_ssh_step_release(),
  'ssh.verify': () => m.publish_ssh_step_verify(),
  'ssh.rollback': () => m.publish_ssh_step_rollback(),
  'ssh.take_down': () => m.publish_ssh_step_take_down(),
  'ssh.operation': () => m.publish_ssh_step_operation(),
  'ssh.operation_verify': () => m.publish_ssh_step_setup_verify(),
  'vercel.preflight': m.publish_step_vercel_preflight,
  'vercel.project': m.publish_step_vercel_project,
  'vercel.env': m.publish_step_vercel_env,
  'vercel.bypass': m.publish_step_vercel_bypass,
  'vercel.upload': m.publish_step_vercel_upload,
  'vercel.release': m.publish_step_vercel_release,
  'vercel.alias': m.publish_step_vercel_alias,
  'vercel.rollback': m.publish_step_vercel_rollback,
  'vercel.verify': m.publish_step_vercel_verify,
  'vercel.domain_add': m.publish_step_vercel_domain_add,
  'vercel.domain_redirect': m.publish_step_vercel_domain_redirect,
  'vercel.domain_records': m.publish_step_vercel_domain_records,
  'vercel.dns_apply': m.publish_step_vercel_dns_apply,
  'vercel.domain_detach': m.publish_step_vercel_domain_detach,
  'vercel.take_down': m.publish_step_vercel_take_down,
};
const STEP_KINDS: Record<StepKind, () => string> = {
  preflight: m.publish_step_kind_preflight,
  build: m.publish_step_kind_build,
  prepare_resources: m.publish_step_kind_prepare_resources,
  backup: m.publish_step_kind_backup,
  upload: m.publish_step_kind_upload,
  push: m.publish_step_kind_push,
  settings: m.publish_step_kind_settings,
  migrate: m.publish_step_kind_migrate,
  release: m.publish_step_kind_release,
  verify_app: m.publish_step_kind_verify_app,
  domain_dns: m.publish_step_kind_domain_dns,
  verify_https: m.publish_step_kind_verify_https,
};

/** The title of a step in a plan or a run: its own words by `key`, else by its kind, else "Step". */
export function stepTitle(kind: StepKind, key: string): string {
  return (pick(STEP_KEYS, key) ?? pick(STEP_KINDS, kind) ?? m.publish_step_unknown)();
}

const CARD_STATES: Record<CardState, () => string> = {
  live: m.publish_state_live,
  updating: m.publish_state_updating,
  needs_attention: m.publish_state_needs_attention,
  offline: m.publish_state_offline,
  ready: m.publish_state_ready,
  not_set_up: m.publish_state_not_set_up,
};
const RUN_STATES: Record<RunState, () => string> = {
  running: m.publish_run_state_running,
  verifying: m.publish_run_state_verifying,
  needs_decision: m.publish_run_state_needs_decision,
  succeeded: m.publish_run_state_succeeded,
  partially_succeeded: m.publish_run_state_partially_succeeded,
  failed: m.publish_run_state_failed,
  cancel_requested: m.publish_run_state_cancel_requested,
  cancelled: m.publish_run_state_cancelled,
  rolling_back: m.publish_run_state_rolling_back,
  rolled_back: m.publish_run_state_rolled_back,
};
const STEP_STATES: Record<StepState, () => string> = {
  pending: m.publish_step_state_pending,
  running: m.publish_step_state_running,
  waiting_user: m.publish_step_state_waiting_user,
  waiting_provider: m.publish_step_state_waiting_provider,
  succeeded: m.publish_step_state_succeeded,
  failed: m.publish_step_state_failed,
  skipped: m.publish_step_state_skipped,
  outcome_unknown: m.publish_step_state_outcome_unknown,
};

/*
 * States as text (the page also colours them, but status is always text too, design §9.6). A run and
 * a step share `running`, `succeeded` and `failed` and word them their own way ("Published" for a
 * run, "Done" for a step), so each has a function of its own. A state a function does not know reads
 * "State not known".
 */

/** An environment's card on the overview: Live, Updating, Needs attention, Ready, Not set up. */
export function cardStateText(state: CardState): string {
  return (pick(CARD_STATES, state) ?? m.publish_state_unknown)();
}

/** A publish run ("Publishing", "Published", "Needs your decision"…). */
export function runStateText(state: RunState): string {
  return (pick(RUN_STATES, state) ?? m.publish_state_unknown)();
}

/** A step of a run ("Waiting", "Running", "Done", "Result not known"…). */
export function stepStateText(state: StepState): string {
  return (pick(STEP_STATES, state) ?? m.publish_state_unknown)();
}

// ------------------------------------------------------------------ a domain (M2)

/** A domain run's state: never "Publishing" or "Published" (Ruling 13); the states a run of any kind shares are worded as they are. */
const DOMAIN_RUN_STATES: Partial<Record<RunState, () => string>> = {
  running: m.publish_domain_run_state_running,
  succeeded: m.publish_domain_run_state_succeeded,
  partially_succeeded: m.publish_domain_run_state_partially_succeeded,
};
export function domainRunStateText(state: RunState): string {
  const own = pick(DOMAIN_RUN_STATES, state);
  return own ? own() : runStateText(state);
}

/**
 * Whether the domain is on the Vercel project: connected, refused, or, with the ownership TXT Vercel asked for, waiting
 * for that record, or, once it is in place, to be connected again (I4).
 */
export function attachStateText(binding: Pick<DomainBindingView, 'attachState' | 'ownership' | 'ownershipInPlace'>): string {
  if (binding.attachState === 'attached') return m.publish_domain_attach_attached();
  if (binding.attachState === 'failed') return m.publish_domain_attach_failed();
  if (binding.ownershipInPlace) return m.publish_domain_attach_ownership_set();
  return binding.ownership ? m.publish_domain_attach_ownership() : m.publish_domain_attach_not_attached();
}

const DNS_STATES: Record<DnsState, () => string> = {
  ok: m.publish_domain_dns_ok,
  // Right at the zone's own nameservers, not yet at the public resolvers: never "wrong" (Review Focus 3).
  propagating: m.publish_domain_dns_propagating,
  wrong: m.publish_domain_dns_wrong,
  missing: m.publish_domain_dns_missing,
  unknown: m.publish_domain_dns_unknown,
};
export function dnsStateText(state: DnsState): string {
  return (pick(DNS_STATES, state) ?? m.publish_domain_dns_unknown)();
}

const TLS_STATES: Record<TlsState, () => string> = {
  ok: m.publish_domain_tls_ok,
  pending: m.publish_domain_tls_pending,
  failed: m.publish_domain_tls_failed,
  unknown: m.publish_domain_tls_unknown,
};
export function tlsStateText(state: TlsState): string {
  return (pick(TLS_STATES, state) ?? m.publish_domain_tls_unknown)();
}

const HTTPS_PROBLEMS: Record<string, (params: Params) => string> = {
  no_certificate: () => m.publish_domain_https_no_certificate(),
  name_mismatch: () => m.publish_domain_https_name_mismatch(),
  expired: () => m.publish_domain_https_expired(),
  not_reachable: () => m.publish_domain_https_not_reachable(),
  bad_status: (params) => (params.status === undefined ? m.publish_domain_https_bad_status_plain() : m.publish_domain_https_bad_status({ status: word(params, 'status') })),
};
/** Why HTTPS does not work at an address (yet) (domains/checks.ts HttpsProblem), with its status when the address answered. */
export function httpsProblemText(code: string, params: Params = {}): string {
  return (pick(HTTPS_PROBLEMS, code) ?? (() => m.publish_domain_https_unknown()))(params);
}

export type DomainTone = 'ok' | 'pending' | 'bad' | 'waiting';
/**
 * A domain in a word, for the card and the lists: still looked up, not connected, waiting for its
 * ownership record, for DNS or for HTTPS, working, or what needs the person (a refused attach, a wrong
 * record, a certificate that failed). `tone` colours it; the word says the same.
 */
export function bindingStateText(binding: Pick<DomainBindingView, 'detection' | 'facts' | 'attachState' | 'ownership' | 'ownershipInPlace' | 'dnsState' | 'tlsState'>): { text: string; tone: DomainTone } {
  if (binding.attachState === 'failed') return { text: m.publish_state_needs_attention(), tone: 'bad' };
  if (binding.detection === 'pending' && binding.facts === null) return { text: m.publish_domain_state_checking(), tone: 'waiting' };
  if (binding.detection === 'could_not_check' && binding.facts === null) return { text: m.publish_domain_state_could_not_check(), tone: 'bad' };
  if (binding.attachState !== 'attached') {
    // The ownership TXT in place: the person's next step is to connect it again (I4).
    if (binding.ownershipInPlace) return { text: m.publish_domain_state_ownership_set(), tone: 'pending' };
    return binding.ownership ? { text: m.publish_domain_state_waiting_ownership(), tone: 'pending' } : { text: m.publish_domain_attach_not_attached(), tone: 'waiting' };
  }
  if (binding.dnsState === 'wrong' || binding.tlsState === 'failed') return { text: m.publish_state_needs_attention(), tone: 'bad' };
  if (binding.dnsState !== 'ok' && binding.dnsState !== 'propagating') return { text: m.publish_domain_state_waiting_dns(), tone: 'waiting' };
  if (binding.dnsState === 'propagating') return { text: m.publish_domain_state_waiting_dns(), tone: 'pending' };
  if (binding.tlsState !== 'ok') return { text: m.publish_domain_state_waiting_https(), tone: 'pending' };
  return { text: m.publish_domain_state_working(), tone: 'ok' };
}

const PHASES: Record<Phase, () => string> = {
  project: m.publish_phase_project,
  hosting: m.publish_phase_hosting,
  connect: m.publish_phase_connect,
  domain: m.publish_phase_domain,
  review: m.publish_phase_review,
  publish: m.publish_phase_publish,
};

/** A phase of the wizard's progress bar (spec §3.0). */
export function phaseText(phase: Phase): string {
  return (pick(PHASES, phase) ?? m.publish_phase_unknown)();
}

// ------------------------------------------------------------------ the project summary

/** The names of the frameworks the analysis can name (analysis/detect.ts FRAMEWORKS); a framework the agent names is already a name. */
const FRAMEWORK_NAMES: Record<string, string> = {
  next: 'Next.js', // i18n-ignore: a product name
  nuxt: 'Nuxt', // i18n-ignore: a product name
  astro: 'Astro', // i18n-ignore: a product name
  sveltekit: 'SvelteKit', // i18n-ignore: a product name
  remix: 'Remix', // i18n-ignore: a product name
  laravel: 'Laravel', // i18n-ignore: a product name
  symfony: 'Symfony', // i18n-ignore: a product name
  wordpress: 'WordPress', // i18n-ignore: a product name
  django: 'Django', // i18n-ignore: a product name
  flask: 'Flask', // i18n-ignore: a product name
  fastapi: 'FastAPI', // i18n-ignore: a product name
  rails: 'Ruby on Rails', // i18n-ignore: a product name
  gatsby: 'Gatsby', // i18n-ignore: a product name
  docusaurus: 'Docusaurus', // i18n-ignore: a product name
  eleventy: 'Eleventy', // i18n-ignore: a product name
  angular: 'Angular', // i18n-ignore: a product name
  cra: 'Create React App', // i18n-ignore: a product name
  'vue-cli': 'Vue CLI', // i18n-ignore: a product name
  vite: 'Vite', // i18n-ignore: a product name
  nestjs: 'NestJS', // i18n-ignore: a product name
  fastify: 'Fastify', // i18n-ignore: a product name
  hono: 'Hono', // i18n-ignore: a product name
  express: 'Express', // i18n-ignore: a product name
};

interface AppText { plain: () => string; framework: (inputs: { framework: string }) => string }
/** `app_<runtime>`: what the project is. */
const APPS: Record<string, AppText> = {
  static: { plain: m.publish_summary_app_static, framework: m.publish_summary_app_static_framework },
  node: { plain: m.publish_summary_app_node, framework: m.publish_summary_app_node_framework },
  php: { plain: m.publish_summary_app_php, framework: m.publish_summary_app_php_framework },
  python: { plain: m.publish_summary_app_python, framework: m.publish_summary_app_python_framework },
  other: { plain: m.publish_summary_app_other, framework: m.publish_summary_app_other_framework },
};

const DATABASES: Record<string, () => string> = {
  postgres: m.publish_summary_database_postgres,
  mysql: m.publish_summary_database_mysql,
  sqlite: m.publish_summary_database_sqlite,
};
const NOT_FOUND: Record<string, () => string> = {
  start: m.publish_summary_not_found_start,
  output_dir: m.publish_summary_not_found_output_dir,
};

const SUMMARIES: Record<string, (params: Record<string, string>) => string> = {
  choose_package: (params) => m.publish_summary_choose_package({ count: params.count ?? m.publish_param_unknown() }),
  app_unknown: () => m.publish_summary_app_unknown(),
  needs_server_process: () => m.publish_summary_needs_server_process(),
  needs_database: (params) => (pick(DATABASES, params.kind) ?? m.publish_summary_database_other)(),
  needs_file_storage: () => m.publish_summary_file_storage(),
  needs_background_worker: () => m.publish_summary_background_worker(),
  needs_cron: () => m.publish_summary_cron(),
  uses_websockets: () => m.publish_summary_websockets(),
  not_found: (params) => (pick(NOT_FOUND, params.field) ?? m.publish_summary_not_found)(),
};

function summaryClause(code: string, params: Record<string, string>): string {
  const app = code.startsWith('app_') ? pick(APPS, code.slice(4)) : undefined;
  if (app) {
    const framework = params.framework;
    return framework === undefined || framework === '' ? app.plain() : app.framework({ framework: pick(FRAMEWORK_NAMES, framework) ?? framework });
  }
  return (pick(SUMMARIES, code) ?? m.publish_summary_unknown)(params);
}

/**
 * The project summary, one sentence per code in reading order. A guessed item (`certainty: 'guess'`)
 * asks the person to check it; an item nothing speaks to says so (`not_found`).
 */
export function summaryLines(codes: readonly SummaryCode[]): string[] {
  return codes.map(({ code, params = {} }) => {
    const text = summaryClause(code, params);
    return params.certainty === 'guess' ? m.publish_summary_guessed({ text }) : text;
  });
}

/** The project summary as one paragraph. */
export function summaryText(codes: readonly SummaryCode[]): string {
  return summaryLines(codes).join(' ');
}
