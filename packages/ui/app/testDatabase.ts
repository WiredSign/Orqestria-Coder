/**
 * The approval of a test database: the card a blocked task shows when its tests were not run
 * because they empty the one database their configuration names. The person says that this
 * database is only for the tests; the runtime refuses the application's own database and resumes
 * the run (server boardSettings.ts `approveTestDatabase`).
 */
import { m } from '@orqestria/i18n';
import type { OrqestriaClient, TestDatabase } from '../src/client/api';
import { h, icon } from '../src/dom';
import { errorMessage } from './mcpClis';

type ApprovalClient = Pick<OrqestriaClient, 'approveTestDatabase'>;
type DesktopAppsClient = Pick<OrqestriaClient, 'saveBoardSettings'>;

/** The tests needed a browser the project's protection does not allow: one switch for the project, and the runtime resumes the run. */
export function desktopAppsCard(client: DesktopAppsClient, projectId: string, onAllowed: () => void): HTMLElement {
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const allow = h('button', { type: 'button', class: 'cai-button cai-button--primary cai-button--small' }, icon('bx-window'), m.task_tests_desktop_apps_allow());
  allow.addEventListener('click', async () => {
    allow.disabled = true;
    error.textContent = '';
    try {
      await client.saveBoardSettings(projectId, { desktopApps: true });
      onAllowed();
    } catch (err) {
      error.textContent = errorMessage(err);
    } finally {
      allow.disabled = false;
    }
  });
  return h('div', { class: 'td-keys' },
    h('div', { class: 'td-banner__sub' }, m.task_tests_desktop_apps_hint()),
    h('div', { class: 'td-banner__actions' }, allow),
    error);
}

export function testDatabaseCard(client: ApprovalClient, projectId: string, database: TestDatabase, onApproved: () => void): HTMLElement {
  const error = h('p', { class: 'cai-error', role: 'alert' });
  const approve = h('button', { type: 'button', class: 'cai-button cai-button--primary cai-button--small' }, icon('bx-check-shield'), m.task_tests_database_approve());
  approve.addEventListener('click', async () => {
    approve.disabled = true;
    error.textContent = '';
    try {
      await client.approveTestDatabase(projectId, database);
      onApproved();
    } catch (err) {
      error.textContent = errorMessage(err);
    } finally {
      approve.disabled = false;
    }
  });
  return h('div', { class: 'td-keys' },
    h('div', { class: 'td-banner__sub' }, m.task_tests_database_hint()),
    h('div', { class: 'td-banner__actions' }, approve),
    error);
}
