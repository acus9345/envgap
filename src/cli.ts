#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { findGaps, problemCount, type WorkflowRef } from "./gaps.js";
import type { EnvMap } from "./parse.js";
import { EnvgapError, EXAMPLE_NAMES, findExample, githubNames, parseNameList, readEnvFile, scanWorkflows } from "./sources.js";
import { applySync, planSync } from "./sync.js";

const HELP = `envgap - see what's missing between .env, .env.example and CI secrets

Usage:
  envgap [check] [options]       Compare and report (the default).
  envgap sync [options]          Add missing names so the files line up.

Check options:
  -e, --env <file>          Local env file to compare. Repeat to merge several. Default: .env
  -x, --example <file>      Example file. Default: the first of ${EXAMPLE_NAMES.join(", ")}
      --github              Also compare with this repo's GitHub Actions secrets and variables
                            (uses the gh CLI; names only, values are never read).
      --gh-env <name>       Include a GitHub deployment environment, e.g. production.
      --repo <owner/name>   GitHub repository, when not the current folder's.
      --secrets <names>     CI secret names to compare with, comma-separated (any CI).
      --secrets-file <file> Same, from a file: one name per line, or KEY=... lines.
  -i, --ignore <names>      Names to skip, comma-separated. * is a wildcard.
      --strict              Also fail on empty values and variables the example doesn't list.
      --json                Print the result as JSON.

Sync options:
      --to <example|env>    example (default): add names from the env file to the example,
                            with empty values. env: add names from the example to the env
                            file, with the example's values. Existing lines are never changed.
      --dry-run             Show what would be added without writing.

Other:
  -C, --cwd <dir>           Run as if started in <dir>.
  -h, --help                Show this help.
  -v, --version             Show the version number.

Exit codes: 0 everything lines up, 1 something is missing, 2 bad usage or unreadable input.

Examples:
  envgap
  envgap --github --gh-env production
  envgap --secrets-file vercel-env-names.txt
  envgap sync --dry-run
  envgap sync --to env
`;

class UsageError extends Error {}

const useColor = process.stdout.isTTY === true && !("NO_COLOR" in process.env);
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const red = paint(31);
const yellow = paint(33);
const green = paint(32);
const dim = paint(2);

