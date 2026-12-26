import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parseEnv as parseDotenv } from "node:util";
import { applySync, findGaps, parseEnvDetailed, parseNameList, planSync, readEnvFile, workflowRefs } from "../dist/index.js";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const utf16be = (text: string) => utf16le(text).swap16();

function project(files: Record<string, string | Buffer>): string {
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
    ].join("\n");
    assert.deepEqual(
      workflowRefs(yaml, "ci.yml").map((r) => `${r.kind}:${r.name}:${r.line}`),
      ["secret:NPM_TOKEN:2", "variable:API_URL:3", "secret:STRIPE_KEY:4", "secret:DEPLOY_KEY:7"],
    );
  });

  const refs = (...lines: string[]) => workflowRefs(lines.join("\n"), "ci.yml").map((r) => `${r.kind}:${r.name}:${r.line}`);

  it("finds conditions however the YAML is written", () => {
    assert.deepEqual(refs("steps:", "  - { if: 'vars.RUN', run: echo synthetic }"), ["variable:RUN:2"]);
    assert.deepEqual(refs("steps:", '  - { run: echo hi, "if": vars.RUN }'), ["variable:RUN:2"]);
    assert.deepEqual(refs("job:", "  'if': >-", "    vars.RUN &&", "    secrets.KEY != ''", "  name: x"), ["variable:RUN:3", "secret:KEY:4"]);
    assert.deepEqual(refs("- if: |", "    vars.RUN", "  run: echo vars.NOT_A_CONDITION"), ["variable:RUN:2"]);
    assert.deepEqual(refs("job:", "  if:", "    vars.RUN", "  name: vars.NOT_A_CONDITION"), ["variable:RUN:3"]);
    assert.deepEqual(refs("job:", "  if: # why", "", "    github.ref == 'x' &&", "    vars.RUN"), ["variable:RUN:5"]);
    assert.deepEqual(refs("job:", '  "if" : "vars.RUN"'), ["variable:RUN:2"]);
    assert.deepEqual(refs("job:\r", "  if:\r", "    vars.RUN\r"), ["variable:RUN:3"]);
  });

  it("finds expressions in quotes inside a condition, and in keys", () => {
    assert.deepEqual(refs("- if: github.ref == '${{ vars.BRANCH }}'"), ["variable:BRANCH:1"]);
    assert.deepEqual(refs("- if: >-", "    github.ref == 'refs/heads/${{ vars.B }}' &&", "    contains('${{ vars.C }}', 'vars.NOT_USED')"), ["variable:B:2", "variable:C:3"]);
    assert.deepEqual(refs("env:", "  ${{ vars.NAME }}: ${{ secrets.V }}", '  "${{ vars.Q }}": 1', "with: { '${{ vars.F }}': 1 }"), ["variable:NAME:2", "secret:V:2", "variable:Q:3", "variable:F:4"]);
    assert.deepEqual(refs("a: [" + "1,".repeat(200_000) + "'${{ vars.LAST }}']"), ["variable:LAST:1"]);
  });

  it("doesn't treat other text as a condition", () => {
    assert.deepEqual(refs("job:", "  if:", "  name: vars.A"), []);
    assert.deepEqual(refs("run: |", "  if: vars.A", "other: vars.B"), []);
    assert.deepEqual(refs("on: { push: { if-no-files: vars.A } }"), []);
    // An environment variable or input that happens to be called "if".
    assert.deepEqual(refs("env:", "  if: vars.A", "  'if': >-", "    vars.B"), []);
    assert.deepEqual(refs("jobs:", "  a:", "    steps:", "    - uses: x@v1", "      with: { if: vars.A }", "      env:", "        if:", "          vars.B", "      if: vars.C"), ["variable:C:9"]);
    assert.deepEqual(refs("jobs:", "  env:", "    if: vars.A", "  with: { if: vars.B, steps: [{ if: vars.C, env: { if: vars.D } }] }"), ["variable:A:3", "variable:B:4", "variable:C:4"]);
  });

  it("ignores string literals inside expressions", () => {
    assert.deepEqual(refs("env: { MESSAGE: '${{ ''secrets.NOT_USED'' }}' }"), []);
    assert.deepEqual(refs("env:", "  MESSAGE: >-", "    ${{ 'secrets.NOT_USED' }}"), []);
    assert.deepEqual(refs("env:", "  MESSAGE: '${{ ''secrets.NOT_USED'' }}'"), []);
    assert.deepEqual(refs("if: contains('it''s vars.NOT_USED', vars.USED)"), ["variable:USED:1"]);
    // An index is a name, not a literal, and `}}` in a literal doesn't end the expression.
    assert.deepEqual(refs("a: '${{ secrets[''KEY''] }}'", "b: ${{ format('}}', secrets.B) }}"), ["secret:KEY:1", "secret:B:2"]);
  });

  it("ignores properties of other contexts that are called secrets or vars", () => {
    assert.deepEqual(refs("a: ${{ steps.s.outputs.secrets.NO }}", "b: ${{ inputs.my-secrets.NO }}", "- if: matrix.vars.NO || needs.a['x'] .vars['NO']"), []);
    assert.deepEqual(refs("a: ${{ toJSON(secrets.A) }}${{!vars.B}}", "- if: matrix.x&&secrets.C"), ["secret:A:1", "variable:B:1", "secret:C:2"]);
  });

  it("still finds secrets next to apostrophes, in blocks and in several expressions", () => {
    assert.deepEqual(
      refs("steps:", "  - run: |", "      echo 'it' don't ${{ secrets.A }} isn't", "", "      curl ${{ vars.B }}/${{ secrets.C }}", '    env: { D: "${{ secrets.D }}", E: ${{ secrets.E }} }'),
      ["secret:A:3", "variable:B:5", "secret:C:5", "secret:D:6", "secret:E:6"],
    );
  });

  it("copes with broken YAML", () => {
    assert.deepEqual(refs("a: 'never closed ${{ secrets.A }}", "b: [1, { ${{ secrets.B }}", "c: ${{ secrets.C }}"), ["secret:A:1", "secret:B:2", "secret:C:3"]);
    for (const text of ["", "\n", "-", "- -", "{", "[", "'", '"\\', "|", "a: |", "a: >9", "? ", ": ", "--- ", "&a", "!", "${{", "if: ${{ secrets.", "[".repeat(50_000), "{a: ".repeat(50_000)]) assert.deepEqual(refs(text), []);
  });

  it("parseNameList and planSync", () => {
    assert.deepEqual(parseNameList("A\nB=1, C # note\n# D\nexport E=2"), ["A", "B", "C", "E"]);
    const plan = planSync({ A: "1", B: "two words" }, { A: "" }, ".env", true);
    assert.deepEqual(plan.lines, ['B="two words"']);
    assert.deepEqual(planSync({ SECRET: "real" }, {}, ".env.example", false).lines, ["SECRET="], "never copies values into the example");
  });
});

