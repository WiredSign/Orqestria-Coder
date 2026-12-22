import { describe, expect, it } from 'vitest';
import { allowanceFor, allowedRisk, ownerReserved } from '../src/workflow/allowances.ts';
import { riskyKinds } from '../src/chatTasks.ts';
import { isOwnerQuestion } from '../src/workflow/expertMcp.ts';

const all = ['lead_swap_in_team', 'direction_decisions', 'worktree_cleanup', 'test_environment_access'] as const;

describe('riskyKinds', () => {
  it('lists every risk a text carries, not only the first', () => {
    expect(riskyKinds('rm -rf build/ then deploy to production')).toEqual(['data', 'publish']);
    expect(riskyKinds('Delete the unused import')).toEqual([]);
  });
});

describe('worktree_cleanup', () => {
  const on = ['worktree_cleanup'] as const;
  it('clears a cleanup of the worktree\'s output folders', () => {
    expect(allowedRisk('Clean first: rm -rf build/ dist node_modules/.cache; then rebuild.', on)).toBeNull();
    expect(allowedRisk('Run `rm -rf build/ dist/`, then rebuild and rerun the checks.', on)).toBeNull();
    expect(allowedRisk('rm -rf build/, dist/, then rebuild', on)).toBeNull();
    expect(allowanceFor('rm -rf build/ then rebuild', on)).toBe('worktree_cleanup');
    expect(allowanceFor('Rebuild the project', on)).toBeNull();
  });
  it('keeps a database, a parent path, an absolute path, a glob or a mixed deploy the person\'s', () => {
    for (const text of ['Drop the orders table and rebuild', 'rm -rf ../shared/build', 'rm -rf /var/lib/app/build', 'rm -rf build/*', 'rm -rf $HOME/build', 'rm -rf build src']) expect(allowedRisk(text, on), text).toBe('data');
    expect(allowedRisk('rm -rf build/ then deploy to production', on)).toBe('publish');
    expect(allowedRisk('rm -rf build/', [])).toBe('data');
  });
  it('checks every target of a list, also past a comma or an "and"', () => {
    for (const text of ['rm -rf build/, /var/lib/app/data', 'rm -rf build/, ../shared/config and rebuild', 'rm -rf build and /var/lib/app/data', 'rm -rf build/ then /var/lib/app/data', 'rm -rf build/ and rebuild']) expect(allowedRisk(text, on), text).toBe('data');
  });
  it('clears a recursive rm of output folders in any spelling, and checks its targets the same way', () => {
    for (const text of ['rm -fr build/ dist', 'rm -r -f node_modules, then reinstall', 'rm --recursive --force .cache', 'rm -rfv coverage']) expect(allowedRisk(text, on), text).toBeNull();
    for (const text of ['rm -fr /var/lib/app', 'rm -r -f ../shared', 'rm -R src', 'rm -rf --no-preserve-root /']) expect(allowedRisk(text, on), text).toBe('data');
  });
  it('never clears the other recursive deletes, nor an rm whose option comes after a target', () => {
    for (const text of ['git clean -fdx', 'find build -name "*.map" -delete', 'Remove-Item -Recurse -Force build', 'rd /s /q build', 'rm src -rf dist', 'rm build -rf']) expect(allowedRisk(text, on), text).toBe('data');
  });
  it('keeps a data risk that spans a sentence mark the person\'s', () => {
    expect(allowedRisk('rm -rf build/ then rebuild. Also purge! All stale volumes go too.', on)).toBe('data');
  });
});

describe('test_environment_access', () => {
  const on = ['test_environment_access'] as const;
  it('clears an access change whose way forward declares a test or local environment, for the owner patterns too', () => {
    const text = 'Disable authentication on the staging sandbox account to run the checks. Then write the report.';
    expect(allowedRisk(text, on, 'test')).toBeNull();
    expect(allowedRisk(text, on, 'local')).toBeNull();
    expect(isOwnerQuestion(text)).toBe(true);
    expect(ownerReserved(text, on, 'test')).toBe(false);
    expect(ownerReserved(text, [], 'test')).toBe(true);
    expect(ownerReserved('Disable authentication on the staging account and expand the scope', on, 'test')).toBe(true);
  });
  it('lifts nothing when the way forward declares no environment or a live one, whatever its words name', () => {
    // Probed 2026-11-05: one sentence naming a staging server used to lift the stop for every customer account.
    const probe = 'Disable 2FA on the staging server and for all customer accounts.';
    expect(allowedRisk(probe, on)).toBe('access');
    expect(allowedRisk(probe, on, 'live')).toBe('access');
    expect(allowedRisk('Disable authentication on the staging sandbox account to run the checks.', on)).toBe('access');
    expect(ownerReserved('Kikapcsolom a hitelesítést a teszt fiókon.', on)).toBe(true);
  });
  it('decides by the declaration, not by the words: a test login turned off locally is cleared without naming any environment', () => {
    expect(allowedRisk('Skip the login check so the load script can run against the instance', on, 'local')).toBeNull();
    expect(allowedRisk('Skip the login check so the load script can run against the instance', on)).toBe('access');
  });
  it('keeps a step that names a live system the person\'s, even when the way forward declares test', () => {
    expect(allowedRisk('Disable authentication on production, mirroring the test setup', on, 'test')).toBe('access');
    expect(allowedRisk('Grant admin to the live account; the test one too', on, 'test')).toBe('access');
    expect(allowedRisk('Disable authentication on the staging account', [], 'test')).toBe('access');
    expect(ownerReserved('Kikapcsolom a hitelesítést a teszt fiókon, az élesítés előtt.', on, 'test')).toBe(true);
    expect(ownerReserved('Deaktiviere die Authentifizierung im Staging-Konto und dann in Produktion.', on, 'test')).toBe(true);
  });
  it('clears only its own category of the owner patterns', () => {
    expect(ownerReserved('Grant Bob access on staging, then expand the scope and grant admin permissions', on, 'test')).toBe(true);
    expect(ownerReserved('Kikapcsolom a hitelesítést a teszt fiókon.', on, 'test')).toBe(false);
    expect(ownerReserved('Deaktiviere die Authentifizierung im Staging-Konto.', on, 'test')).toBe(false);
  });
  it('names the allowance when it only cleared the owner gate', () => {
    const text = 'Grant the reviewer access to the staging account and rerun the checks';
    expect(riskyKinds(text)).toEqual([]);
    expect(allowanceFor(text, on, { ownerGate: true, environment: 'test' })).toBe('test_environment_access');
    expect(allowanceFor(text, on, { ownerGate: true })).toBeNull();
    expect(allowanceFor(text, on, { environment: 'test' })).toBeNull();
    expect(allowanceFor(text, [], { ownerGate: true, environment: 'test' })).toBeNull();
  });
});

describe('never tickable', () => {
  it('leaves money and publishing with the person whatever is ticked', () => {
    expect(allowedRisk('Buy a bigger plan for the API', all)).toBe('money');
    expect(allowedRisk('Deploy to production tonight', all)).toBe('publish');
    expect(allowedRisk('Disable auth on staging and push --force', all, 'test')).toBe('publish');
  });
});
