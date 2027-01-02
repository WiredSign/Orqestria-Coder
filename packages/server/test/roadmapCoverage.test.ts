/**
 * The Roadmap's deterministic coverage: every changed product file has a part, a deleted source file
 * makes its part change, and a new route, page, table or setting is named in the Roadmap.
 */
import { describe, expect, it } from 'vitest';
import { coverageGaps, isProduct, surfacesOf, type CoverageItem } from '../src/roadmap/coverage.ts';
import type { StageInput } from '../src/roadmap/maintenance.ts';

const set = (changes: StageInput['changes'], exempt?: StageInput['exempt']): StageInput => ({ requestId: 'r', expectedVersion: 1, changes, ...(exempt ? { exempt } : {}) });
const orders: CoverageItem = { id: 'orders', title: 'Orders', description: 'Customers order roasted coffee', route: null, criteria: ['An order can be placed'], codePaths: ['src/orders.ts'] };

describe('what is product code', () => {
  it('leaves out tests, lock files, docs, CI and tooling', () => {
    for (const path of ['test/orders.test.ts', 'src/orders.spec.tsx', 'tests/Feature/OrderTest.php', 'package-lock.json', 'composer.lock', 'README.md', 'docs/setup.txt', '.github/workflows/ci.yml', 'tsconfig.json', '.gitignore', '.env.example', '.orqestria/design-edit/x/a.css']) {
      expect(isProduct(path), path).toBe(false);
    }
    for (const path of ['src/orders.ts', 'app/Http/Controllers/OrderController.php', 'routes/web.php', 'resources/views/orders.blade.php', 'public/logo.svg']) {
      expect(isProduct(path), path).toBe(true);
    }
  });
});

describe('the surfaces a change adds', () => {
  it('reads routes of Laravel, Express-style routers and Python apps', () => {
    expect(surfacesOf('routes/web.php', ["Route::get('orders/{order}', [OrderController::class, 'show']);"], false)).toEqual([{ kind: 'route', path: 'routes/web.php', name: '/orders' }]);
    expect(surfacesOf('src/server.ts', ["router.post('/api/roasts/:id/start', start);", "app.get('/', home);"], false)).toEqual([{ kind: 'route', path: 'src/server.ts', name: '/api/roasts' }]);
    expect(surfacesOf('app/main.py', ['@app.route("/subscriptions")'], false)).toEqual([{ kind: 'route', path: 'app/main.py', name: '/subscriptions' }]);
  });

  it('reads new pages from the file path, only when the file is new', () => {
    expect(surfacesOf('app/(shop)/beans/[slug]/page.tsx', [], true)).toEqual([{ kind: 'page', path: 'app/(shop)/beans/[slug]/page.tsx', name: '/beans' }]);
    expect(surfacesOf('src/pages/checkout.tsx', [], true)).toEqual([{ kind: 'page', path: 'src/pages/checkout.tsx', name: '/checkout' }]);
    expect(surfacesOf('src/routes/account/+page.svelte', [], true)).toEqual([{ kind: 'page', path: 'src/routes/account/+page.svelte', name: '/account' }]);
    expect(surfacesOf('src/pages/checkout.tsx', [], false)).toEqual([]);
    expect(surfacesOf('src/pages/_app.tsx', [], true)).toEqual([]);
  });

  it('reads new tables and settings', () => {
    expect(surfacesOf('database/migrations/2026_10_30_create_roasts_table.php', ["Schema::create('roasts', function (Blueprint $table) {"], true)).toEqual([{ kind: 'table', path: 'database/migrations/2026_10_30_create_roasts_table.php', name: 'roasts' }]);
    expect(surfacesOf('migrations/0002.sql', ['CREATE TABLE IF NOT EXISTS "subscriptions" (id int);'], true)).toEqual([{ kind: 'table', path: 'migrations/0002.sql', name: 'subscriptions' }]);
    expect(surfacesOf('prisma/schema.prisma', ['model Shipment {'], false)).toEqual([{ kind: 'table', path: 'prisma/schema.prisma', name: 'Shipment' }]);
    expect(surfacesOf('.env.example', ['STRIPE_SECRET=', '# a comment'], false)).toEqual([{ kind: 'setting', path: '.env.example', name: 'STRIPE_SECRET' }]);
  });
});

