import { readFileSync, writeFileSync } from "node:fs";
import { parseEnvDetailed, type EnvMap } from "./parse.js";
import { EnvgapError } from "./sources.js";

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
  let utf16le = false;
  try {
    const bytes = readFileSync(plan.target);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      utf16le = true;
      existing = bytes.subarray(2).toString("utf16le");
    } else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      existing = bytes.subarray(3).toString("utf8");
    } else {
      existing = bytes.toString("utf8");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new EnvgapError(`Can't read ${plan.target}: ${(error as Error).message}`);
    }
  }
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const sep = existing === "" || existing.endsWith("\n") ? "" : eol;
  const header = `${existing === "" ? "" : eol}# Added by envgap on ${today.toISOString().slice(0, 10)}${eol}`;
  const next = `${existing}${sep}${header}${plan.lines.join(eol)}${eol}`;
  if (utf16le) {
    writeFileSync(plan.target, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(next, "utf16le")]));
  } else {
    writeFileSync(plan.target, next, "utf8");
  }
  // Make sure what we wrote parses back.
  parseEnvDetailed(next);
}

function quote(value: string): string {
  if (value === "") return "";
  if (/^[A-Za-z0-9_./:@+,-]*$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`;
}
