import { readFileSync, writeFileSync } from "node:fs";
import type { EnvMap } from "./parse.js";
import { decodeText, EnvgapError, type Encoding } from "./sources.js";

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

/** Append the planned lines to the target, under a dated comment. The file keeps its encoding. */
export function applySync(plan: SyncPlan, today = new Date()): void {
  if (plan.lines.length === 0) return;
  let bytes: Buffer = Buffer.alloc(0);
  try {
    bytes = readFileSync(plan.target);
  } catch (error) {
    // A missing target is created. Anything else must not be overwritten.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new EnvgapError(`Can't read ${plan.target}: ${(error as Error).message}`);
    }
  }
  const { text: existing, encoding } = decodeText(bytes);
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const sep = existing === "" || existing.endsWith("\n") ? "" : eol;
  const header = `${existing === "" ? "" : eol}# Added by envgap on ${today.toISOString().slice(0, 10)}${eol}`;
  // Append to the bytes that are there, so nothing already in the file changes.
  writeFileSync(plan.target, Buffer.concat([bytes, encode(`${sep}${header}${plan.lines.join(eol)}${eol}`, encoding)]));
}

function encode(text: string, encoding: Encoding): Buffer {
  if (encoding === "utf8") return Buffer.from(text, "utf8");
  const bytes = Buffer.from(text, "utf16le");
  return encoding === "utf16be" ? bytes.swap16() : bytes;
}

function quote(value: string): string {
  if (value === "") return "";
  if (/^[A-Za-z0-9_./:@+,-]*$/.test(value)) return value;
  // Loaders disagree on what \" and \\ mean in double quotes, so use a quote that needs no escaping if there is one.
  if (/["\\]/.test(value) && !value.includes("\r")) {
    const free = ["'", "`"].find((q) => !value.includes(q));
    if (free !== undefined) return `${free}${value}${free}`;
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
}
