/** Target-scoped operations. These controls describe the server-enforced policy, never an agent prompt. */
import { m } from '@orqestria/i18n';
import { h } from '../../src/dom';
import type { SshOperation, SshOperationPolicy, SshPermission } from './types';

const OPERATIONS: Record<SshOperation, () => string> = {
  'server.inspect': () => m.publish_ssh_op_inspect(), 'app.logs': () => m.publish_ssh_op_logs(),
  'app.restart': () => m.publish_ssh_op_restart(), 'app.publish': () => m.publish_ssh_op_publish(),
  'app.rollback': () => m.publish_ssh_op_rollback(), 'release.cleanup': () => m.publish_ssh_op_cleanup(),
  'files.delete': () => m.publish_ssh_op_files_delete(), 'app.remove': () => m.publish_ssh_op_remove(),
  'db.read': () => m.publish_ssh_op_db_read(), 'db.write': () => m.publish_ssh_op_db_write(),
  'db.delete': () => m.publish_ssh_op_db_delete(), 'db.schema': () => m.publish_ssh_op_db_schema(),
  'db.backup': () => m.publish_ssh_op_db_backup(), 'db.restore': () => m.publish_ssh_op_db_restore(),
  'db.drop': () => m.publish_ssh_op_db_drop(), 'volume.delete': () => m.publish_ssh_op_volume_delete(),
  'server.bootstrap': () => m.publish_ssh_op_bootstrap(), 'domain.configure': () => m.publish_ssh_op_domain(),
};
const ROUTINE: ReadonlySet<SshOperation> = new Set(['server.inspect', 'app.logs', 'app.restart', 'release.cleanup', 'db.backup']);
const DENIED: ReadonlySet<SshOperation> = new Set(['db.drop', 'volume.delete']);
const SENSITIVE: ReadonlySet<SshOperation> = new Set(['files.delete', 'app.remove', 'db.read', 'db.write', 'db.delete', 'db.schema', 'db.restore', 'db.drop', 'volume.delete']);

export function sshOperationLabel(operation: string): string {
  return Object.hasOwn(OPERATIONS, operation) ? OPERATIONS[operation as SshOperation]() : m.publish_ssh_step_operation();
}

export function recommendedSshPolicy(version = 1): SshOperationPolicy {
  return {
    version,
    operations: Object.fromEntries(Object.keys(OPERATIONS).map((key) => [key, DENIED.has(key as SshOperation) ? 'deny' : ROUTINE.has(key as SshOperation) ? 'allow' : 'ask'])) as Record<SshOperation, SshPermission>,
    backupBeforeMutation: true,
  };
}

function alwaysAsk(version: number): SshOperationPolicy {
  const result = recommendedSshPolicy(version);
  for (const operation of Object.keys(OPERATIONS) as SshOperation[]) {
    if (!DENIED.has(operation)) result.operations[operation] = operation === 'server.inspect' || operation === 'app.logs' ? 'allow' : 'ask';
  }
  return result;
}

export function renderSshPermissions(policy: SshOperationPolicy, onChange: (policy: SshOperationPolicy) => void): HTMLElement {
  let current = structuredClone(policy);
  const root = h('div', { class: 'pub-ssh-permissions' });
  const description = h('p', { class: 'pub-ssh-note', id: 'pub-ssh-policy-description' });
  const preset = h('select', { id: 'pub-ssh-preset', class: 'pub-input', 'aria-describedby': 'pub-ssh-policy-description' },
    h('option', { value: 'recommended' }, m.publish_ssh_preset_recommended()),
    h('option', { value: 'ask' }, m.publish_ssh_preset_ask()),
    h('option', { value: 'custom' }, m.publish_ssh_preset_custom()));
  const same = (value: SshOperationPolicy): boolean => Object.keys(OPERATIONS).every((key) => value.operations[key as SshOperation] === current.operations[key as SshOperation]) && value.backupBeforeMutation === current.backupBeforeMutation;
  preset.value = same(recommendedSshPolicy(current.version)) ? 'recommended' : same(alwaysAsk(current.version)) ? 'ask' : 'custom';
  const details = h('details', { class: 'pub-ssh-details' }, h('summary', {}, m.publish_ssh_permissions_details()));
  const rows = h('div', { class: 'pub-ssh-permission-rows' });
  const warning = h('p', { class: 'pub-ssh-note pub-ssh-warning', role: 'status' });
  const backup = h('input', { type: 'checkbox', id: 'pub-ssh-backup' });
  const sync = (): void => {
    description.textContent = preset.value === 'recommended' ? m.publish_ssh_preset_recommended_about() : preset.value === 'ask' ? m.publish_ssh_preset_ask_about() : m.publish_ssh_preset_custom_about();
    warning.textContent = [...SENSITIVE].some((key) => current.operations[key] === 'allow') ? m.publish_ssh_automatic_sensitive() : '';
    backup.checked = current.backupBeforeMutation;
    for (const select of rows.querySelectorAll<HTMLSelectElement>('select')) select.value = current.operations[select.dataset.operation as SshOperation];
  };
  for (const [operation, label] of Object.entries(OPERATIONS) as Array<[SshOperation, () => string]>) {
    const id = `pub-ssh-permission-${operation.replace('.', '-')}`;
    const select = h('select', { id, 'data-operation': operation, class: 'pub-input' },
      h('option', { value: 'allow' }, m.publish_ssh_permission_auto()),
      h('option', { value: 'ask' }, m.publish_ssh_permission_ask()),
      h('option', { value: 'deny' }, m.publish_ssh_permission_deny()));
    select.addEventListener('change', () => {
      current.operations[operation] = select.value as SshPermission;
      preset.value = 'custom'; sync(); onChange(structuredClone(current));
    });
    rows.append(h('div', { class: 'pub-ssh-permission-row' }, h('label', { for: id }, label()), select));
  }
  preset.addEventListener('change', () => {
    if (preset.value !== 'custom') current = preset.value === 'recommended' ? recommendedSshPolicy(current.version) : alwaysAsk(current.version);
    else details.open = true;
    sync(); onChange(structuredClone(current));
  });
  backup.addEventListener('change', () => {
    current.backupBeforeMutation = backup.checked; preset.value = 'custom'; sync(); onChange(structuredClone(current));
  });
  details.append(rows, h('label', { class: 'pub-ssh-check', for: backup.id }, backup, h('span', {}, m.publish_ssh_backup_before())),
    h('p', { class: 'pub-ssh-note' }, m.publish_ssh_backup_about()));
  root.append(h('label', { for: preset.id }, m.publish_ssh_permissions_preset()), preset, description,
    h('p', { class: 'pub-ssh-scope' }, m.publish_ssh_permission_scope()),
    h('p', { class: 'pub-ssh-scope' }, m.publish_ssh_app_access()), details, warning);
  sync();
  return root;
}
