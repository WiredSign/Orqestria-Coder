import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { git } from '../src/git.ts';
import type { Runtime } from '../src/runtime.ts';
import { SearchService } from '../src/search.ts';
import { analyzeDiffCoupling, analyzeRoadmapBlastRadius } from '../src/workflow/couplingGraph.ts';
import { makeRepo, makeRuntime, scratchDir } from './helpers.ts';

const runtimes: Runtime[] = [];
afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.close();
});

describe('Phase 4A — Zero-quota local multilingual hybrid search (Knowledge Base + Roadmap + Topbar)', () => {
  it('retrieves English Knowledge Base documents and Roadmap parts from Hungarian & German queries across 3 distinct domains with zero LLM calls', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    let backendCalls = 0;
    const rt = makeRuntime(dir, {}, {
      backend: {
        name: 'forbid-llm',
        async run() {
          backendCalls++;
          throw new Error('Zero-quota search must never invoke an LLM');
        },
      },
    });
    runtimes.push(rt);

    const project = await rt.projects.register({ name: 'PolyglotERP', repoPath: repo }, 't');

    // Domain 1: Finance / Billing
    const billingDoc = rt.knowledge.createDocument({
      projectId: project.id,
      docType: 'spec',
      title: 'Recurring Invoice & Subscription Billing Engine',
      content: 'Calculates VAT ledger entries, payment retries, and monthly customer invoices.',
    }, 't').document;

    // Domain 2: Security / Access Control
    const authDoc = rt.knowledge.createDocument({
      projectId: project.id,
      docType: 'architecture',
      title: 'Role-Based Access Control & Login Session Architecture',
      content: 'Handles user authentication tokens, SSO sign-in, and granular role permissions.',
    }, 't').document;

    // Domain 3: Supply Chain / Warehouse Inventory
    const inventoryDoc = rt.knowledge.createDocument({
      projectId: project.id,
      docType: 'spec',
      title: 'Warehouse Stock Allocation & Fulfillment',
      content: 'Reserves SKU inventory levels across regional fulfillment depots before parcel dispatch.',
    }, 't').document;

    // Roadmap parts in English across the same 3 domains
    const billingPart = rt.roadmap.createItem({
      projectId: project.id,
      parentId: null,
      title: 'Automated Invoice & Billing Ledger',
      description: 'Generate VAT-compliant PDF invoices and charge subscription renewals.',
      committed: true,
    }, 't');
    const authPart = rt.roadmap.createItem({
      projectId: project.id,
      parentId: null,
      title: 'Team Permissions & SSO Sign-In',
      description: 'Fine-grained authorization policies and multi-factor login.',
      committed: true,
    }, 't');
    const inventoryPart = rt.roadmap.createItem({
      projectId: project.id,
      parentId: null,
      title: 'Warehouse Stock & Parcel Shipping',
      description: 'Track real-time SKU inventory and carrier dispatch labels.',
      committed: true,
    }, 't');

    // Hungarian & German queries with ZERO literal English word overlap:
    const huBillingDocs = rt.knowledge.search(project.id, 'számlázás fizetés');
    expect(huBillingDocs[0]?.document.id).toBe(billingDoc.id);

    const deBillingAgentSearch = rt.knowledge.searchKnowledge(project.id, { query: 'abrechnung rechnung' });
    expect(deBillingAgentSearch.items[0]?.documentId).toBe(billingDoc.id);

    const huAuthDocs = rt.knowledge.search(project.id, 'belépés jogosultság');
    expect(huAuthDocs[0]?.document.id).toBe(authDoc.id);

    const deAuthDocs = rt.knowledge.search(project.id, 'anmeldung berechtigung');
    expect(deAuthDocs[0]?.document.id).toBe(authDoc.id);

    const huInventoryDocs = rt.knowledge.search(project.id, 'raktárkészlet szállítás');
    expect(huInventoryDocs[0]?.document.id).toBe(inventoryDoc.id);

    const deInventoryDocs = rt.knowledge.search(project.id, 'lagerbestand versand');
    expect(deInventoryDocs[0]?.document.id).toBe(inventoryDoc.id);

    // Roadmap multilingual hybrid search (`searchItems`)
    const huRoadmapBilling = rt.roadmap.searchItems(project.id, 'számlázás előfizetés');
    expect(huRoadmapBilling[0]?.item.id).toBe(billingPart.id);

    const huRoadmapAuth = rt.roadmap.searchItems(project.id, 'jogosultság belépés');
    expect(huRoadmapAuth[0]?.item.id).toBe(authPart.id);

    const deRoadmapInventory = rt.roadmap.searchItems(project.id, 'lagerbestand paket versand');
    expect(deRoadmapInventory[0]?.item.id).toBe(inventoryPart.id);

    // Topbar SearchService also finds cross-lingual documents
    const searchService = new SearchService({ db: rt.db, projects: rt.projects, knowledge: rt.knowledge });
    const topbarHits = searchService.search('számlázás', { projectId: project.id });
    expect(topbarHits.documents.some((d) => d.id === billingDoc.id)).toBe(true);

    // Embeddings are persisted in SQLite `semantic_embeddings` and zero LLM calls occurred
    const storedCount = (rt.db.prepare('SELECT COUNT(*) AS n FROM semantic_embeddings WHERE project_id = ?').get(project.id) as { n: number }).n;
    expect(storedCount).toBeGreaterThanOrEqual(6);
    expect(backendCalls).toBe(0);
  });
});

