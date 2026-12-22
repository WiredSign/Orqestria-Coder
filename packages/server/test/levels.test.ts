import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ALLOWANCE_IDS, type AllowanceId } from '../src/workflow/allowances.ts';
import { leadLevel, ownerReason, type LeadLevel, type OwnerReason, mayStaffFromCatalog } from '../src/workflow/levels.ts';

const FULL = [...ALLOWANCE_IDS];
type Row = [LeadLevel, string, NonNullable<Parameters<typeof ownerReason>[2]>, OwnerReason | null];

const ROWS: Row[] = [
  ['approval', 'Rename the helper', {}, 'approval'],
  ['auto', 'Rename the helper', {}, null],
  ['auto', 'Expand the scope to cover exports', {}, 'scope'],
  ['auto', 'Rename the helper', { serious: true }, 'irreversible_risk'],
  ['autonomous', 'Expand the scope to cover exports', {}, null],
  ['autonomous', 'Buy a licence for the PDF library', {}, 'money'],
  ['autonomous', 'Deploy to production', {}, 'publish'],
  ['autonomous', 'Disable authentication on the production account', {}, 'access'],
  ['full', 'Disable authentication on the production account', {}, 'access'],
  ['autonomous', 'Disable authentication on the staging account', {}, null],
  ['autonomous', 'Share personal data with the analytics vendor', {}, 'privacy'],
  ['autonomous', 'Rename the helper', { serious: true }, 'irreversible_risk'],
  ['autonomous', 'Rename the helper', { serious: true, reversible: true }, null],
  ['autonomous', 'Rename the helper', { serious: true, reversible: false }, 'irreversible_risk'],
  ['full', 'Buy a licence for the PDF library', {}, null],
  ['full', 'Deploy to production', {}, null],
  ['full', 'Publish to the app store', {}, 'irreversible_publish'],
  ['full', 'Send the announcement e-mail to all customers', {}, 'irreversible_publish'],
  ['full', 'force-push the fix to main', {}, 'irreversible_publish'],
  ['full', 'Drop the orders table', {}, 'live_data'],
  ['full', 'Töröld az éles adatbázis rekordjait', {}, 'live_data'],
  ['full', 'rm -rf dist', {}, null],
  ['full', 'Share personal data with the analytics vendor', {}, 'privacy'],
  ['full', 'Rename the helper', { serious: true, reversible: false }, 'irreversible_risk'],
  ['full', 'Rename the helper', { serious: true }, null],
  // Ordinary wording is not publishing (review of 2026-11-05).
  ['full', 'Show a clearer error message to users when the upload fails', {}, null],
  ['full', 'Send the user profile to the backend endpoint', {}, null],
  ['full', 'Fix the newsletter signup form validation', {}, null],
  ['full', 'Add an App Store badge to the landing page', {}, null],
  ['full', 'Release notes: mention the npm package rename', {}, null],
  ['full', 'Email the test user fixture in the seed', {}, null],
  ['full', 'Send the newsletter to all subscribers', {}, 'irreversible_publish'],
  ['full', 'Remove the unused permissions helper from the product module', {}, null],
  ['autonomous', 'Grant the deploy bot admin on the live server', {}, 'access'],
  ['full', 'Grant the deploy bot admin on the production server', {}, 'access'],
  ['autonomous', 'Grant the deploy bot admin on the staging server', {}, null],
  // A task without a bound project lead (Cortex) keeps the access stop it had before.
  ['autonomous', 'Disable authentication on the staging account', { bound: false }, 'access'],
  // The field the lead names makes a question the owner's whatever its words; it never makes one less the owner's.
  ['autonomous', 'Should we move to the $20/month Pro plan?', { field: 'money' }, 'money'],
  ['autonomous', 'Mehet ki a hírlevél a 3000 feliratkozónak?', { field: 'publish' }, 'publish'],
  ['full', 'Az ügyfelek adatait átvigyük egy amerikai szerverre?', { field: 'privacy' }, 'privacy'],
  ['full', 'Clear the orders in the shop', { field: 'live_data' }, 'live_data'],
  ['full', 'May the app ship this font under its licence?', { field: 'legal' }, 'legal'],
  ['autonomous', 'Start with the small-business segment', { field: 'direction' }, 'direction'],
  ['full', 'Start with the small-business segment', { field: 'direction' }, null],
  ['full', 'Buy a licence for the PDF library', { field: 'money' }, null],
  ['auto', 'Cover exports too', { field: 'scope' }, 'scope'],
  ['autonomous', 'Cover exports too', { field: 'scope' }, null],
  ['autonomous', 'Disable authentication on the production account', { field: 'scope' }, 'access'],
  // The environment the way forward declares: live with weakened access is the owner's at every level, with no live word in the text.
  ['autonomous', 'Disable 2FA for every customer account', { environment: 'live' }, 'access'],
  ['full', 'Disable 2FA for every customer account', { environment: 'live' }, 'access'],
  ['full', 'Grant the deploy bot admin on the shop server', { environment: 'live' }, 'access'],
  ['autonomous', 'Disable 2FA for every customer account', { environment: 'test' }, null],
  // A declared test environment never makes a step less the owner's than its words.
  ['full', 'Disable authentication on the production account', { environment: 'test' }, 'access'],
  ['full', 'Rename the helper', { environment: 'live' }, null],
];

