# envgap

See what's missing between `.env`, `.env.example` and your CI secrets, and sync them. Zero dependencies.

[![npm](https://img.shields.io/npm/v/envgap)](https://www.npmjs.com/package/envgap)
[![CI](https://github.com/acus9345/envgap/actions/workflows/ci.yml/badge.svg)](https://github.com/acus9345/envgap/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/envgap)](LICENSE)

A teammate adds `STRIPE_KEY` to their `.env` and forgets `.env.example`. Someone else pulls, the app crashes on boot. The deploy fails a week later because nobody added the secret to GitHub Actions either. `envgap` shows all three gaps in one run:

```
.env is missing 1 variable from .env.example:
  SENTRY_DSN

.env.example doesn't list 1 variable from .env:
  STRIPE_KEY  add with: envgap sync

GitHub (acme/shop) has no secret or variable for 1 name in .env.example:
  SENTRY_DSN  gh secret set SENTRY_DSN

Workflows use 1 name that GitHub (acme/shop) doesn't have:
  NPM_TOKEN  secret in .github/workflows/release.yml:41

3 problems. Run envgap sync to document new variables.
```

- **Three-way check:** your `.env`, the example, and the secrets and variables in GitHub Actions (or any CI, from a list of names).
- **Workflow scan:** finds `${{ secrets.X }}` and `${{ vars.X }}` in your workflows that aren't set.
- **Safe sync:** adds new names to `.env.example` with empty values, never your real values. Or fills a fresh `.env` from the example.
- **Never reads secret values.** GitHub only returns names, and that's all envgap asks for.
- Exit codes for CI, `--json` output, Windows-friendly (reads UTF-16 `.env` files PowerShell creates).

## Install

```bash
npm install --save-dev envgap
```

Or run it without installing: `npx envgap`.

## Check

```bash
npx envgap
```

Compares `.env` with `.env.example` (or `.env.sample`, `.env.template`, `.env.dist`). Exit code `0` when they line up, `1` when something is missing, `2` for bad usage.

- **Missing** variables (in the example, not in `.env`) fail the check.
- **Empty** values and **undocumented** variables (in `.env`, not in the example) are warnings. `--strict` makes them fail too.

Compare with GitHub Actions too:

```bash
npx envgap --github                    # repository secrets and variables
npx envgap --github --gh-env production   # plus a deployment environment's
```

This uses the [GitHub CLI](https://cli.github.com) you're logged in with (`gh auth login`). It also scans `.github/workflows/*.yml` and lists secrets the workflows use that GitHub doesn't have. `GITHUB_TOKEN` is built in, so it never counts.

For other CI providers, give envgap the names:

```bash
npx envgap --secrets STRIPE_KEY,SENTRY_DSN
npx envgap --secrets-file ci-names.txt     # one name per line; KEY=value lines work too
```

Variables only needed locally (a dev port, a debug flag) can be skipped with `--ignore`:

```bash
npx envgap --github --ignore PORT,DEBUG_*
```

## Sync

```bash
npx envgap sync            # add names from .env to .env.example, with empty values
npx envgap sync --to env   # add names from .env.example to .env, with the example's values
npx envgap sync --dry-run  # show what would be added
```

Sync only appends, under a `# Added by envgap on <date>` comment. Existing lines, comments and values are never changed or removed. If the target file doesn't exist, it's created, so `npx envgap sync` turns an existing `.env` into a starter `.env.example`, and `npx envgap sync --to env` gives a new teammate a `.env` to fill in.

## Options

| Option | What it does |
| --- | --- |
| `-e, --env <file>` | Local env file. Repeat to merge several, later ones win: `-e .env -e .env.local`. Default `.env`. |
| `-x, --example <file>` | Example file. Default: the first that exists of `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `example.env`. |
| `--github` | Compare with GitHub Actions secrets and variables, and scan workflows. |
| `--gh-env <name>` | Include a GitHub deployment environment. |
| `--repo <owner/name>` | GitHub repository, when not the current folder's. |
| `--secrets <names>` | CI names to compare with, comma-separated. |
| `--secrets-file <file>` | CI names from a file. |
| `-i, --ignore <names>` | Names to skip, comma-separated, `*` wildcards. |
| `--strict` | Also fail on empty values and undocumented variables. |
| `--json` | Machine-readable output. |
| `-C, --cwd <dir>` | Run as if started in `<dir>`. |

## In CI

```yaml
- name: Check env docs and secrets
  run: npx envgap --github --ignore PORT
  env:
    GH_TOKEN: ${{ github.token }}
```

Without a `.env` file in CI, envgap says so and still checks the example against GitHub. Listing secrets needs a token with read access to the repository's Actions secrets, which the default `GITHUB_TOKEN` may not have; a fine-grained token with "Secrets: read" works.

## Library

```js
import { findGaps, readEnvFile, scanWorkflows } from "envgap";

const gaps = findGaps({
  env: readEnvFile(".env")?.values,
  example: readEnvFile(".env.example").values,
  ci: ["STRIPE_KEY", "SENTRY_DSN"],
  workflowRefs: scanWorkflows(process.cwd()),
});
// { missingInEnv, emptyInEnv, undocumented, missingInCi, workflowUnset }
```

Also exported: `githubNames()`, `planSync()` / `applySync()`, `workflowRefs()`, `parseEnv()`.

## Related

[envshape](https://www.npmjs.com/package/envshape) validates and types env variables at runtime. [vite-plugin-env-parity](https://www.npmjs.com/package/vite-plugin-env-parity) and [env-parity-plugin](https://www.npmjs.com/package/env-parity-plugin) fail your build when the example and env disagree.

## License

MIT
