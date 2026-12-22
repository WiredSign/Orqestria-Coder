# @orqestria/i18n

Every text a person reads in Orqestria, in English (`en`, the base), Hungarian (`hu`) and German
(`de`), compiled offline with [Paraglide JS](https://inlang.com/m/gerre34r/library-inlang-paraglideJs)
into typed message functions.

## Adding or changing a text

1. Pick the namespace of the feature (`messages/<namespace>/`) and add the key to **all three**
   files, `en.json`, `hu.json` and `de.json`. Keys are snake_case and start with the namespace
   (`task_save_button` in `messages/task/`; `srv-work` becomes `srv_work_`).
2. Write Hungarian and German by [GLOSSARY.md](GLOSSARY.md).
3. Use it: `import { m } from '@orqestria/i18n'` and `m.task_save_button()`, or with inputs
   `m.board_move_moved({ title, column })`. In `app/index.html`, tag the element instead:
   `<span data-i18n="shell_nav_hub">Agent Hub</span>`, or `data-i18n-aria-label`, `-title`,
   `-placeholder`, `-alt` for attributes.
4. `npm run compile -w @orqestria/i18n` regenerates `src/paraglide/` (gitignored; the test, build,
   typecheck and start scripts compile on their own, and skip it when nothing changed, see below).

A count that changes the noun in English or German is a variant message:

```json
"team_skill_count": [{
  "declarations": ["input count", "local countPlural = count: plural"],
  "selectors": ["countPlural"],
  "match": { "countPlural=one": "{count} skill", "countPlural=other": "{count} skills" }
}]
```

Hungarian keeps the noun singular after a number, so its entry is just `"{count} skill"`.

## When the compile runs

A compile takes seconds, and every start, test run and typecheck asks for one, so `src/build.ts`
skips it while the output is what a compile would produce. After a successful compile it stores a
record next to the output (`src/paraglide.fingerprint.json`) with a fingerprint of every input:
each `messages/**/*.json` (path and content), `project.inlang/settings.json`, the installed
versions of `@inlang/paraglide-js`, `@inlang/plugin-message-format`, `@inlang/sdk` and `typescript`
(which emits the `.d.ts` files), the compiler options, and `src/build.ts` and `src/freshness.ts`
themselves, plus the names and sizes of the compiled files. The next run compiles when the fingerprint differs or a compiled file is missing,
cut short or unexpected; it prints `[i18n] up to date` (unless `--silent`) when it does not.

- `npm run compile:force -w @orqestria/i18n` (`--force`, or `ORQESTRIA_I18N_FORCE=1`) always compiles.
- The old record is deleted before a compile starts and the new one is written (to a temporary name,
  then renamed) only after it ended and only if the inputs did not change meanwhile, so an
  interrupted compile never leaves a record that claims fresh output.
- Runs that start together (two packages' `pretest` hooks) take turns through a lock folder
  (`src/paraglide.lock`): the second finds the output fresh and skips. A lock whose run died, or
  that nobody touched for a minute, is taken over; delete `src/paraglide.lock` by hand if one ever
  seems stuck.
- When in doubt, delete `src/paraglide/` and `src/paraglide.fingerprint.json`: the next run compiles.

## Where the language comes from

- **UI:** the choice saved in this browser (`orqestria.locale`, set on the System page), else the
  browser's language, else English. Changing it reloads the page.
- **Runtime:** the UI sends `Accept-Language` with every API call; messages rendered while that
  request runs (error messages first of all) use its language, everything else English.
  `DomainError` only takes a `LocalizedString`, so a raw string literal does not compile; wrap text
  that cannot be translated (git output) in `verbatim()`.
- **Prompts for the agents stay English.** They are model input, not text a person reads.

## Guards

- `test/catalog.test.ts`: same keys and placeholders in every language, prefix rule, no empty text.
- `test/freshness.test.ts`, `test/build.test.ts`: when the compile is skipped, when it runs, and
  that two runs at once and an interrupted compile leave nothing stale behind.
- `packages/ui/test/i18nGuard.test.ts`: no prose string literals in UI code and no untagged text in
  `app/index.html`. A literal that is not user-facing gets `// i18n-ignore` on its line.