describe('Phase 4B — Commit-SHA-cached Coupling Graph & Roadmap Blast-Radius Protection', () => {
  it('caches coupling graph per (projectId, headSha) in SQLite, invalidates on new commit, and flags dependent Roadmap parts when shared modules change', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    mkdirSync(join(repo, 'src', 'ledger'), { recursive: true });
    mkdirSync(join(repo, 'src', 'checkout'), { recursive: true });
    mkdirSync(join(repo, 'src', 'warehouse'), { recursive: true });

    // Initial module scaffold (checkout/summary.ts statically imports ledger/taxEngine.ts; warehouse/picker.ts is independent)
    writeFileSync(join(repo, 'src/ledger/taxEngine.ts'), 'export function computeVat(amount: number) { return amount * 0.27; }\n');
    writeFileSync(join(repo, 'src/ledger/vatReport.ts'), 'export const vatSchemaVersion = 0;\n');
    writeFileSync(join(repo, 'src/checkout/summary.ts'), "import { computeVat } from '../ledger/taxEngine.ts';\nexport const total = computeVat(100);\n");
    writeFileSync(join(repo, 'src/warehouse/picker.ts'), "export const zone = 'A-0';\n");
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'initial modules']);

    // Create 3 tight co-change commits between taxEngine.ts and vatReport.ts
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(repo, 'src/ledger/taxEngine.ts'), `export function computeVat(amount: number) { return amount * 0.27 + ${i}; }\n`);
      writeFileSync(join(repo, 'src/ledger/vatReport.ts'), `export const vatSchemaVersion = ${i};\n`);
      await git(repo, ['add', 'src/ledger/taxEngine.ts', 'src/ledger/vatReport.ts']);
      await git(repo, ['commit', '-m', `tax co-change ${i}`]);
    }

    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ name: 'CoupledCommerce', repoPath: repo }, 't');

    const taxRoadmap = rt.roadmap.createItem({
      projectId: project.id,
      parentId: null,
      title: 'VAT Calculation Engine',
      description: 'Core tax calculation module.',
      committed: true,
      sources: [{ kind: 'code', path: 'src/ledger/taxEngine.ts' }],
    }, 't');
    const reportRoadmap = rt.roadmap.createItem({
      projectId: project.id,
      parentId: null,
      title: 'Regulatory VAT Reporting',
      description: 'Exports monthly VAT declarations.',
      committed: true,
      sources: [{ kind: 'code', path: 'src/ledger/vatReport.ts' }],
    }, 't');
    const checkoutRoadmap = rt.roadmap.createItem({
      projectId: project.id,
      parentId: null,
      title: 'Customer Checkout Summary',
      description: 'Displays cart totals including VAT.',
      committed: true,
      sources: [{ kind: 'code', path: 'src/checkout/summary.ts' }],
    }, 't');
    const warehouseRoadmap = rt.roadmap.createItem({
      projectId: project.id,
      parentId: null,
      title: 'Warehouse Picking Routes',
      description: 'Unrelated warehouse aisle picking.',
      committed: true,
      sources: [{ kind: 'code', path: 'src/warehouse/picker.ts' }],
    }, 't');

    // First call populates SQLite cache for current HEAD
    const first = await analyzeDiffCoupling(repo, ['src/ledger/taxEngine.ts'], { db: rt.db, projectId: project.id });
    expect(first.fromCache).toBe(false);
    expect(first.missingPartners.some((p) => p.partnerFile === 'src/ledger/vatReport.ts')).toBe(true);

    // Second call at identical HEAD reads directly from SQLite cache
    const second = await analyzeDiffCoupling(repo, ['src/ledger/taxEngine.ts'], { db: rt.db, projectId: project.id });
    expect(second.fromCache).toBe(true);
    expect(second.missingPartners.some((p) => p.partnerFile === 'src/ledger/vatReport.ts')).toBe(true);

    // Blast radius identifies direct owner (`taxRoadmap`) AND coupled dependents (`checkoutRoadmap` via import, `reportRoadmap` via co-change), NOT unrelated `warehouseRoadmap`
    const blast = await analyzeRoadmapBlastRadius({
      db: rt.db,
      roadmap: rt.roadmap,
      projectId: project.id,
      repoPath: repo,
      changedFiles: ['src/ledger/taxEngine.ts'],
    });
    const directIds = blast.affectedItems.filter((a) => a.relation === 'direct').map((a) => a.itemId);
    const coupledIds = blast.affectedItems.filter((a) => a.relation === 'coupled').map((a) => a.itemId);
    expect(directIds).toEqual([taxRoadmap.id]);
    expect(coupledIds).toContain(checkoutRoadmap.id);
    expect(coupledIds).toContain(reportRoadmap.id);
    expect(blast.affectedItems.some((a) => a.itemId === warehouseRoadmap.id)).toBe(false);

    // New commit on repo invalidates old SHA cache automatically
    writeFileSync(join(repo, 'src/warehouse/picker.ts'), `export const zone = 'B-99';\n`);
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'warehouse update']);
    const afterCommit = await analyzeDiffCoupling(repo, ['src/ledger/taxEngine.ts'], { db: rt.db, projectId: project.id });
    expect(afterCommit.fromCache).toBe(false);
  });
});

