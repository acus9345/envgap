# Changelog

All notable changes to this project are documented here. This project follows [Semantic Versioning](https://semver.org/).

## [0.1.2] - 2026-12-27

### Fixed

- `envgap sync` keeps a UTF-16 file in UTF-16. It used to rewrite the file as garbled UTF-8, losing what was in it.
- `envgap sync --to env` copies values with quotes or backslashes, such as `'{"a":1}'` and `'C:\dir'`, so that other `.env` loaders read them back unchanged. It also escapes carriage returns.
- `KEY= # comment` is an empty value, not the comment.
- A quoted value that ends in a backslash, such as `DIR="C:\dir\"`, and a quote that is never closed no longer hide the variables on the lines after them. Unknown escapes such as `\U` in `"C:\Users"` keep their backslash, like in dotenv.
- `${{ matrix.vars.NAME }}` and other properties called `secrets` or `vars` are no longer reported as missing secrets or variables.
- `--secrets-file` reads UTF-16 files, which PowerShell's `>` creates.
- The report no longer says that a `.env` file that doesn't exist lines up, and lists a secret and a variable with the same name separately.

## [0.1.1] - 2026-12-25

### Fixed

- The workflow scan reads the YAML instead of matching line by line. It now finds `if:` conditions in `{ ... }` steps, with a quoted key, in a `>` or `|` block, and on the line after `if:`, and `${{ }}` expressions that span lines.
- Names inside a string literal, such as `${{ 'secrets.NOT_USED' }}`, are no longer reported, whatever YAML quoting is around them. Neither is an environment variable or input that happens to be called `if`.

## [0.1.0] - 2026-10-18

### Added

- `envgap` (check): compares `.env` with `.env.example` and reports missing, empty and undocumented variables. Exit code 1 when something is missing.
- `--github` compares the example with GitHub Actions secrets and variables through the gh CLI (names only), with `--gh-env` for deployment environments, and lists secrets that workflows use but GitHub doesn't have.
- `--secrets` and `--secrets-file` for any other CI provider.
- `envgap sync`: appends new names to the example (never values), or `--to env` fills `.env` from the example. Never changes existing lines. `--dry-run` supported.
- `--ignore` with wildcards, `--strict`, `--json`, `--cwd`, several `--env` files, UTF-16 and BOM env files.
- Library API: `findGaps()`, `readEnvFile()`, `scanWorkflows()`, `githubNames()`, `planSync()`, `applySync()`.

[0.1.2]: https://github.com/acus9345/envgap/releases/tag/v0.1.2
[0.1.1]: https://github.com/acus9345/envgap/releases/tag/v0.1.1
[0.1.0]: https://github.com/acus9345/envgap/releases/tag/v0.1.0