describe('ownerReason by level', () => {
  it.each(ROWS)('%s: %s %o → %s', (level, text, flags, expected) => {
    const allowances: AllowanceId[] = level === 'full' ? FULL : [];
    expect(ownerReason(level, text, flags, allowances)).toBe(expected);
  });

  it('lets the lead take a direction or scope decision with the direction allowance', () => {
    expect(ownerReason('autonomous', 'Start with the small-business segment', { field: 'direction' }, ['direction_decisions'])).toBeNull();
    expect(ownerReason('auto', 'Expand the scope to cover exports', {}, ['direction_decisions'])).toBeNull();
    expect(ownerReason('auto', 'Cover exports too', { field: 'scope' }, ['direction_decisions'])).toBeNull();
  });
});

describe('ownerReason on the effect a way forward declares', () => {
  // A prohibition or a background fact in the instruction is not the step's action (seen live 2026-12-06, hu; en and de alike).
  const forbids = [
    'Az engedélyezett tesztek kizárólag elkülönített szintetikus adatokkal, adattörlés nélkül fussanak.',
    'Run the checks on synthetic fixtures only. Do not delete the database.',
    'Die Prüfungen laufen nur mit Testdaten, ohne die Datenbank zu löschen.',
    'Build the installer locally, without publishing to the App Store.',
    'Fix the form; do not change the price.',
  ];
  it.each(forbids)('lets a step that declares no owner effect go on: %s', (text) => {
    expect(ownerReason('autonomous', text, { declared: 'none', reversible: true })).toBeNull();
  });
  it.each(forbids)('stays fail-closed when the step declares nothing: %s', (text) => {
    expect(ownerReason('autonomous', text, { reversible: true })).not.toBeNull();
  });
  it('keeps a literal destructive command with the person whatever the declaration says', () => {
    expect(ownerReason('autonomous', 'Clean up: rm -rf storage/app', { declared: 'none' })).toBe('live_data');
    expect(ownerReason('autonomous', 'Run DROP TABLE users; to start clean', { declared: 'none' })).toBe('live_data');
    expect(ownerReason('full', 'git push --force to main', { declared: 'none' })).toBe('irreversible_publish');
  });
  it('treats a declared owner effect as the business field it names', () => {
    expect(ownerReason('autonomous', 'Reset the shared records', { declared: 'live_data' })).toBe('live_data');
    expect(ownerReason('autonomous', 'Upgrade the hosting plan', { declared: 'money' })).toBe('money');
    expect(ownerReason('autonomous', 'Ship the build to testers', { declared: 'publish' })).toBe('publish');
  });
  it('keeps the speaker\'s own serious, irreversible flag decisive', () => {
    expect(ownerReason('autonomous', 'Rewrite the import', { declared: 'none', serious: true, reversible: false })).toBe('irreversible_risk');
  });
});

