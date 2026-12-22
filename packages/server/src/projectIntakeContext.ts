import type { IntakeSession } from './projectIntake.ts';
import type { AgentRegistry } from './agents.ts';
import type { RepositoryDirectory } from './catalog/repositoryDirectory.ts';

export async function projectIntakeContext(agents: Pick<AgentRegistry, 'list'>, directory: Pick<RepositoryDirectory, 'search'>, session: IntakeSession, locale: 'en' | 'hu' | 'de') {
  const availableAgents = agents.list().filter(a => a.active !== false).map(a => ({ id: a.id, name: a.name, role: a.role, expertise: String(a.persona?.expertise ?? '').slice(0, 600) }));
  // Catalog retrieval carries no private conversation or search text to the remote service.
  try {
    const catalog = await directory.search({ locale, perPage: 50 });
    const words = [...new Set(session.messages.filter(m => m.role === 'user').map(m => m.text).join(' ').toLocaleLowerCase().match(/[\p{L}\p{N}-]{4,}/gu) ?? [])];
    const score = (repo: typeof catalog.repositories[number]) => {
      const haystack = `${repo.name} ${repo.summary} ${repo.categoryIds.join(' ')} ${repo.businessFit.join(' ')}`.toLocaleLowerCase();
      return words.reduce((n, word) => n + Number(haystack.includes(word)), 0);
    };
    const repositories = [...catalog.repositories].sort((a, b) => score(b) - score(a)).slice(0, 12).map(r => ({ slug: r.slug, name: r.name, url: r.repoUrl, sources: r.sourceUrls.slice(0, 3), checkedAt: r.checkedAt, license: r.licenseLabel, summary: r.summary.slice(0, 600), limitations: r.limitations.slice(0, 3) }));
    return { availableAgents, repositoryEvidence: { source: catalog.source, stale: catalog.stale, checkedAt: catalog.checkedAt, coverage: 'Bounded catalog sample, not an exhaustive market search or repository audit.', repositories } };
  } catch {
    return { availableAgents, repositoryEvidence: { available: false, repositories: [] } };
  }
}
