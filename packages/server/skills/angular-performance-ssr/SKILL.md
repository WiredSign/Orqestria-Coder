---
name: angular-performance-ssr
description: Use when optimizing Angular runtime or bundle performance, configuring OnPush change detection, track expressions in @for / *ngFor, @defer blocks, NgOptimizedImage, or SSR and hydration safety.
license: MIT
metadata:
  source: [https://github.com/angular/angular/blob/main/adev/src/content/best-practices/runtime-performance/overview.md, https://github.com/angular/angular/blob/main/adev/src/content/guide/ssr.md]
---
# Angular Performance & SSR

Measure before optimizing, eliminate unnecessary change-detection work and DOM thrashing, and keep code safe across browser and SSR/hydration environments when SSR is used.

## 1. Change detection and template rendering efficiency
- Use `ChangeDetectionStrategy.OnPush` and reactive inputs (immutable object references, Signals, or `async` pipe) so Angular only re-checks subtrees whose inputs or local state actually changed.
- Always provide a stable, unique identity in `@for (item of items; track item.id)` (or `*ngFor="...; trackBy: trackById"`). Never track by `$index` on lists that can be reordered, filtered, inserted into or deleted from.
- Move formatting and derived calculations out of template method calls into `computed()` signals or pure `@Pipe({ pure: true })` pipes.

## 2. Bundle size, lazy loading and `@defer`
- Keep initial bundles lean with route-level `loadComponent` / `loadChildren` and, in Angular 17+, `@defer (on viewport)` / `@defer (on interaction)` with `@placeholder`, `@loading` and `@error` blocks for heavy below-the-fold widgets or charts.
- For large lists (hundreds or thousands of rows), use pagination or `@angular/cdk/scrolling` (`cdk-virtual-scroll-viewport`) rather than rendering every DOM node at once.
- Run tasks that fire at high frequency outside Angular's template needs (`requestAnimationFrame`, scroll/mousemove listeners) via `NgZone.runOutsideAngular` or passive listeners, re-entering only when UI state actually changes.

## 3. SSR and hydration safety (when `@angular/ssr` is present)
- Guard browser-only globals (`window`, `document`, `localStorage`, `ResizeObserver`, `IntersectionObserver`) behind `afterNextRender` / `afterRender` (Angular 16+) or `isPlatformBrowser( inject(PLATFORM_ID) )`.
- Avoid direct DOM manipulation that mutates server-rendered HTML structure before Angular hydration completes, and ensure `withEventReplay()` / `HttpClient` transfer cache is respected.

## Before you finish
- [ ] Lists use stable `track item.id` / `trackBy`, never `$index` on mutable lists.
- [ ] `OnPush` and `computed()` / pure pipes avoid redundant work on every change-detection cycle.
- [ ] Browser-only APIs are guarded when SSR/hydration is active.
