// `fix --write` re-scans the staged copy before it replaces the original. Runs only on throwaway
// files in a temp folder.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { FixEdit } from "@hookwarden/fix";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planFixes, runFixCommand, writeFixes } from "../../src/commands/fix.js";
import { buildHandlers } from "../../src/commands/ui.js";
import { CONFIG_DEFAULTS } from "../../src/config/precedence.js";
import { runScan } from "../../src/pipeline.js";

const RULE = "stripe/timing-unsafe-comparison";
const handler = (compare: string): string => `import crypto from "node:crypto";
import express from "express";
const app = express();
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), (req, res) => {
  const sig = req.headers["stripe-signature"];
  const expected = crypto.createHmac("sha256", process.env.STRIPE_SECRET).update(req.body).digest("hex");
  if (${compare}) return res.json({ ok: true });
  res.status(400).end();
});
`;
const UNSAFE = handler("expected === sig");

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hookwarden-fix-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}

const read = (dir: string, file: string): string => readFileSync(path.join(dir, file), "utf8");

async function plan(dir: string) {
  const p = await planFixes({ path: dir, options: { mode: "safe", write: true, only: [RULE] } });
  if ("error" in p) throw new Error(p.error);
  expect(p.result.fixes.length).toBeGreaterThan(0);
  return p;
}

// What a broken rewrite routine would have produced for app.js.
const broken = (fixes: ReadonlyArray<FixEdit>, after: string): FixEdit[] =>
  fixes.map((f) => (f.filePath === "app.js" ? { ...f, after } : f));

describe("writeFixes", () => {
  it("writes a good fix and cleans up", async () => {
    const dir = project({ "app.js": UNSAFE });
    const p = await plan(dir);
    expect((await writeFixes(p, p.result.fixes)).refused).toEqual([]);
    expect(read(dir, "app.js")).toContain("crypto.timingSafeEqual(");
    expect(existsSync(path.join(dir, ".hookwarden-fix-staging"))).toBe(true);
  });

  it.each([
    ["the finding is still there", "sig === expected", /still there/],
    ["it no longer parses", "crypto.timingSafeEqual(expected, ", /no longer parses/],
    [
      "a new finding appears",
      "(console.log(STRIPE_WEBHOOK_SECRET), crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig)))",
      /new finding: stripe\/secret-in-log-or-error/,
    ],
  ])("leaves the original alone when %s", async (_n, after, reason) => {
    const dir = project({ "app.js": UNSAFE, "good.js": UNSAFE });
    const p = await plan(dir);
    const out = await writeFixes(p, broken(p.result.fixes, after));
    expect(read(dir, "app.js")).toBe(UNSAFE);
    expect(out.refused).toHaveLength(1);
    expect(out.refused[0]?.filePath).toBe("app.js");
    expect(out.refused[0]?.reason).toMatch(reason);
    // The other file was fine and is fixed; the refused copy stays for inspection.
    expect(read(dir, "good.js")).toContain("crypto.timingSafeEqual(");
    expect(readFileSync(path.join(out.stagingDir ?? "", "app.js"), "utf8")).toContain(after);
    const again = await runScan({
      rootPath: dir,
      resolvedConfig: CONFIG_DEFAULTS,
      diffOnly: false,
      diffBase: null,
      baselineWrite: false,
      verbose: false,
    });
    expect(new Set(again.result.findings.map((f) => f.file_path))).not.toContain("staging");
    expect(again.walkResult.files.some((f) => f.includes("hookwarden-fix-staging"))).toBe(false);
  });
});

describe("the command and the local page say so", () => {
  // A comparison the rewrite cannot repair: the handler never checks anything after the edit.
  async function withBrokenRoutine<T>(run: () => Promise<T>): Promise<T> {
    const rules = await import("@hookwarden/rules");
    const id = "dispatch-timing-unsafe-comparison";
    const registry = rules.ALL_CODEGEN_ROUTINES as Record<
      string,
      (typeof rules.ALL_CODEGEN_ROUTINES)[string]
    >;
    const real = registry[id];
    if (real === undefined) throw new Error("routine renamed");
    registry[id] = (file, finding) => {
      const edit = real(file, finding);
      return edit && { ...edit, after: "sig === expected" };
    };
    try {
      return await run();
    } finally {
      registry[id] = real;
    }
  }

  it("hookwarden fix --write exits 1 and names the file", async () => {
    const dir = project({ "app.js": UNSAFE });
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((s) => out.push(String(s)) > 0);
    vi.spyOn(process.stderr, "write").mockImplementation((s) => out.push(String(s)) > 0);
    const code = await withBrokenRoutine(() => runFixCommand({ path: dir, write: true }));
    expect(code).toBe(1);
    expect(out.join("")).toMatch(/app\.js.*still there.*not changed/s);
    expect(read(dir, "app.js")).toBe(UNSAFE);
  });

  it("hookwarden ui reports the refusal instead of 'applied'", async () => {
    const dir = project({ "app.js": UNSAFE });
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const ui = buildHandlers(dir, undefined);
    await expect(
      withBrokenRoutine(() => ui.applyFix({ ruleId: RULE, file: "app.js" })),
    ).rejects.toThrow(/still there/);
    expect(read(dir, "app.js")).toBe(UNSAFE);
    expect((await ui.applyFix({ ruleId: RULE, file: "app.js" })).applied).toBeGreaterThan(0);
  });
});