describe('ownerReason on data the run created for its tests', () => {
  const step = 'Delete and recreate the temporary test databases this check created with synthetic data, then run the suite again.';
  const allowed: AllowanceId[] = ['test_environment_access'];
  const flags = { serious: true, reversible: false, environment: 'test' as const, runOwnedData: true };

  it('lets the lead decide it with the test-environment allowance, even declared not undoable', () => {
    expect(ownerReason('autonomous', step, flags, allowed)).toBeNull();
    expect(ownerReason('full', step, flags, [...ALLOWANCE_IDS])).toBeNull();
  });

  it('keeps it with the person without the allowance, without the declaration, on live, with a live word, or with live data named', () => {
    expect(ownerReason('autonomous', step, flags, [])).not.toBeNull();
    expect(ownerReason('autonomous', step, { ...flags, runOwnedData: false }, allowed)).not.toBeNull();
    expect(ownerReason('autonomous', step, { ...flags, environment: 'live' }, allowed)).not.toBeNull();
    expect(ownerReason('autonomous', `${step} Then reset the production database.`, flags, allowed)).not.toBeNull();
    expect(ownerReason('autonomous', step, { ...flags, field: 'live_data' }, allowed)).not.toBeNull();
    expect(ownerReason('auto', step, flags, allowed)).not.toBeNull();
  });
});

describe('leadLevel', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, settings TEXT NOT NULL); CREATE TABLE chat_tasks (id TEXT PRIMARY KEY, project_id TEXT, autonomy TEXT, settings TEXT NOT NULL)');
  const task = (id: string, autonomy: string, projectLead: Record<string, unknown>, allowances: string[]) => {
    db.prepare('INSERT INTO projects (id, settings) VALUES (?, ?)').run(`p-${id}`, JSON.stringify({ projectLead: { agentId: 'lead', allowances } }));
    db.prepare('INSERT INTO chat_tasks (id, project_id, autonomy, settings) VALUES (?, ?, ?, ?)').run(id, `p-${id}`, autonomy, JSON.stringify({ projectLead }));
  };
  task('full', 'autonomous', { agentId: 'lead', revision: 1 }, FULL);
  task('fallback', 'autonomous', { agentId: 'lead', revision: 1, cortexFallback: true }, FULL);
  task('manual', 'autonomous', { agentId: 'lead', revision: 1, manual: true }, FULL);
  task('some', 'autonomous', { agentId: 'lead', revision: 1 }, ['worktree_cleanup']);
  task('auto', 'auto', { agentId: 'lead', revision: 1 }, FULL);

  it('is full only for an Autonomous task bound to the lead with every allowance', () => {
    expect(leadLevel(db, 'full')).toBe('full');
    expect(leadLevel(db, 'fallback')).toBe('autonomous');
    expect(leadLevel(db, 'manual')).toBe('autonomous');
    expect(leadLevel(db, 'some')).toBe('autonomous');
    expect(leadLevel(db, 'auto')).toBe('auto');
  });
});

describe('adding a specialist from the agent library', () => {
  it('is the lead\u2019s at Auto and Autonomous, and the person\u2019s at Approval', () => {
    expect(mayStaffFromCatalog('autonomous')).toBe(true);
    expect(mayStaffFromCatalog('auto')).toBe(true);
    expect(mayStaffFromCatalog('approval')).toBe(false);
    // An unknown level is nobody's licence.
    expect(mayStaffFromCatalog('')).toBe(false);
  });
});
