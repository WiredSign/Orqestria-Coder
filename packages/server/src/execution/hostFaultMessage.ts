import { m } from '@orqestria/i18n';

/** What the person reads when this computer failed (`hostFaultCode`). */
export function hostFaultMessage(code: string): string {
  return code === 'ENOSPC' || code === 'EDQUOT' ? m.srv_core_host_disk_full() : m.srv_core_host_fault({ code });
}
