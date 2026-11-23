import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { applySync, findGaps, parseEnvDetailed, parseNameList, planSync, readEnvFile, workflowRefs } from "../dist/index.js";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "envgap-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

// A stand-in for the GitHub CLI that answers from FAKE_GH_* environment variables.
const FAKE_GH = `const a = process.argv.slice(2).join(" ");
if (a.startsWith("repo view")) console.log(JSON.stringify({ nameWithOwner: "me/app" }));
else if (a.startsWith("secret list")) console.log(JSON.stringify((a.includes("--env") ? process.env.FAKE_GH_ENV_SECRETS : process.env.FAKE_GH_SECRETS || "").split(",").filter(Boolean).map((name) => ({ name }))));
else if (a.startsWith("variable list")) console.log(JSON.stringify((process.env.FAKE_GH_VARS || "").split(",").filter(Boolean).map((name) => ({ name }))));
else { console.error("unexpected: " + a); process.exit(1); }
`;

function cli(args: string[], cwd: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });
}

describe("findGaps", () => {
  it("compares env, example, CI and workflows", () => {
    const gaps = findGaps({
      env: { A: "1", B: "", EXTRA: "x" },
      example: { A: "", B: "", C: "" },
      ci: ["a", "C"],
      workflowRefs: [
        { name: "NPM_TOKEN", kind: "secret", file: "ci.yml", line: 3 },
        { name: "GITHUB_TOKEN", kind: "secret", file: "ci.yml", line: 4 },
        { name: "NPM_TOKEN", kind: "secret", file: "release.yml", line: 9 },
      ],
    });
    assert.deepEqual(gaps.missingInEnv, ["C"]);
    assert.deepEqual(gaps.emptyInEnv, ["B"]);
    assert.deepEqual(gaps.undocumented, ["EXTRA"]);
    assert.deepEqual(gaps.missingInCi, ["B"]);
    assert.deepEqual(gaps.workflowUnset.map((r) => `${r.name}@${r.file}`), ["NPM_TOKEN@ci.yml"]);
    assert.deepEqual(findGaps({ env: {}, example: { LOCAL_PORT: "", A: "" }, ignore: ["LOCAL_*"] }).missingInEnv, ["A"]);
  });

  it("finds secrets and vars in workflow expressions only", () => {
    const yaml = [
      "env:",
      "  TOKEN: ${{ secrets.NPM_TOKEN }}",
      "  URL: ${{ vars.API_URL }}",
      "  KEY: ${{ secrets['STRIPE_KEY'] }}",
      "# ${{ secrets.COMMENTED }}",
      "  plain: secrets.NOT_AN_EXPRESSION",
      "    if: ${{ secrets.DEPLOY_KEY != '' }}",
      "  inline: echo ok # ${{ secrets.INLINE_COMMENTED }}",
      '  quoted: echo "#1" ${{ secrets.AFTER_HASH }}',
      "  nested: ${{ steps.a.outputs.secrets.NOT_A_SECRET }} ${{ obj.vars.NOT_A_VAR }}",
    ].join("\n");
    assert.deepEqual(
      workflowRefs(yaml, "ci.yml").map((r) => `${r.kind}:${r.name}:${r.line}`),
      ["secret:NPM_TOKEN:2", "variable:API_URL:3", "secret:STRIPE_KEY:4", "secret:DEPLOY_KEY:7", "secret:AFTER_HASH:9"],
    );
  });

  it("treats GITHUB_TOKEN as built-in only for secrets, not variables", () => {
    const gaps = findGaps({
      example: {},
      ci: [],
      workflowRefs: [
        { name: "GITHUB_TOKEN", kind: "secret", file: "ci.yml", line: 1 },
        { name: "GITHUB_TOKEN", kind: "variable", file: "ci.yml", line: 2 },
      ],
    });
    assert.deepEqual(gaps.workflowUnset.map((r) => `${r.kind}:${r.name}`), ["variable:GITHUB_TOKEN"]);
  });

  it("parses inline comments on empty values, hashes in values, and multiline trailing spaces", () => {
    const parsed = parseEnvDetailed([
      "EMPTY_COMMENT= # fill me in",
      "HEX=#ff0000",
      'MULTI="line1   ',
      'line2"',
      "ESCAPED=\"a\\rb\\nc\"",
    ].join("\n"));
    assert.deepEqual(parsed.issues, []);
    assert.deepEqual({ ...parsed.values }, {
      EMPTY_COMMENT: "",
      HEX: "#ff0000",
      MULTI: "line1   \nline2",
      ESCAPED: "a\rb\nc",
    });
  });

  it("parseNameList and planSync", () => {
    assert.deepEqual(parseNameList("A\nB=1, C # note\n# D\nexport E=2"), ["A", "B", "C", "E"]);
    const plan = planSync({ A: "1", B: "two words" }, { A: "" }, ".env", true);
    assert.deepEqual(plan.lines, ['B="two words"']);
    assert.deepEqual(planSync({ SECRET: "real" }, {}, ".env.example", false).lines, ["SECRET="], "never copies values into the example");
  });
});