describe('the gaps of a change set', () => {
  it('finds a changed product file that no part owns, unless the set claims or exempts it', () => {
    const changed = [{ path: 'src/orders.ts', status: 'modified' as const }, { path: 'src/roast.ts', status: 'added' as const }, { path: 'src/util.ts', status: 'modified' as const }, { path: 'test/roast.test.ts', status: 'added' as const }];
    expect(coverageGaps({ changed, added: {}, value: set([]), items: [orders] })).toEqual([{ kind: 'unowned', path: 'src/roast.ts' }, { kind: 'unowned', path: 'src/util.ts' }]);
    const claimed = set([{ op: 'update', itemId: 'orders', sourcePaths: ['src/roast.ts'] }], [{ path: 'src/util.ts', reason: 'A shared helper with no behaviour of its own' }]);
    expect(coverageGaps({ changed, added: {}, value: claimed, items: [orders] })).toEqual([]);
  });

  it('lets an entry ending in / claim, own or exempt every file under its folder', () => {
    const starter = Array.from({ length: 300 }, (_, i) => ({ path: `app/Models/Model${i}.php`, status: 'added' as const }));
    const changed = [...starter, { path: 'apple.php', status: 'added' as const }];
    expect(coverageGaps({ changed, added: {}, value: set([{ op: 'update', itemId: 'orders', sourcePaths: ['app/'] }]), items: [orders] })).toEqual([{ kind: 'unowned', path: 'apple.php' }]);
    expect(coverageGaps({ changed: starter, added: {}, value: set([]), items: [{ ...orders, codePaths: ['app/'] }] })).toEqual([]);
    expect(coverageGaps({ changed: starter, added: {}, value: set([], [{ path: 'app/Models/', reason: 'The framework’s own models' }]), items: [orders] })).toEqual([]);
  });

  it('asks for the part of a deleted source file to be updated or archived', () => {
    const changed = [{ path: 'src/orders.ts', status: 'deleted' as const }];
    expect(coverageGaps({ changed, added: {}, value: set([]), items: [orders] })).toEqual([{ kind: 'deleted_source', path: 'src/orders.ts', itemId: 'orders', title: 'Orders' }]);
    expect(coverageGaps({ changed, added: {}, value: set([{ op: 'archive', itemId: 'orders', reason: 'Orders moved to the shop', sourcePaths: ['src/orders.ts'] }]), items: [orders] })).toEqual([]);
    expect(coverageGaps({ changed, added: {}, value: set([{ op: 'update', itemId: 'orders', description: 'Orders in the shop', sourcePaths: ['src/orders.ts'] }]), items: [orders] })).toEqual([]);
  });

  it('asks for a new surface to be named in the Roadmap', () => {
    const changed = [{ path: 'src/orders.ts', status: 'modified' as const }];
    const added = { 'src/orders.ts': ["router.get('/api/subscriptions', list);", "router.get('/api/orders/:id', show);"] };
    expect(coverageGaps({ changed, added, value: set([]), items: [orders] })).toEqual([{ kind: 'surface', path: 'src/orders.ts', surface: { kind: 'route', path: 'src/orders.ts', name: '/api/subscriptions' } }]);
    const named = set([{ op: 'update', itemId: 'orders', criteria: ['A customer lists their subscriptions'], sourcePaths: ['src/orders.ts'] }]);
    expect(coverageGaps({ changed, added, value: named, items: [orders] })).toEqual([]);
    expect(coverageGaps({ changed, added, value: set([], [{ path: 'src/orders.ts', reason: 'An internal health route' }]), items: [orders] })).toEqual([]);
  });

  it('takes a new page file the set places under a part as placed, in any language; a route added to an owned file is still named', () => {
    const users = 'resources/js/pages/users/Index.vue';
    const page = { [users]: ['<template><UsersTable /></template>'] };
    const hungarian = set([{ op: 'add', key: 'users', parentId: null, kind: 'page', title: 'Felhasználókezelés', description: 'Az admin felveszi és letiltja a felhasználókat', criteria: ['Az admin új felhasználót vehet fel'], sourcePaths: [users] }]);
    expect(coverageGaps({ changed: [{ path: users, status: 'added' }], added: page, value: hungarian, items: [] })).toEqual([]);
    const folder = set([{ op: 'add', key: 'users', parentId: null, kind: 'page', title: 'Felhasználókezelés', description: 'Felhasználók', criteria: ['Az admin új felhasználót vehet fel'], sourcePaths: ['resources/js/pages/'] }]);
    expect(coverageGaps({ changed: [{ path: users, status: 'added' }], added: page, value: folder, items: [] })).toEqual([]);
    const web: CoverageItem = { id: 'base', title: 'Alap', description: 'Bejelentkezés és szerepkörök', route: null, criteria: ['Belépés működik'], codePaths: ['routes/web.php'] };
    const route = coverageGaps({ changed: [{ path: 'routes/web.php', status: 'modified' }], added: { 'routes/web.php': ["Route::get('orders', [OrderController::class, 'index']);"] }, value: set([]), items: [web] });
    expect(route).toEqual([{ kind: 'surface', path: 'routes/web.php', surface: { kind: 'route', path: 'routes/web.php', name: '/orders' } }]);
  });

  it('takes the settings of a settings template the change creates as defaults, not decisions', () => {
    const template = { '.env.example': ['APP_NAME=Laravel', 'APP_KEY=', 'LOG_LEVEL=debug', 'DB_HOST=127.0.0.1'] };
    expect(coverageGaps({ changed: [{ path: '.env.example', status: 'added' }], added: template, value: set([]), items: [] })).toEqual([]);
    const gaps = coverageGaps({ changed: [{ path: '.env.example', status: 'modified' }], added: { '.env.example': ['STRIPE_SECRET='] }, value: set([]), items: [] });
    expect(gaps).toEqual([{ kind: 'surface', path: '.env.example', surface: { kind: 'setting', path: '.env.example', name: 'STRIPE_SECRET' } }]);
  });

  it("takes the tables of the migrations a new starter brings as its own, and still asks for a product's table", () => {
    const jobs = 'database/migrations/0001_01_01_000002_create_jobs_table.php';
    const subscriptions = 'database/migrations/2026_10_31_090000_create_subscriptions_table.php';
    const lines = {
      [jobs]: ["Schema::create('jobs', function (Blueprint $table) {", "Schema::create('job_batches', function (Blueprint $table) {", "Schema::create('failed_jobs', function (Blueprint $table) {"],
      [subscriptions]: ["Schema::create('subscriptions', function (Blueprint $table) {"],
    };
    const claimed = set([{ op: 'update', itemId: 'orders', sourcePaths: [jobs, subscriptions] }]);
    expect(coverageGaps({ changed: [{ path: '.env.example', status: 'added' }, { path: jobs, status: 'added' }], added: lines, value: claimed, items: [orders] })).toEqual([]);
    const product = coverageGaps({ changed: [{ path: subscriptions, status: 'added' }], added: lines, value: claimed, items: [orders] });
    expect(product).toEqual([{ kind: 'surface', path: subscriptions, surface: { kind: 'table', path: subscriptions, name: 'subscriptions' } }]);
    // A new template brings the defaults of its own folder: another app's migration still names its table.
    const shop = 'shop/migrations/0002_subscriptions.sql';
    const elsewhere = coverageGaps({ changed: [{ path: 'api/.env.example', status: 'added' }, { path: shop, status: 'added' }], added: { [shop]: ['CREATE TABLE subscriptions (id int);'] }, value: set([{ op: 'update', itemId: 'orders', sourcePaths: [shop] }]), items: [orders] });
    expect(elsewhere).toEqual([{ kind: 'surface', path: shop, surface: { kind: 'table', path: shop, name: 'subscriptions' } }]);
  });

  it('takes the route of a page part as the name of that route, whatever language its title is in', () => {
    const changed = [{ path: 'routes/web.php', status: 'modified' as const }];
    const added = { 'routes/web.php': ["Route::get('/invoices', [InvoiceController::class, 'index']);"] };
    const page = { op: 'add' as const, key: 'invoices', title: 'Számlák', description: '', kind: 'page' as const, parentId: null, criteria: ['A kiállított számlák listája látszik'], sourcePaths: ['routes/web.php'] };
    expect(coverageGaps({ changed, added, value: set([page]), items: [orders] })).toEqual([{ kind: 'surface', path: 'routes/web.php', surface: { kind: 'route', path: 'routes/web.php', name: '/invoices' } }]);
    expect(coverageGaps({ changed, added, value: set([{ ...page, route: '/invoices' }]), items: [orders] })).toEqual([]);
    expect(coverageGaps({ changed, added, value: set([{ op: 'update', itemId: 'orders', route: '/invoices', sourcePaths: ['routes/web.php'] }]), items: [orders] })).toEqual([]);
  });
});