function version(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

function list(names: readonly string[], note?: (name: string, index: number) => string): string {
  const width = Math.max(...names.map((n) => n.length));
  return names
    .map((n, i) => {
      const hint = note?.(n, i);
      return `  ${n}${hint ? `${" ".repeat(width - n.length + 2)}${dim(hint)}` : ""}`;
    })
    .join("\n");
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function run(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        env: { type: "string", short: "e", multiple: true },
        example: { type: "string", short: "x" },
        github: { type: "boolean" },
        "gh-env": { type: "string" },
        repo: { type: "string" },
        secrets: { type: "string", multiple: true },
        "secrets-file": { type: "string" },
        ignore: { type: "string", short: "i", multiple: true },
        strict: { type: "boolean" },
        json: { type: "boolean" },
        to: { type: "string" },
        "dry-run": { type: "boolean" },
        cwd: { type: "string", short: "C" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  const command = positionals[0] ?? "check";
  if (!["check", "sync"].includes(command) || positionals.length > 1) {
    throw new UsageError(`unknown command "${positionals.join(" ")}". Use "envgap check" or "envgap sync".`);
  }

  const root = resolve(values.cwd ?? ".");
  const show = (p: string) => {
    const rel = relative(root, p).replaceAll("\\", "/");
    return rel === "" ? basename(p) : rel.startsWith("../") || isAbsolute(rel) ? p : rel;
  };
  const envPaths = (values.env ?? [".env"]).map((p) => resolve(root, p));
  const examplePath = findExample(root, values.example === undefined ? undefined : resolve(root, values.example));
  const warnings: string[] = [];

  const envFiles = envPaths.map((p) => ({ path: p, read: readEnvFile(p) }));
  for (const f of envFiles) warnings.push(...(f.read?.warnings ?? []));
  const env: EnvMap | undefined = envFiles.some((f) => f.read)
    ? Object.assign(Object.create(null) as EnvMap, ...envFiles.map((f) => f.read?.values ?? {}))
    : undefined;
  const example = examplePath === undefined ? undefined : readEnvFile(examplePath);
  warnings.push(...(example?.warnings ?? []));

  if (command === "sync") {
    const to = values.to ?? "example";
    if (to !== "example" && to !== "env") throw new UsageError(`--to must be "example" or "env", not "${to}".`);
    let plan;
    if (to === "example") {
      if (env === undefined) throw new UsageError(`can't find ${envPaths.map(show).join(", ")} to copy names from.`);
      const target = examplePath ?? resolve(root, ".env.example");
      plan = planSync(env, example?.values, target, false);
    } else {
      if (example === undefined || examplePath === undefined) throw new UsageError(missingExample(root, values.example));
      plan = planSync(example.values, envFiles[0]!.read?.values, envPaths[0]!, true);
    }
    if (plan.keys.length === 0) {
      process.stdout.write(`${green("✓")} ${show(plan.target)} already has every name. Nothing to add.\n`);
      return 0;
    }
    const verb = values["dry-run"] ? "Would add" : "Added";
    if (!values["dry-run"]) applySync(plan);
    process.stdout.write(
      `${verb} ${plural(plan.keys.length, "variable")} to ${show(plan.target)}${plan.creates ? " (new file)" : ""}:\n${plan.lines.map((l) => `  ${l}`).join("\n")}\n`,
    );
    if (to === "env" && !values["dry-run"]) process.stdout.write(dim(`Fill in real values in ${show(plan.target)} where the example only has placeholders.\n`));
    return 0;
  }

  if (example === undefined) throw new UsageError(missingExample(root, values.example));

  if (!values.github && (values["gh-env"] !== undefined || values.repo !== undefined)) {
    throw new UsageError("--gh-env and --repo require --github.");
  }

  let ci: string[] | undefined;
  let ciLabel = "CI";
  let refs: WorkflowRef[] | undefined;
  if (values.github) {
    const names = githubNames(root, values["gh-env"], values.repo);
    ci = [...names.secrets, ...names.variables];
    ciLabel = `GitHub (${names.repo}${values["gh-env"] ? `, environment ${values["gh-env"]}` : ""})`;
    refs = scanWorkflows(root);
  }
  if (values.secrets !== undefined || values["secrets-file"] !== undefined) {
    ci = [...(ci ?? []), ...parseNameList((values.secrets ?? []).join(","))];
    if (values["secrets-file"] !== undefined) {
      try {
        ci.push(...parseNameList(readFileSync(resolve(root, values["secrets-file"]), "utf8")));
      } catch {
        throw new UsageError(`can't read --secrets-file "${values["secrets-file"]}".`);
      }
    }
    if (!values.github) ciLabel = "CI";
  }

  const ignore = (values.ignore ?? []).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
  const gaps = findGaps({
    ...(env === undefined ? {} : { env }),
    example: example.values,
    ...(ci === undefined ? {} : { ci }),
    ...(refs === undefined ? {} : { workflowRefs: refs }),
    ignore,
  });
  const problems = problemCount(gaps, values.strict === true);

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: problems === 0, problems, example: show(examplePath!), env: envPaths.map(show), envFound: env !== undefined, ...gaps, warnings }, null, 2)}\n`,
    );
    return problems === 0 ? 0 : 1;
  }

  const out: string[] = [];
  const envName = envPaths.map(show).join(" + ");
  const exName = show(examplePath!);
  for (const w of warnings) out.push(yellow(`warning: ${w}`));
  if (env === undefined) {
    out.push(yellow(`${envName} doesn't exist yet.`) + ` Create it with ${dim("envgap sync --to env")}.`);
  } else {
    out.push(...section(gaps.missingInEnv, red, `${envName} is missing ${plural(gaps.missingInEnv.length, "variable")} from ${exName}:`));
    out.push(...section(gaps.emptyInEnv, values.strict ? red : yellow, `${envName} leaves ${plural(gaps.emptyInEnv.length, "variable")} empty:`));
    out.push(
      ...section(gaps.undocumented, values.strict ? red : yellow, `${exName} doesn't list ${plural(gaps.undocumented.length, "variable")} from ${envName}:`, () => "add with: envgap sync"),
    );
  }
  if (ci !== undefined) {
    out.push(
      ...section(gaps.missingInCi, red, `${ciLabel} has no secret or variable for ${plural(gaps.missingInCi.length, "name")} in ${exName}:`, (n) =>
        values.github ? `gh secret set ${n}${values["gh-env"] ? ` --env ${values["gh-env"]}` : ""}` : "",
      ),
    );
    if (gaps.workflowUnset.length > 0) {
      out.push(
        ...section(
          gaps.workflowUnset.map((r) => r.name),
          red,
          `Workflows use ${plural(gaps.workflowUnset.length, "name")} that ${ciLabel} doesn't have:`,
          (_, i) => {
            const r = gaps.workflowUnset[i]!;
            return `${r.kind} in ${r.file}:${r.line}`;
          },
        ),
      );
    }
  }
  if (problems === 0) {
    const scope = [...(env === undefined ? [] : [envName]), exName, ...(ci === undefined ? [] : [ciLabel])];
    if (scope.length >= 2) out.push(`${green("✓")} ${scope.join(", ")} line up.`);
  } else {
    out.push(red(`${plural(problems, "problem")}.`) + (gaps.undocumented.length > 0 ? ` Run ${dim("envgap sync")} to document new variables.` : ""));
  }
  process.stdout.write(`${out.join("\n")}\n`);
  return problems === 0 ? 0 : 1;
}

function section(names: readonly string[], color: (s: string) => string, title: string, note?: (n: string, index: number) => string): string[] {
  if (names.length === 0) return [];
  return [color(title), list(names, note), ""];
}

function missingExample(root: string, given: string | undefined): string {
  return given === undefined
    ? `can't find an example file (looked for ${EXAMPLE_NAMES.join(", ")} in ${root}). Create one with "envgap sync", or pass --example.`
    : `can't find example file "${given}".`;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError || error instanceof EnvgapError) {
    process.stderr.write(`envgap: ${error.message}\n${error instanceof UsageError ? 'Run "envgap --help" for usage.\n' : ""}`);
    process.exitCode = 2;
  } else {
    throw error;
  }
}
