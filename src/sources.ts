import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { workflowRefs, type WorkflowRef } from "./gaps.js";
import { parseEnvDetailed, type EnvMap } from "./parse.js";

/** A problem reading inputs. The message says how to fix it. */
export class EnvgapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvgapError";
  }
}

/** Example file names tried in order when none is given. */
export const EXAMPLE_NAMES = [".env.example", ".env.sample", ".env.template", ".env.dist", "example.env"];

/** How a text file is saved. */
export type Encoding = "utf8" | "utf16le" | "utf16be";

/** Decode a text file, dropping its byte-order mark. UTF-16 (PowerShell's `>`) and BOMs are common on Windows. */
export function decodeText(bytes: Buffer): { text: string; encoding: Encoding } {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: bytes.subarray(2).toString("utf16le"), encoding: "utf16le" };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2))).swap16();
    return { text: swapped.toString("utf16le"), encoding: "utf16be" };
  }
  return { text: bytes.toString("utf8").replace(/^\uFEFF/, ""), encoding: "utf8" };
}

/** Read and parse an env file. Returns `undefined` when it doesn't exist. */
export function readEnvFile(path: string): { values: EnvMap; warnings: string[] } | undefined {
  let text: string;
  try {
    text = decodeText(readFileSync(path)).text;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "EISDIR") throw new EnvgapError(`${path} is a folder, not a file.`);
    throw new EnvgapError(`Can't read ${path}: ${(error as Error).message}`);
  }
  const { values, issues } = parseEnvDetailed(text);
  return { values, warnings: issues.map((i) => `${path}:${i.line}: ${i.message}`) };
}

/** Find the example file: the given path, or the first of {@link EXAMPLE_NAMES} that exists. */
export function findExample(root: string, given?: string): string | undefined {
  if (given !== undefined) return given;
  return EXAMPLE_NAMES.map((n) => join(root, n)).find((p) => existsSync(p));
}

/** Every secret and variable referenced in `.github/workflows/*.yml`. */
export function scanWorkflows(root: string): WorkflowRef[] {
  const dir = join(root, ".github", "workflows");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort();
  } catch {
    return [];
  }
  const refs: WorkflowRef[] = [];
  for (const f of files) {
    const path = join(dir, f);
    refs.push(...workflowRefs(readFileSync(path, "utf8"), relative(root, path).replaceAll("\\", "/")));
  }
  return refs;
}

/** Secret and variable names from GitHub, via the `gh` CLI. */
export interface GithubNames {
  repo: string;
  secrets: string[];
  variables: string[];
}

/**
 * List the repository's Actions secrets and variables (names only; GitHub never returns values).
 * @param root - folder inside the repository.
 * @param environment - also include this deployment environment's secrets and variables.
 * @param repo - `owner/name`, when not the folder's own repository.
 */
export function githubNames(root: string, environment?: string, repo?: string): GithubNames {
  const gh = (args: string[], withRepo = true): unknown => {
    const command = process.env.ENVGAP_GH ?? "gh";
    // ENVGAP_GH may point at a script, which runs with this Node.
    const [file, pre] = /\.[cm]?js$/.test(command) ? [process.execPath, [command]] : [command, []];
    const r = spawnSync(file, [...pre, ...args, ...(repo && withRepo ? ["--repo", repo] : [])], { cwd: root, encoding: "utf8", windowsHide: true });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new EnvgapError("The GitHub CLI (gh) isn't installed. Install it from https://cli.github.com and run `gh auth login`, or pass names with --secrets.");
    }
    if (r.status !== 0) {
      const why = `${r.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
      if (/auth login|not logged/i.test(why)) throw new EnvgapError("gh isn't logged in. Run `gh auth login` first.");
      if (/no git remote|not a git repository|could not determine/i.test(why)) {
        throw new EnvgapError("This folder isn't a GitHub repository. Run envgap inside one, or pass --repo owner/name.");
      }
      throw new EnvgapError(`gh ${args.join(" ")} failed: ${why || `exit code ${r.status}`}`);
    }
    try {
      return JSON.parse(r.stdout || "[]");
    } catch {
      throw new EnvgapError(`gh ${args.join(" ")} printed something envgap couldn't read.`);
    }
  };
  const names = (list: unknown): string[] =>
    Array.isArray(list) ? list.map((x) => String((x as { name?: unknown }).name ?? "")).filter(Boolean) : [];
  const env = environment ? ["--env", environment] : [];
  const secrets = names(gh(["secret", "list", "--json", "name"]));
  const variables = names(gh(["variable", "list", "--json", "name"]));
  if (environment) {
    secrets.push(...names(gh(["secret", "list", "--json", "name", ...env])));
    variables.push(...names(gh(["variable", "list", "--json", "name", ...env])));
  }
  const repoName = repo ?? (String((gh(["repo", "view", "--json", "nameWithOwner"], false) as { nameWithOwner?: unknown }).nameWithOwner ?? "") || "this repository");
  return { repo: repoName, secrets: [...new Set(secrets)], variables: [...new Set(variables)] };
}

/** Names from a text file or list: one per line or comma-separated, `#` comments allowed, `KEY=value` lines take the key. */
export function parseNameList(text: string): string[] {
  return text
    .split(/[\r\n,]+/)
    .map((l) => l.replace(/#.*$/, "").trim())
    .map((l) => l.replace(/^export\s+/, "").split("=")[0]!.trim())
    .filter((n) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(n));
}
