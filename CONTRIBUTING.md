# Build Orqestria with us

Orqestria is open source, and we would love to develop it together with you. Fix a bug, add a feature, improve a
translation, write a better explanation or tell us what is missing. Small contributions count just as much as big ones.

## Choose how you want to help

| You want to | Do this |
| --- | --- |
| Report a bug | [Open a bug report](https://github.com/WiredSign/Orqestria-Coder/issues/new?template=bug.yml) |
| Suggest a feature | [Open a feature request](https://github.com/WiredSign/Orqestria-Coder/issues/new?template=feature.yml) |
| Fix a bug, a text or a translation | Send a pull request. A small fix needs no issue first |
| Build a feature or change how something works | Open a feature request first, so we can agree on the direction before you spend time on it |
| Find something to work on | Look at the [open issues](https://github.com/WiredSign/Orqestria-Coder/issues) and leave a comment on the one you take |
| Report a security problem | [Report it privately](https://github.com/WiredSign/Orqestria-Coder/security/advisories/new), never in a public issue |

You can write in English, Hungarian or German.

## Set up the project

You need Node.js 24 or newer, Git 2.38 or newer, and macOS, Linux or WSL 2 on Windows.

1. Fork the repository on GitHub and clone your fork.
2. Install, build the interface and start it with demo agents, which make no model calls:

   ```bash
   npm ci
   npm run build -w @orqestria/ui
   npm run build:phone -w @orqestria/remote-ui
   node bin/orqestria.mjs start --scripted --port 4390 --home ~/.orqestria-dev
   ```

   Open the address it prints. The separate port and `--home` folder keep it away from an Orqestria you already use.
3. Create a branch for your change:

   ```bash
   git switch -c fix-short-description
   ```

The [package overview](README.md#develop) shows where things live.

## Specification for a change

A pull request is ready when all of these are true:

1. **One purpose.** It solves one problem. Unrelated cleanup goes into its own pull request.
2. **The smallest complete solution.** Follow the patterns that are already there. Add a dependency, a setting or an
   abstraction only if this change needs it. Leave no placeholders or unused code.
3. **A test for changed behaviour.** Write a test that fails without your change and passes with it. Pure text or
   styling changes need no test.
4. **A rule, not a special case.** Orqestria works with any project, team and language. Do not tie behaviour to a
   particular agent name, project type or language, and do not guess meaning from keywords in what people write.
5. **Three languages.** Every text a person reads comes from `packages/i18n/messages`, in English, Hungarian and
   German. If you do not speak one of them, add your best attempt and say so. We will help.
6. **Safe with people's data.** Never delete or reset a user's data, database or files without asking them. Say how to
   undo a change that touches stored data.
7. **Accessible.** New interface parts work with the keyboard and have readable names. Add a screenshot of the result.
8. **Nothing private.** No keys, personal data or customer names in code, tests, screenshots or logs.

## Check your change

Run the tests closest to your change first, for example:

```bash
npm test -w @orqestria/server -- test/correspondingSource.test.ts
npm test -w @orqestria/i18n
npm run typecheck
```

`npm test` runs everything and can take a long time. If you could not run something, say so in the pull request. That is
fine, and much better than guessing.

## Send the pull request

1. Commit with a sign-off: `git commit -s -m "fix(ui): keep the selected project after a reload"`. Start with `fix`,
   `feat` or `docs` and say what changes for the user.
2. Push your branch to your fork and open a pull request against `main`. The template asks what changed, why, and how
   you checked it.
3. A maintainer reviews it. We may ask questions or suggest a smaller version. Push further commits to the same branch.

**You used AI to write it?** Welcome, this is an AI development tool. Read and understand the change yourself, run the
checks, and be ready to answer questions about it.

### How your change reaches the app

Our release build comes from an internal repository, and this public repository receives its source with each release.
When we accept your pull request, we add the change there too, with you credited as its author. It reaches the
downloadable app with a later release. We tell you in the pull request which one.

## Licence of your contribution

You keep the copyright in your work. By contributing, you agree to license it under the project's terms: the
[AGPL, version 3 only](LICENSE), with the [origin notices](LICENSING.md).

The sign-off line (`Signed-off-by: Your Name <you@example.com>`) confirms that you wrote the change or have the right to
submit it, as described in the [Developer Certificate of Origin](https://developercertificate.org/). Your name and that
email address become public in the Git history. GitHub offers a
[private email address](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-email-preferences/setting-your-commit-email-address)
if you prefer one.

## Be kind

Assume good intent, discuss the work and not the person, and help newcomers. We remove abusive or harassing content.

Thank you for building this with us. 💜
