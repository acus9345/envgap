import type { EnvMap } from "./parse.js";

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
        const builtIn = ref.kind === "secret" && BUILT_IN_SECRETS.has(ref.name.toUpperCase());
        if (ignored(ref.name) || builtIn || ci.has(ref.name.toUpperCase()) || seen.has(id)) continue;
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

/** Find `${{ secrets.NAME }}` and `${{ vars.NAME }}` in workflow text. */
export function workflowRefs(text: string, file: string): WorkflowRef[] {
  const refs: WorkflowRef[] = [];
  const lines = text.split(/\r?\n/);
  for (const [i, rawLine] of lines.entries()) {
    const line = stripYamlComment(rawLine);
    if (line.trim() === "") continue;
    for (const m of line.matchAll(/(?<![.\w])(secrets|vars)\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)|(?<![.\w])(secrets|vars)\s*\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g)) {
      const scope = m[1] ?? m[3];
      const name = m[2] ?? m[4];
      // Only inside expressions: ${{ ... }} or an `if:` condition.
      const before = line.slice(0, m.index);
      const inExpression = before.lastIndexOf("${{") > before.lastIndexOf("}}") || /^\s*-?\s*if\s*:/.test(line);
      if (!inExpression || name === undefined) continue;
      refs.push({ name, kind: scope === "secrets" ? "secret" : "variable", file, line: i + 1 });
    }
  }
  return refs;
}

function stripYamlComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = undefined;
    } else if ((ch === "'" || ch === '"') && (i === 0 || !/\w/.test(line[i - 1] ?? ""))) {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
      return line.slice(0, i);
    }
  }
  return line;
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