describe("cli check", () => {
  it("reports gaps and exits 1", () => {
    const dir = project({ ".env.example": "API_URL=\nSTRIPE_KEY=\nDEBUG=\n", ".env": "API_URL=https://x\nDEBUG=\nLOCAL_ONLY=1\n" });
    const r = cli([], dir);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /\.env is missing 1 variable from \.env\.example:\n {2}STRIPE_KEY\n/);
    assert.match(r.stdout, /\.env leaves 1 variable empty:\n {2}DEBUG/);
    assert.match(r.stdout, /\.env\.example doesn't list 1 variable from \.env:\n {2}LOCAL_ONLY {2}add with: envgap sync/);
    assert.match(r.stdout, /1 problem\./);
  });

  it("exits 0 when the files line up, and --strict counts warnings", () => {
    const dir = project({ ".env.example": "A=\n", ".env": "A=1\nB=2\n" });
    assert.equal(cli([], dir).status, 0);
    assert.equal(cli(["--strict"], dir).status, 1);
    const ok = cli(["-i", "B", "--strict"], dir);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /✓ \.env, \.env\.example line up\./);
  });

  it("compares with GitHub secrets, variables and workflows", () => {
    const dir = project({
      ".env.example": "API_URL=\nSTRIPE_KEY=\nSENTRY_DSN=\n",
      ".env": "API_URL=1\nSTRIPE_KEY=2\nSENTRY_DSN=3\n",
      ".github/workflows/release.yml": "jobs:\n  r:\n    env:\n      NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n      GH: ${{ secrets.GITHUB_TOKEN }}\n",
      "fake-gh.mjs": FAKE_GH,
    });
    const env = { ENVGAP_GH: join(dir, "fake-gh.mjs"), FAKE_GH_SECRETS: "STRIPE_KEY", FAKE_GH_VARS: "API_URL", FAKE_GH_ENV_SECRETS: "SENTRY_DSN" };
    const r = cli(["--github"], dir, env);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /GitHub \(me\/app\) has no secret or variable for 1 name in \.env\.example:\n {2}SENTRY_DSN {2}gh secret set SENTRY_DSN/);
    assert.match(r.stdout, /Workflows use 1 name that GitHub \(me\/app\) doesn't have:\n {2}NPM_TOKEN {2}secret in \.github\/workflows\/release\.yml:4/);
    const withEnv = cli(["--github", "--gh-env", "production", "--json"], dir, env);
    const json = JSON.parse(withEnv.stdout);
    assert.deepEqual(json.missingInCi, []);
    assert.deepEqual(json.workflowUnset.map((r: { name: string }) => r.name), ["NPM_TOKEN"]);
  });

  it("takes CI names from a file for other providers", () => {
    const dir = project({ ".env.example": "A=\nB=\n", ".env": "A=1\nB=2\n", "names.txt": "A=xxx\n" });
    const r = cli(["--secrets-file", "names.txt"], dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /CI has no secret or variable for 1 name in \.env\.example:\n {2}B\n/);
    assert.equal(cli(["--secrets", "A,B"], dir).status, 0);
  });

  it("handles missing .env accurately and lists same-name unset secret and variable", () => {
    const dir = project({
      ".env.example": "A=\n",
      ".github/workflows/ci.yml": "env:\n  X: ${{ secrets.SHARED }}\n  Y: ${{ vars.SHARED }}\n",
      "fake-gh.mjs": FAKE_GH,
    });
    const noEnv = cli([], dir);
    assert.equal(noEnv.status, 0);
    assert.match(noEnv.stdout, /\.env doesn't exist yet\./);
    assert.doesNotMatch(noEnv.stdout, /line up\./);

    const env = { ENVGAP_GH: join(dir, "fake-gh.mjs"), FAKE_GH_SECRETS: "A" };
    const both = cli(["--github"], dir, env);
    assert.equal(both.status, 1);
    assert.match(both.stdout, /Workflows use 2 names that GitHub \(me\/app\) doesn't have:/);
    assert.match(both.stdout, /secret in \.github\/workflows\/ci\.yml:2/);
    assert.match(both.stdout, /variable in \.github\/workflows\/ci\.yml:3/);
    assert.match(both.stdout, /2 problems\./);

    const clean = project({ ".env.example": "A=\n", "fake-gh.mjs": FAKE_GH });
    const ciOnly = cli(["--github"], clean, { ENVGAP_GH: join(clean, "fake-gh.mjs"), FAKE_GH_SECRETS: "A" });
    assert.equal(ciOnly.status, 0);
    assert.match(ciOnly.stdout, /✓ \.env\.example, GitHub \(me\/app\) line up\./);
  });

  it("explains a missing example and bad usage with exit code 2", () => {
    const dir = project({ ".env": "A=1\n" });
    const r = cli([], dir);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /can't find an example file .*Create one with "envgap sync"/);
    assert.equal(cli(["frobnicate"], dir).status, 2);
    assert.equal(cli(["--gh-env", "production"], project({ ".env.example": "A=\n" })).status, 2);
    assert.equal(cli(["--repo", "me/app"], project({ ".env.example": "A=\n" })).status, 2);
    const gh = cli(["--github"], project({ ".env.example": "A=\n" }), { ENVGAP_GH: join(dir, "no-such-gh") });
    assert.equal(gh.status, 2);
    assert.match(gh.stderr, /GitHub CLI \(gh\) isn't installed/);
  });
});

describe("cli sync", () => {
  it("adds new names to the example without their values", () => {
    const dir = project({ ".env.example": "# App\nA=\n", ".env": "A=1\nNEW_SECRET=s3cr3t\n" });
    const dry = cli(["sync", "--dry-run"], dir);
    assert.match(dry.stdout, /Would add 1 variable to \.env\.example:\n {2}NEW_SECRET=\n/);
    assert.equal(readFileSync(join(dir, ".env.example"), "utf8"), "# App\nA=\n");
    assert.equal(cli(["sync"], dir).status, 0);
    const text = readFileSync(join(dir, ".env.example"), "utf8");
    assert.match(text, /^# App\nA=\n\n# Added by envgap on \d{4}-\d\d-\d\d\nNEW_SECRET=\n$/);
    assert.doesNotMatch(text, /s3cr3t/);
    assert.match(cli(["sync"], dir).stdout, /already has every name/);
  });

  it("creates .env from the example with its values", () => {
    const dir = project({ ".env.example": "PORT=3000\nAPI_URL=\n" });
    assert.equal(cli(["sync", "--to", "env"], dir).status, 0);
    assert.match(readFileSync(join(dir, ".env"), "utf8"), /^# Added by envgap on .*\nPORT=3000\nAPI_URL=\n$/);
    assert.equal(cli([], dir).status, 0);
  });

  it("creates the example from .env", () => {
    const dir = project({ ".env": "A=1\nB=2\n" });
    const r = cli(["sync"], dir);
    assert.match(r.stdout, /Added 2 variables to \.env\.example \(new file\)/);
    assert.match(readFileSync(join(dir, ".env.example"), "utf8"), /A=\nB=\n$/);
  });

  it("round-trips carriage returns and preserves UTF-16LE targets on sync", () => {
    const dir = project({});
    const target = join(dir, ".env");
    writeFileSync(target, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("A=1\r\n", "utf16le")]));
    const plan = planSync({ A: "1", B: "x\ry\nz" }, readEnvFile(target)?.values, target, true);
    applySync(plan, new Date("2026-10-26T00:00:00Z"));
    const bytes = readFileSync(target);
    assert.equal(bytes[0], 0xff);
    assert.equal(bytes[1], 0xfe);
    assert.deepEqual({ ...readEnvFile(target)?.values }, { A: "1", B: "x\ry\nz" });
  });
});