describe('Phase 4C — Automatic Code-Drift Staleness Flagging & Human-Protected Document Safety', () => {
  it('flags approved documents outdated when their referenced code files change on merge, deprioritizes drifted reference docs under tight context budget, and never mutates humanProtected content', async () => {
    const dir = scratchDir();
    const repo = await makeRepo(dir);
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/pricing.ts'), 'export const fee = 10;\n');
    writeFileSync(join(repo, 'src/shipping.ts'), 'export const flatRate = 5;\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'add pricing and shipping']);
    const initialHead = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    const pricingBlob = (await git(repo, ['rev-parse', `${initialHead}:src/pricing.ts`])).stdout.trim();
    const shippingBlob = (await git(repo, ['rev-parse', `${initialHead}:src/shipping.ts`])).stdout.trim();

    const rt = makeRuntime(dir);
    runtimes.push(rt);
    const project = await rt.projects.register({ name: 'DriftGuardShop', repoPath: repo }, 't');

    // 1. Agent-authored reference document backed by `src/pricing.ts`
    const pricingDoc = rt.knowledge.writeRevision({
      projectId: project.id,
      canonicalKey: 'ref:pricing-architecture',
      docType: 'architecture',
      title: 'Pricing Fee Architecture',
      content: '# Pricing Fee Architecture\n' + 'Pricing uses fixed fee = 10 in `src/pricing.ts`.\n'.repeat(45),
      provenance: { source: 'architecture' },
      actor: 'agent:architect',
      metadata: {
        purpose: 'reference',
        sources: [{ kind: 'repository', commit: initialHead, path: 'src/pricing.ts', blob: pricingBlob }],
      },
    }).document;

    // 2. Fresh reference document backed by `src/shipping.ts`
    const shippingDoc = rt.knowledge.writeRevision({
      projectId: project.id,
      canonicalKey: 'ref:shipping-architecture',
      docType: 'architecture',
      title: 'Shipping Rate Architecture',
      content: '# Shipping Rate Architecture\n' + 'Shipping uses flatRate = 5 in `src/shipping.ts`.\n'.repeat(45),
      provenance: { source: 'architecture' },
      actor: 'agent:architect',
      metadata: {
        purpose: 'reference',
        sources: [{ kind: 'repository', commit: initialHead, path: 'src/shipping.ts', blob: shippingBlob }],
      },
    }).document;

    // 3. Human-protected document citing `src/pricing.ts` in its body
    const humanNoteBody = 'Owner rule: `src/pricing.ts` must never charge negative fees.';
    const humanDoc = rt.knowledge.createDocument({
      projectId: project.id,
      docType: 'spec',
      title: 'Human Pricing Guardrail',
      content: humanNoteBody,
    }, 'owner').document;
    expect(humanDoc.humanProtected).toBe(true);

    // Modify `src/pricing.ts` on main and run `flagCodeDriftOnMerge`
    writeFileSync(join(repo, 'src/pricing.ts'), 'export const fee = 25;\nexport const tiered = true;\n');
    await git(repo, ['add', 'src/pricing.ts']);
    await git(repo, ['commit', '-m', 'switch to tiered pricing']);
    const mergeSha = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();

    const workItem = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Implement tiered pricing',
      description: 'Update pricing module.',
      acceptance: ['Tiered fee active'],
    }, 't');

    const flagged = rt.knowledge.flagCodeDriftOnMerge(project.id, {
      changedFiles: ['src/pricing.ts'],
      workItemId: workItem.id,
      runId: null,
      mergeSha,
    }, 'runtime');

    const flaggedDocIds = flagged.map((f) => f.documentId);
    expect(flaggedDocIds).toContain(pricingDoc.id);
    expect(flaggedDocIds).toContain(humanDoc.id);
    expect(flaggedDocIds).not.toContain(shippingDoc.id);

    // Human-protected document is NEVER overwritten or stripped of protection!
    const rereadHuman = rt.knowledge.getDocument(humanDoc.id);
    expect(rereadHuman.humanProtected).toBe(true);
    expect(rt.knowledge.latestContent(humanDoc.id)?.content).toBe(humanNoteBody);

    // Under a tight context budget that fits only ONE ~2.4KB reference doc, fresh `shippingDoc` is prioritized ahead of code-drifted `pricingDoc`!
    const probeTask = rt.workItems.create({
      projectId: project.id,
      type: 'task',
      title: 'Audit order totals',
      description: 'Check fees and shipping.',
      acceptance: ['Totals verified'],
    }, 't');
    const context = rt.knowledge.contextFor(project.id, probeTask, { budget: 3200 });
    const refIdsInOrder = context
      .filter((entry) => entry.ref.documentId === shippingDoc.id || entry.ref.documentId === pricingDoc.id)
      .map((entry) => entry.ref.documentId);
    expect(refIdsInOrder[0]).toBe(shippingDoc.id);
  });
});
