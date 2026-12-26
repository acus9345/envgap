import type { EnvMap } from "./parse.js";
import { yamlScalars, type YamlScalar } from "./yaml.js";

/** A secret or variable referenced in a GitHub Actions workflow. */
export interface WorkflowRef {
  name: string;
  kind: "secret" | "variable";
  /** Workflow file, relative to the project root. */
  file: string;
  line: number;
}

/** Everything to compare. Leave a source out to skip its checks. */
export interface GapInput {
  /** Variables in the local env file(s). */
  env?: EnvMap;
  /** Variables listed in the example file. */
  example: EnvMap;
  /** Secret and variable names configured in CI. */
  ci?: readonly string[];
  /** Secrets and variables the workflows use. */
  workflowRefs?: readonly WorkflowRef[];
  /** Names to leave out of every check. `*` is a wildcard. */
  ignore?: readonly string[];
}

/** What doesn't line up. */
export interface Gaps {
  /** In the example, not in the env file. */
  missingInEnv: string[];
  /** In the env file with an empty value, but the example lists them. */
  emptyInEnv: string[];
  /** In the env file, not in the example. */
  undocumented: string[];
  /** In the example, not set in CI. */
  missingInCi: string[];
  /** Used by a workflow but not set in CI. */
  workflowUnset: WorkflowRef[];
}

/** Secrets every GitHub Actions run has without configuring them. */
export const BUILT_IN_SECRETS = new Set(["GITHUB_TOKEN"]);

/** Compare the sources. Lists are sorted by name. */
export function findGaps(input: GapInput): Gaps {
  const ignored = ignoreMatcher(input.ignore ?? []);
  const exampleKeys = Object.keys(input.example).filter((k) => !ignored(k));
  const gaps: Gaps = { missingInEnv: [], emptyInEnv: [], undocumented: [], missingInCi: [], workflowUnset: [] };

  if (input.env !== undefined) {
    const env = input.env;
    for (const key of exampleKeys) {
      if (!Object.hasOwn(env, key)) gaps.missingInEnv.push(key);
      else if ((env[key] ?? "").trim() === "") gaps.emptyInEnv.push(key);
    }
    for (const key of Object.keys(env)) {
      if (!ignored(key) && !Object.hasOwn(input.example, key)) gaps.undocumented.push(key);
    }
  }

  if (input.ci !== undefined) {
    const ci = new Set(input.ci.map((n) => n.toUpperCase()));
    // GitHub stores names upper-cased, so compare without case.
    for (const key of exampleKeys) if (!ci.has(key.toUpperCase())) gaps.missingInCi.push(key);
    if (input.workflowRefs) {
      const seen = new Set<string>();
      for (const ref of input.workflowRefs) {
        const id = `${ref.kind}:${ref.name.toUpperCase()}`;
        if (ignored(ref.name) || BUILT_IN_SECRETS.has(ref.name.toUpperCase()) || ci.has(ref.name.toUpperCase()) || seen.has(id)) continue;
        seen.add(id);
        gaps.workflowUnset.push(ref);
      }
    }
  }

  for (const list of [gaps.missingInEnv, gaps.emptyInEnv, gaps.undocumented, gaps.missingInCi]) list.sort();
  gaps.workflowUnset.sort((a, b) => a.name.localeCompare(b.name));
  return gaps;
}

/** Build a matcher for exact names and `*` wildcard patterns. */
export function ignoreMatcher(patterns: readonly string[]): (name: string) => boolean {
  const exact = new Set<string>();
  const regexes: RegExp[] = [];
  for (const p of patterns) {
    if (p.includes("*")) {
      regexes.push(new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`));
    } else exact.add(p);
  }
  return (name) => exact.has(name) || regexes.some((r) => r.test(name));
}

/** Find `${{ secrets.NAME }}` and `${{ vars.NAME }}` in workflow text, and the same names in `if:` conditions. */
export function workflowRefs(text: string, file: string): WorkflowRef[] {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = src.split("\n");
  const refs: WorkflowRef[] = [];
  let line = 0;
  let lineEnd = lines[0]!.length;
  for (const scalar of yamlScalars(src)) {
    for (const ref of expressionRefs(scalar.text, isCondition(scalar))) {
      // Scalars and their references come in source order, so the line only moves forward.
      while (scalar.offsets[ref.index]! > lineEnd) lineEnd += lines[++line]!.length + 1;
      if (/^\s*#/.test(lines[line]!)) continue;
      refs.push({ name: ref.name, kind: ref.kind, file, line: line + 1 });
    }
  }
  return refs;
}

/** Keys whose mappings hold names people choose, so an `if` in one is just a name. */
const NAME_MAPS = new Set(["env", "with", "inputs", "outputs", "secrets", "matrix"]);

/** Is this the `if:` of a job or step? Its value is an expression even without `${{ }}`. */
function isCondition({ key, path }: YamlScalar): boolean {
  // The second level under `jobs` is a job's own name, which may be "env" too.
  return key === "if" && !path.some((k, i) => k !== undefined && NAME_MAPS.has(k) && !(i === 1 && path[0] === "jobs"));
}

type ExpressionRef = Pick<WorkflowRef, "name" | "kind"> & { index: number };

/**
 * The `secrets` and `vars` a value reads. Only looks inside `${{ }}`, unless the value is a condition without
 * any: like GitHub, one that has `${{ }}` counts as text around expressions, even when they're in quotes.
 */
function expressionRefs(value: string, isCondition: boolean): ExpressionRef[] {
  const refs: ExpressionRef[] = [];
  // The last alternative skips string literals. `secrets['NAME']` is matched before its quotes are reached.
  // `matrix.vars.NAME` is a property of another context.
  const token = /\$\{\{|\}\}|(?<![\w-]|\.\s*)(secrets|vars)\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])|'(?:[^']|'')*'/g;
  const bare = isCondition && !value.includes("${{");
  let inside = bare;
  for (let m = token.exec(value); m; m = token.exec(value)) {
    if (m[0] === "${{") inside = true;
    else if (m[0] === "}}") inside = bare;
    else if (!inside) token.lastIndex = m.index + 1; // an apostrophe in ordinary text opens nothing
    else if (m[1] !== undefined) refs.push({ name: (m[2] ?? m[3])!, kind: m[1] === "secrets" ? "secret" : "variable", index: m.index });
  }
  return refs;
}

/** Total count of problems. Empty values and undocumented variables count only when `strict`. */
export function problemCount(gaps: Gaps, strict: boolean): number {
  return (
    gaps.missingInEnv.length +
    gaps.missingInCi.length +
    gaps.workflowUnset.length +
    (strict ? gaps.emptyInEnv.length + gaps.undocumented.length : 0)
  );
}
