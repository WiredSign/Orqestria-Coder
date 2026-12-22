---
name: laravel-migrations
description: Use when writing or reviewing Laravel database migrations, schema changes, foreign keys, indexes, zero-downtime column updates, data backfills, DB::transaction blocks, row locks or concurrency handling.
license: MIT
metadata:
  source: [https://github.com/laravel/boost/blob/main/.ai/laravel/skill/laravel-best-practices/rules/migrations.blade.php, https://github.com/laravel/boost/blob/main/.ai/laravel/skill/laravel-best-practices/rules/db-performance.md, https://github.com/laravel/boost/blob/main/.ai/laravel/skill/laravel-best-practices/rules/architecture.md]
---
# Migrations & Database Reliability

## Safe migrations and deployment order
- Generate migrations with `php artisan make:migration`. Never modify a migration that has already been committed and deployed; create a new migration for subsequent schema changes.
- In Laravel 11+, when modifying an existing column (`->change()`), repeat all attributes you want to keep (nullable, default, comment, unsigned) or they may be dropped.
- Take existing rows and deployment order into account: when adding a required column to a populated table, add it as `nullable()` (or with a safe `default()`), backfill existing rows in batches, and apply `NOT NULL` only once every row is populated.
- Keep schema DDL and data transformations separate; never instantiate Eloquent models with evolving scopes or casts inside an old schema migration.
- Never run `migrate:fresh`, `migrate:refresh`, `migrate:reset` or `db:wipe` on an unverified or shared database.

## Keys, types and indexes
- Use `foreignId('user_id')->constrained()` with an explicit `cascadeOnDelete()`, `nullOnDelete()` or `restrictOnDelete()` that matches the domain rule.
- Store money and exact quantities as `decimal(10, 2)` or integer minor units (`unsignedBigInteger`), never `float` or `double`.
- Add single or composite indexes for columns used in `WHERE`, `JOIN` and `ORDER BY` (putting equality columns before range columns in composite indexes), and add unique constraints where business rules require uniqueness.

## Transactions, locks and side effects
- Wrap related multi-table writes in `DB::transaction(fn () => ...)` and keep the transaction short. Never make external HTTP calls, file uploads or slow operations while holding a transaction open.
- Prevent race conditions and lost updates with row locks (`->lockForUpdate()` inside a transaction), atomic increments/decrements, unique constraints or `Cache::lock()`, never arbitrary `sleep()` delays.
- Dispatch jobs, events, mails and webhooks after the transaction commits (`DB::afterCommit()` or `ShouldDispatchAfterCommit`) so external consumers never observe rolled-back state.
