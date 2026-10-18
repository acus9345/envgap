/**
 * See what's missing between `.env`, `.env.example` and CI secrets.
 *
 * @example
 * import { findGaps, readEnvFile } from "envgap";
 *
 * const gaps = findGaps({ env: readEnvFile(".env")?.values, example: readEnvFile(".env.example")!.values });
 * console.log(gaps.missingInEnv);
 */
export { BUILT_IN_SECRETS, findGaps, ignoreMatcher, problemCount, workflowRefs } from "./gaps.js";
export type { GapInput, Gaps, WorkflowRef } from "./gaps.js";
export { parseEnv, parseEnvDetailed } from "./parse.js";
export type { EnvMap, ParseIssue, ParseResult } from "./parse.js";
export { EnvgapError, EXAMPLE_NAMES, findExample, githubNames, parseNameList, readEnvFile, scanWorkflows } from "./sources.js";
export type { GithubNames } from "./sources.js";
export { applySync, planSync } from "./sync.js";
export type { SyncPlan } from "./sync.js";
