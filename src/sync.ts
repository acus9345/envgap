import { readFileSync, writeFileSync } from "node:fs";
import { parseEnvDetailed, type EnvMap } from "./parse.js";

/** What a sync would add. */
export interface SyncPlan {
  /** File that gets the new lines. */
  target: string;
  /** Lines to append, `KEY=value`. */
  lines: string[];
  /** Names being added. */
  keys: string[];
  /** Whether the target file has to be created. */
  creates: boolean;
}

/**
 * Plan adding variables from `source` that `target` lacks. Values are copied
 * only when `copyValues` is set: `.env.example` must never receive real values.
 * Existing lines are never changed or removed.
 */
export function planSync(source: EnvMap, target: EnvMap | undefined, targetPath: string, copyValues: boolean): SyncPlan {
  const keys = Object.keys(source).filter((k) => target === undefined || !Object.hasOwn(target, k));
  const lines = keys.map((k) => `${k}=${copyValues ? quote(source[k] ?? "") : ""}`);
  return { target: targetPath, lines, keys, creates: target === undefined };
}

/** Append the planned lines to the target, under a dated comment. */
export function applySync(plan: SyncPlan, today = new Date()): void {
  if (plan.lines.length === 0) return;
  let existing = "";
  try {
    existing = readFileSync(plan.target, "utf8");
  } catch {
    // A missing target is created.
  }
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const sep = existing === "" || existing.endsWith("\n") ? "" : eol;
  const header = `${existing === "" ? "" : eol}# Added by envgap on ${today.toISOString().slice(0, 10)}${eol}`;
  writeFileSync(plan.target, `${existing}${sep}${header}${plan.lines.join(eol)}${eol}`);
  // Make sure what we wrote parses back.
  parseEnvDetailed(readFileSync(plan.target, "utf8"));
}

function quote(value: string): string {
  if (value === "") return "";
  if (/^[A-Za-z0-9_./:@+,-]*$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}
