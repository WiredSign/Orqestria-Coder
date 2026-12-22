/** The one installation script used by both SSH provisioning and the copyable console fallback. */
import { readFileSync } from 'node:fs';
import { m } from '@orqestria/i18n';
import { DomainError } from '../../errors.ts';
import { sshNamespace, sshPrincipal, type SshConnection } from './connection.ts';

declare const __ORQESTRIA_BUNDLED__: boolean | undefined;
export const RUNNER_SOURCE = readFileSync(new URL(typeof __ORQESTRIA_BUNDLED__ !== 'undefined' && __ORQESTRIA_BUNDLED__ ? './ssh-runner.py' : './assets/runner.py', import.meta.url), 'utf8');
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
export function bootstrapCommand(connection: SshConnection, publicKey: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(connection.targetId) || !/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9_-]+)?$/.test(publicKey)) throw new DomainError('validation_error', m.srv_ssh_configuration_invalid());
  const principal = sshPrincipal(connection.targetId);
  const force = `/usr/bin/sudo -n -- /usr/bin/python3 -I /usr/local/lib/orqestria/runner-v1.py ${connection.targetId}`;
  const key = `restrict,command="${force}" ${publicKey}\n`;
  // Keep every pasted line below terminal canonical-input limits. The delimiter is outside the base64 alphabet.
  const encodedRunner = Buffer.from(RUNNER_SOURCE).toString('base64').match(/.{1,76}/g)!.join('\n');
  return `set -eu\nset -- sh\nif [ \"$(id -u)\" != 0 ]; then set -- sudo -n sh; fi\n\"$@\" <<'ORQESTRIA_SSH_SETUP'\nset -eu\numask 077\n[ "$(id -u)" = 0 ]\ncommand -v apt-get >/dev/null\napt-get update -qq\nDEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 sudo\ninstall -d -o root -g root -m 0755 /usr/local/lib/orqestria\nbase64 -d > /usr/local/lib/orqestria/runner-v1.py <<'ORQESTRIA_RUNNER_BASE64'\n${encodedRunner}\nORQESTRIA_RUNNER_BASE64\nchown root:root /usr/local/lib/orqestria/runner-v1.py\nchmod 0755 /usr/local/lib/orqestria/runner-v1.py\nif ! id ${quote(principal)} >/dev/null 2>&1; then useradd --system --create-home --home-dir /var/lib/orqestria-users/${principal} --shell /bin/sh ${quote(principal)}; fi\n[ "$(id -Gn ${quote(principal)})" = ${quote(principal)} ]\ninstall -d -o root -g root -m 0755 /var/lib/orqestria-users/${principal}/.ssh\nprintf %s ${quote(Buffer.from(key).toString('base64'))} | base64 -d > /var/lib/orqestria-users/${principal}/.ssh/authorized_keys\nchown -R root:root /var/lib/orqestria-users/${principal}\nchmod 0755 /var/lib/orqestria-users/${principal}\nchmod 0644 /var/lib/orqestria-users/${principal}/.ssh/authorized_keys\nprintf '%s\\n' ${quote(`${principal} ALL=(root) NOPASSWD: /usr/bin/python3 -I /usr/local/lib/orqestria/runner-v1.py ${connection.targetId}`)} > /etc/sudoers.d/orqestria-${sshNamespace(connection.targetId)}\nchmod 0440 /etc/sudoers.d/orqestria-${sshNamespace(connection.targetId)}\nvisudo -cf /etc/sudoers.d/orqestria-${sshNamespace(connection.targetId)} >/dev/null\ninstall -d -o root -g root -m 0700 /var/lib/orqestria/${sshNamespace(connection.targetId)}\nprintf '\\nORQESTRIA_SETUP_COMPLETE\\n'\nORQESTRIA_SSH_SETUP`;
}
