---
name: angular-rxjs
description: Use when building, debugging or reviewing RxJS observables, flattening operators (switchMap, concatMap, mergeMap, exhaustMap), error handling, cancellation, multicasting and subscription lifecycles in Angular.
license: MIT
metadata:
  source: [https://github.com/ReactiveX/rxjs/blob/master/apps/rxjs.dev/content/guide/operators.md, https://github.com/angular/angular/blob/main/adev/src/content/guide/http/making-requests.md]
---
# RxJS & Async Data Flows

Model asynchronous streams declaratively with the flattening, combination and error-handling operators that match the operation's cancellation and ordering semantics.

## 1. Choosing the right higher-order flattening operator
- Never nest `.subscribe()` calls inside another `.subscribe()`; compose streams with flattening operators based on concurrency and cancellation behavior:
  - **`switchMap`**: cancels the previous inner request when a new outer value arrives. Use for reads, typeahead searches, route/filter changes and polling. Never use `switchMap` blindly on non-idempotent writes whose server completion matters.
  - **`exhaustMap`**: ignores new outer emissions while the current inner observable is active. Use for form submissions, login buttons and one-at-a-time triggers to prevent double submit.
  - **`concatMap`**: queues inner observables sequentially in order. Use when every write or step must complete in strict order.
  - **`mergeMap`**: runs inner observables concurrently. Use only when parallel execution is safe and order does not matter.
- Remember that cancelling an HTTP observable on the client aborts the browser request but does **not** roll back work the server has already started.

## 2. Error handling and stream survival
- An unhandled error terminates an Observable stream permanently. Inside long-lived streams (such as form `valueChanges`, action subjects or route param pipelines), place `catchError(...)` on the **inner** observable inside `switchMap` / `exhaustMap` / `concatMap` so the outer stream stays alive for subsequent user actions.
- Expose explicit loading, error and retry states to the UI instead of swallowing errors with `catchError(() => EMPTY)` silently.

## 3. Multicasting and avoiding duplicate HTTP requests
- Cold observables (including `HttpClient` calls) re-execute per subscriber. When multiple template bindings or derived streams read the same HTTP source, consume it once (via a single `@if (data$ | async; as data)` / `@let`, `toSignal()`, or `shareReplay({ bufferSize: 1, refCount: true })`).

## 4. Subscription lifecycle
- Prefer declarative consumption (`async` pipe or `toSignal()`) so Angular manages unsubscription automatically.
- For imperative subscriptions, always bound their lifetime with `takeUntilDestroyed(this.destroyRef)`, `firstValueFrom` / `take(1)` (when completion is guaranteed), or explicit `Subscription` cleanup in `ngOnDestroy`.

## Before you finish
- [ ] No nested `.subscribe()` calls; `switchMap`, `exhaustMap`, `concatMap` or `mergeMap` chosen deliberately.
- [ ] `catchError` placed on inner streams so user-driven outer streams do not die on the first error.
- [ ] No unintended duplicate HTTP requests from multiple subscriptions to a cold stream.
- [ ] Every long-lived subscription is cleaned up via `async` pipe, `toSignal` or `takeUntilDestroyed`.
