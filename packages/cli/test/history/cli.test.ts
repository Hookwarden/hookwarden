// `hookwarden scan --history` through the real bin (bin/cli.cjs), the way users run it.
// The older history tests call runScanCommand() directly, which skips the argument parser —
// that is how --history shipped as "unknown flag" from 0.10.0 to 0.13.0.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../bin/cli.cjs");
const LEAK_RULE = "stripe/hardcoded-secret-prefix";

const root = mkdtempSync(path.join(tmpdir(), "hookwarden-history-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, args: string[], opts: { date?: string; input?: string } = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    env: {
      ...process.env,
      ...(opts.date ? { GIT_AUTHOR_DATE: opts.date, GIT_COMMITTER_DATE: opts.date } : {}),
    },
  }).trim();
}

function initRepo(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

function commit(dir: string, message: string, date: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", message, "--allow-empty"], { date });
}

function scan(
  dir: string,
  ...args: string[]
): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync("node", [CLI_BIN, "scan", dir, ...args], {
    encoding: "utf8",
    cwd: root,
    env: { ...process.env, NO_COLOR: "1", CI: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

interface JsonFinding {
  rule_id: string;
  file_path: string;
  message: string;
}
// JSON output carries provenance in the message; expand the short SHA so it can be compared.
function commitIn(f: JsonFinding | undefined, dir = repo): string {
  const short = /In git history — commit ([0-9a-f]+), path/.exec(f?.message ?? "")?.[1] ?? "none";
  return git(dir, ["rev-parse", short]);
}
function leaks(stdout: string): JsonFinding[] {
  return (JSON.parse(stdout).scan.findings as JsonFinding[]).filter((f) => f.rule_id === LEAK_RULE);
}

const handler = (secretExpr: string): string =>
  [
    "import express from 'express';",
    "import Stripe from 'stripe';",
    "const app = express();",
    "app.post('/webhooks/stripe', (req, res) => {",
    `  const secret = ${secretExpr};`,
    "  res.send('ok');",
    "});",
    "",
  ].join("\n");
const LEAK = handler("'whsec_FAKE'");

let repo: string;
let leakCommit: string;

// 2026-01-05 clean (tag v1) → 2026-01-10 leak added → 2026-01-20 leak deleted (tag v2) → 2026-02-01
beforeAll(() => {
  repo = initRepo("deleted-leak");
  writeFileSync(path.join(repo, "util.ts"), "export const n = 1;\n");
  commit(repo, "base", "2026-01-05T12:00:00");
  git(repo, ["tag", "v1"]);
  writeFileSync(path.join(repo, "webhook.ts"), LEAK);
  commit(repo, "add handler", "2026-01-10T00:30:00");
  leakCommit = git(repo, ["rev-parse", "HEAD"]);
  rmSync(path.join(repo, "webhook.ts"));
  commit(repo, "remove handler", "2026-01-20T12:00:00");
  git(repo, ["tag", "v2"]);
  writeFileSync(path.join(repo, "util.ts"), "export const n = 2;\n");
  commit(repo, "later", "2026-02-01T12:00:00");
});

describe("scan --history (real CLI)", () => {
  it("finds a secret that was committed and later deleted; a plain scan does not", () => {
    const plain = scan(repo, "--format", "json");
    expect(plain.code).toBe(0);
    expect(leaks(plain.stdout)).toHaveLength(0);

    const r = scan(repo, "--history", "--format", "json");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(1);
    expect(leaks(r.stdout)).toHaveLength(1);
    expect(leaks(r.stdout)[0]?.file_path).toBe("webhook.ts");
    expect(commitIn(leaks(r.stdout)[0])).toBe(leakCommit);
  });

  it("finds every secret that was edited out of a file, once each, with the commit that added it", () => {
    const dir = initRepo("edited-leak");
    const file = path.join(dir, "webhook.ts");
    const shas: string[] = [];
    // A, A again with an unrelated edit, B on the same line, then fixed.
    for (const [i, text] of [
      LEAK,
      `${LEAK}// note\n`,
      handler("'whsec_FAKE2'"),
      handler("process.env.STRIPE_SECRET"),
    ].entries()) {
      writeFileSync(file, text);
      commit(dir, `c${i}`, `2026-01-1${i}T12:00:00`);
      shas.push(git(dir, ["rev-parse", "HEAD"]));
    }
    const found = leaks(scan(dir, "--history", "--format", "json").stdout);
    expect(found).toHaveLength(2);
    expect(found.map((f) => commitIn(f, dir)).sort()).toEqual([shas[0], shas[2]].sort());
  });

  it("reports a secret that is still in the working tree once, as a normal finding", () => {
    const dir = initRepo("live-leak");
    writeFileSync(path.join(dir, "webhook.ts"), LEAK);
    commit(dir, "leak", "2026-01-10T12:00:00");
    const found = leaks(scan(dir, "--history", "--format", "json").stdout);
    expect(found).toHaveLength(1);
    expect(found[0]?.message).not.toContain("In git history");
  });

  it("does not report a verification bug that has been fixed since", () => {
    const dir = initRepo("fixed-handler");
    writeFileSync(path.join(dir, "webhook.ts"), handler("process.env.STRIPE_SECRET"));
    commit(dir, "unverified handler", "2026-01-10T12:00:00");
    expect(scan(dir, "--history").code).toBe(1); // still there: reported by the normal scan
    rmSync(path.join(dir, "webhook.ts"));
    commit(dir, "gone", "2026-01-11T12:00:00");
    expect(scan(dir, "--history").code).toBe(0);
  });

  it("stays inside the folder it was given", () => {
    const dir = initRepo("monorepo");
    mkdirSync(path.join(dir, "api"));
    mkdirSync(path.join(dir, "web"));
    writeFileSync(path.join(dir, "api", "webhook.ts"), LEAK);
    writeFileSync(path.join(dir, "web", "page.ts"), "export {};\n");
    commit(dir, "leak", "2026-01-10T12:00:00");
    rmSync(path.join(dir, "api", "webhook.ts"));
    writeFileSync(path.join(dir, "api", "ok.ts"), "export {};\n");
    commit(dir, "gone", "2026-01-11T12:00:00");
    expect(scan(path.join(dir, "web"), "--history").code).toBe(0);
    const api = scan(path.join(dir, "api"), "--history", "--format", "json");
    expect(leaks(api.stdout).map((f) => f.file_path)).toEqual(["webhook.ts"]);
  });
});

describe("scan --history --since (real CLI)", () => {
  it.each([
    ["ref before the leak", "v1", 1],
    ["ref after the leak", "v2", 0],
    ["date of the leak (the whole day counts)", "2026-01-10", 1],
    ["date and time before the leak", "2026-01-09T10:00:00", 1],
    ["date after the leak", "2026-01-25", 0],
  ])("%s", (_name, since, expected) => {
    for (const form of [["--since", since], [`--since=${since}`]]) {
      const r = scan(repo, "--history", ...form, "--format", "json");
      expect(r.stderr).toBe("");
      expect(leaks(r.stdout)).toHaveLength(expected);
      expect(r.code).toBe(expected);
    }
  });

  it("a range with no code in it adds nothing to the normal scan", () => {
    const r = scan(repo, "--history", "--since", "HEAD", "--format", "json");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  });

  it.each([
    "v9.9.9", // a typo'd tag: git would read it as a date and scan the wrong range
    "nonsense",
    "2026-13-45",
    "2026-02-30",
    "2099-01-01",
    "",
    "--all",
    "--branches=x",
    "--output=pwned",
    "^HEAD",
    "HEAD; touch pwned",
    "$(touch pwned)",
  ])("rejects --since=%s with exit 3 and no output", (since) => {
    const r = scan(repo, "--history", `--since=${since}`);
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/^error: .*--since/);
    expect(r.stdout).toBe("");
    expect(existsSync(path.join(root, "pwned")) || existsSync(path.join(repo, "pwned"))).toBe(
      false,
    );
  });

  it("requires --history and a value", () => {
    const alone = scan(repo, "--since", "v1");
    expect(alone.code).toBe(3);
    expect(alone.stderr).toContain("--since requires --history");
    const noValue = scan(repo, "--history", "--since");
    expect(noValue.code).toBe(3);
    expect(noValue.stderr).toContain("--since requires a value");
  });
});

describe("scan --history repository shapes (real CLI)", () => {
  it("exits 3 outside a git repository", () => {
    const dir = path.join(root, "plain");
    mkdirSync(dir);
    const r = scan(dir, "--history");
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("--history requires a git working tree");
  });

  it("warns that a shallow clone is incomplete, and still scans what is there", () => {
    const shallow = path.join(root, "shallow");
    git(root, ["clone", "-q", "--depth", "1", `file://${repo}`, shallow]);
    const r = scan(shallow, "--history", "--format", "json");
    expect(r.code).toBe(0);
    expect(leaks(r.stdout)).toEqual([]);
    expect(r.stderr).toMatch(/warning: .*shallow clone/);
  });

  it("walks 1000 commits when most of them came in through a merge", () => {
    const dir = initRepo("merge-heavy");
    const lines: string[] = [];
    const add = (branch: string, mark: number, extra: string[]): void => {
      lines.push(`commit refs/heads/${branch}`, `mark :${mark}`);
      lines.push(`committer T <t@example.com> ${1767600000 + mark} +0000`, "data 1", "x", ...extra);
    };
    add("main", 1, ["M 100644 inline a.ts", "data 2", "1;", ""]);
    for (let i = 2; i <= 1100; i++) add("side", i, i === 2 ? ["from :1", ""] : [""]);
    lines.push("commit refs/heads/side", "mark :1101");
    lines.push("committer T <t@example.com> 1767601101 +0000", "data 1", "x");
    lines.push("M 100644 inline webhook.ts", `data ${Buffer.byteLength(LEAK)}`, LEAK);
    add("side", 1102, ["D webhook.ts", ""]);
    add("main", 1103, ["from :1", "merge :1102", ""]);
    git(dir, ["fast-import", "--quiet"], { input: `${lines.join("\n")}\n` });

    const r = scan(dir, "--history", "--format", "json");
    expect(r.stderr).toBe("");
    expect(leaks(r.stdout)).toHaveLength(1);
  });

  it("handles a repository whose object list is larger than 1 MB", () => {
    const dir = initRepo("many-files");
    const lines = ["commit refs/heads/main", "committer T <t@example.com> 1767600000 +0000"];
    lines.push("data 1", "x");
    for (let i = 0; i < 5000; i++) {
      const body = String(i);
      lines.push(`M 100644 inline ${"d".repeat(200)}/f${i}.txt`, `data ${body.length}`, body);
    }
    lines.push(`M 100644 inline webhook.ts`, `data ${Buffer.byteLength(LEAK)}`, LEAK);
    git(dir, ["fast-import", "--quiet"], { input: `${lines.join("\n")}\n` });

    const r = scan(dir, "--history", "--format", "json");
    expect(r.stderr).toBe("");
    expect(leaks(r.stdout)).toHaveLength(1);
  });
});

describe("scan --history with formats, thresholds and baseline (real CLI)", () => {
  it("text, sarif and html all carry the finding and exit 1", () => {
    const text = scan(repo, "--history");
    expect(text.code).toBe(1);
    expect(text.stdout).toContain(LEAK_RULE);
    expect(text.stdout).toContain("In git history");

    const sarif = scan(repo, "--history", "--format", "sarif");
    expect(sarif.code).toBe(1);
    const results = JSON.parse(sarif.stdout).runs[0].results as Array<{ ruleId: string }>;
    expect(results.some((x) => x.ruleId === LEAK_RULE)).toBe(true);

    const html = scan(repo, "--history", "--format", "html");
    expect(html.code).toBe(1);
    expect(html.stdout).toContain(LEAK_RULE);
  });

  it("--provider narrows it; a bad --fail-on still exits 3", () => {
    expect(scan(repo, "--history", "--provider", "github").code).toBe(0);
    expect(scan(repo, "--history", "--fail-on", "nope").code).toBe(3);
  });

  it("--include and --exclude apply to historical paths", () => {
    expect(scan(repo, "--history", "--exclude", "webhook.ts").code).toBe(0);
    expect(scan(repo, "--history", "--include", "other/**").code).toBe(0);
    expect(scan(repo, "--history", "--include", "webhook.ts").code).toBe(1);
  });

  it("--baseline write accepts what is in the history, --no-baseline shows it again", () => {
    const dir = path.join(root, "baseline");
    git(root, ["clone", "-q", repo, dir]);
    expect(scan(dir, "--history", "--baseline", "write").code).toBe(1);
    expect(readdirSync(dir)).toContain(".hookwarden.baseline.json");
    expect(scan(dir, "--history").code).toBe(0);
    expect(scan(dir, "--history", "--no-baseline").code).toBe(1);
  });
});
