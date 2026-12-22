import { m } from '@orqestria/i18n';
import { z } from 'zod';
import { DomainError } from '../errors.ts';
import { SECURITY_SYNC_INTERVAL_MS, type SecurityFindingView, type SecurityService } from '../security.ts';
import { applicationOperation } from './agentMcp.ts';
import { safeDiagnostic } from './diagnostics.ts';
import { listPage, listPageSchema } from './paging.ts';

const schema = z.discriminatedUnion('section', [
  listPageSchema.extend({ section: z.literal('sources') }),
  z.object({ section: z.literal('sync') }).strict(),
  listPageSchema.extend({ section: z.literal('findings') }),
  z.object({ section: z.literal('finding'), findingId: z.string().min(1).max(200) }).strict(),
]);

function summary(finding: SecurityFindingView, visible: Set<string>, safe: (text: string) => string) {
  return {
    id: finding.id, advisoryId: safe(finding.advisoryId), ecosystem: finding.ecosystem, packageName: safe(finding.packageName),
    installedVersion: safe(finding.installedVersion), fixedVersion: finding.fixedVersion === null ? null : safe(finding.fixedVersion), severity: finding.severity,
    exploitedKev: finding.exploitedKev, title: safe(finding.title), status: finding.status, reachability: finding.reachability,
    workItemId: finding.workItemId && visible.has(finding.workItemId) ? finding.workItemId : null,
    detectedCommit: finding.detectedCommit, resolvedAt: finding.resolvedAt, createdAt: finding.createdAt,
    updatedAt: finding.updatedAt, devOnly: finding.devOnly, urgent: finding.urgent,
  };
}

export function securityApplicationOperation(security: SecurityService, privateRoot: string) {
  const safe = (text: string) => safeDiagnostic(text, privateRoot);
  return applicationOperation({
    name: 'read_project_security',
    description: 'Read shared advisory-channel status, the project security mode and cached scan, or project findings. Follow nextOffset with snapshotHash. This does not sync or change findings.',
    schema, readOnly: true, readOnlyEffect: true, // Stored snapshots only; syncing is a separate operation.
    execute(input, ctx) {
      const { projectId, owner } = ctx.authority;
      const { section } = input;
      if (section === 'sources') {
        const { section: _, ...page } = input;
        const sources = security.sources().map(source => ({
          id: source.id, name: safe(source.name), kind: source.kind,
          // Custom channel paths may carry opaque credentials. Only their shared origin is disclosed.
          url: safe(source.builtin ? source.url : URL.parse(source.url)?.origin ?? ''),
          enabled: source.enabled, builtin: source.builtin, lastSyncedAt: source.lastSyncedAt,
          failed: Boolean(source.lastError), advisoryCount: source.advisoryCount,
        }));
        return { scope: 'shared', ...listPage(sources, page, { section }) };
      }
      const snapshot = security.projectSnapshot(projectId, section, section === 'finding' ? input.findingId : undefined);
      if (section === 'sync') {
        const enabled = security.sources().filter(row => row.enabled);
        // The stored timestamp is the last attempt, whether it succeeded or failed.
        const sharedLastSyncedAt = enabled.map(row => row.lastSyncedAt).filter((date): date is string => date !== null).sort().at(-1) ?? null;
        const lastSync = sharedLastSyncedAt === null ? NaN : Date.parse(sharedLastSyncedAt);
        const scan = snapshot.scan ? { ...snapshot.scan, lockfiles: snapshot.scan.lockfiles.map(safe) } : null;
        return { mode: snapshot.mode, scan, sharedLastSyncedAt, sharedSyncHasFailures: enabled.some(row => Boolean(row.lastError)),
          sharedSyncFreshness: !Number.isFinite(lastSync) ? 'unknown' : Date.now() - lastSync < SECURITY_SYNC_INTERVAL_MS ? 'fresh' : 'stale' };
      }
      const visible = ctx.visibleWorkItemIds();
      if (section === 'finding') {
        const finding = snapshot.findings[0];
        if (!finding) throw new DomainError('not_found', m.srv_security_finding_not_found());
        return { finding: { ...summary(finding, visible, safe), summary: safe(finding.summary),
          evidence: finding.evidence === null ? null : safe(finding.evidence) } };
      }
      const { section: _, ...page } = input;
      return listPage(snapshot.findings.map(finding => summary(finding, visible, safe)), page, { projectId, owner, section });
    },
  });
}