describe("parseEnvDetailed", () => {
  const parse = (text: string) => {
    const { values, issues } = parseEnvDetailed(text);
    return [{ ...values }, issues.map((i) => i.line)];
  };

  it("reads a comment after an empty value as a comment", () => {
    assert.deepEqual(parse("A= # fill me in\nB=1 # note\nC=a#b"), [{ A: "", B: "1", C: "a#b" }, []]);
  });

  it("doesn't take a trailing backslash for an escaped quote", () => {
    assert.deepEqual(parse('DIR="C:\\dir\\"\nB="x"'), [{ DIR: "C:\\dir\\", B: "x" }, []]);
    assert.deepEqual(parse('DIR="C:\\dir\\" # note\nB=1'), [{ DIR: "C:\\dir\\", B: "1" }, []]);
    assert.deepEqual(parse('A="say \\"hi\\"\nbye"\nB=1'), [{ A: 'say "hi"\nbye', B: "1" }, []]);
  });

  it("keeps the lines after an unclosed quote", () => {
    assert.deepEqual(parse('A="oops\nB="x"\nC=3'), [{ A: "oops", B: "x", C: "3" }, [1]]);
  });

  it("keeps unknown escapes and spaces at the end of a line in a multi-line value", () => {
    assert.deepEqual(parse('A="C:\\Users"\nB="one  \ntwo"'), [{ A: "C:\\Users", B: "one  \ntwo" }, []]);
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
    assert.match(r.stdout, /CI has no secret or variable for 1 name in \.env\.example:\n {2}B/);
    assert.equal(cli(["--secrets", "A,B"], dir).status, 0);
    const utf16 = project({ ".env.example": "A=\n", ".env": "A=1\n", "names.txt": utf16le("A\r\n") });
    assert.equal(cli(["--secrets-file", "names.txt"], utf16).status, 0, "PowerShell's > writes UTF-16");
  });

  it("doesn't say a missing .env lines up", () => {
    const dir = project({ ".env.example": "A=\n" });
    const alone = cli([], dir);
    assert.equal(alone.status, 0);
    assert.match(alone.stdout, /\.env doesn't exist yet\./);
    assert.doesNotMatch(alone.stdout, /line up/);
    assert.match(cli(["--secrets", "A"], dir).stdout, /✓ \.env\.example, CI line up\./);
  });

  it("lists a secret and a variable with the same name", () => {
    const dir = project({
      ".env.example": "A=\n",
      ".github/workflows/ci.yml": "env:\n  X: ${{ secrets.SHARED }}\n  Y: ${{ vars.SHARED }}\n",
      "fake-gh.mjs": FAKE_GH,
    });
    const r = cli(["--github"], dir, { ENVGAP_GH: join(dir, "fake-gh.mjs"), FAKE_GH_SECRETS: "A" });
    assert.match(r.stdout, /Workflows use 2 names .*:\n {2}SHARED {2}secret in \S+:2\n {2}SHARED {2}variable in \S+:3\n/);
    assert.match(r.stdout, /2 problems\./);
  });

  it("explains a missing example and bad usage with exit code 2", () => {
    const dir = project({ ".env": "A=1\n" });
    const r = cli([], dir);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /can't find an example file .*Create one with "envgap sync"/);
    assert.equal(cli(["frobnicate"], dir).status, 2);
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

  it("keeps the encoding and the content of the file it adds to", () => {
    for (const encode of [utf16le, utf16be, (text: string) => Buffer.from(`\uFEFF${text}`)]) {
      const dir = project({ ".env.example": encode("# Größe\r\nA=\r\n"), ".env": "A=1\nB=2\n" });
      assert.equal(cli(["sync"], dir).status, 0);
      const added = `# Added by envgap on ${new Date().toISOString().slice(0, 10)}`;
      assert.deepEqual(readFileSync(join(dir, ".env.example")), encode(`# Größe\r\nA=\r\n\r\n${added}\r\nB=\r\n`));
      assert.equal(cli([], dir).status, 0);
    }
  });

  it("copies values so that every loader reads them back", () => {
    const dir = project({});
    const target = join(dir, ".env");
    const source = { JSON: '{"a":1}', DIR: "C:\\new\\dir\\", MIX: `it's "x"`, LINES: "a b\nc", CR: "a\r\nb", HASH: "a #b", ALL: "'\"`" };
    applySync(planSync(source, undefined, target, true));
    assert.deepEqual({ ...readEnvFile(target)?.values }, source);
    const { ALL: _, ...common } = source;
    const { ALL: __, ...node } = parseDotenv(readFileSync(target, "utf8"));
    assert.deepEqual({ ...node, CR: "a\r\nb" }, common); // Node's parser leaves \r in quotes alone
  });

  it("creates the example from .env", () => {
    const dir = project({ ".env": "A=1\nB=2\n" });
    const r = cli(["sync"], dir);
    assert.match(r.stdout, /Added 2 variables to \.env\.example \(new file\)/);
    assert.match(readFileSync(join(dir, ".env.example"), "utf8"), /A=\nB=\n$/);
  });
});
