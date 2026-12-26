// A rewrite that parses and scans clean can still be broken, so these tests RUN the rewritten file.
// Throwaway files in a temp folder, with a stand-in for express.

import { execFileSync, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planFixes, runFixCommand, writeFixes } from "../../src/commands/fix.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const EXPRESS = `module.exports = () => ({ post(_path, ...handlers) { globalThis.handler = handlers.at(-1); } });
module.exports.raw = () => null;
`;

// Sends four requests to the handler the file registered; "threw" stands for a crashed request.
const DRIVER = `import { createHmac } from "node:crypto";
process.env.GITHUB_WEBHOOK_SECRET = "test";
await import(process.argv[2]);
const body = Buffer.from('{"id":1}');
const good = "sha256=" + createHmac("sha256", "test").update(body).digest("hex");
const send = async (signature) => {
  let status = 200;
  const res = { status(s) { status = s; return this; }, json() { return this; }, end() { return this; } };
  try {
    await globalThis.handler({ body, headers: { "x-hub-signature-256": signature } }, res);
  } catch (e) {
    return "threw " + e.message;
  }
  return status;
};
console.log(JSON.stringify([
  await send(good),
  await send(good.slice(0, -4) + "zzzz"),
  await send("sha256=short"),
  await send(good.slice(0, -1) + "\\u00e9"), // same number of characters, one more byte
  await send(undefined),
]));
`;

const handler = (hmac: string, before = ""): string => `const app = express();
app.post("/webhooks/github", express.raw({ type: "application/json" }), (req, res) => {
  ${before}const signature = req.headers["x-hub-signature-256"];
  const digest = ${hmac}("sha256", process.env.GITHUB_WEBHOOK_SECRET).update(req.body);
  if (signature === "sha256=" + digest.digest("hex")) return res.json({ ok: true });
  res.status(401).end();
});
`;
const cjs = (line: string, hmac: string, before?: string): string =>
  `const express = require("express");\n${line}\n${handler(hmac, before)}`;
const esm = (line: string, hmac: string): string =>
  `import express from "express";\n${line}\n${handler(hmac)}`;

function project(file: string, source: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hookwarden-fix-runs-"));
  dirs.push(dir);
  mkdirSync(path.join(dir, "node_modules/express"), { recursive: true });
  writeFileSync(path.join(dir, "node_modules/express/index.js"), EXPRESS);
  writeFileSync(path.join(dir, file), source);
  return dir;
}

async function fix(file: string, source: string): Promise<{ dir: string; text: string }> {
  const dir = project(file, source);
  const plan = await planFixes({
    path: dir,
    options: { mode: "safe", write: true, only: ["github/timing-unsafe-comparison"] },
  });
  if ("error" in plan) throw new Error(plan.error);
  expect((await writeFixes(plan, plan.result.fixes)).refused).toEqual([]);
  return { dir, text: readFileSync(path.join(dir, file), "utf8") };
}

function run(dir: string, file: string): unknown {
  const driver = path.join(dir, "driver.mjs");
  writeFileSync(driver, DRIVER);
  return JSON.parse(
    execFileSync(process.execPath, [driver, path.join(dir, file)], { encoding: "utf8" }),
  );
}

describe("a rewritten JS/TS handler still answers webhooks", () => {
  it.each([
    ["require, whole", "app.js", cjs('const crypto = require("crypto");', "crypto.createHmac")],
    ["require, renamed", "app.js", cjs('const c = require("node:crypto");', "c.createHmac")],
    [
      "require, destructured",
      "app.js",
      cjs('const { createHmac } = require("crypto");', "createHmac"),
    ],
    [
      "require, destructured and renamed",
      "app.js",
      cjs('const { createHmac: h, timingSafeEqual: same } = require("node:crypto");', "h"),
    ],
    [
      "require, member",
      "app.js",
      cjs('const createHmac = require("crypto").createHmac;', "createHmac"),
    ],
    ["no import at all", "app.js", cjs("", 'require("crypto").createHmac')],
    [
      "required inside another function",
      "app.js",
      cjs(
        'function other() { const crypto = require("crypto"); return crypto; }',
        "other().createHmac",
      ),
    ],
    [
      "a local variable called crypto",
      "app.js",
      cjs(
        'const crypto = require("crypto");',
        'require("crypto").createHmac',
        "const crypto = null;\n  ",
      ),
    ],
    [
      "strict mode and a shebang",
      "app.cjs",
      `#!/usr/bin/env node\n"use strict";\n${cjs('const { createHmac } = require("crypto");', "createHmac")}`,
    ],
    ["import, default", "app.mjs", esm('import crypto from "crypto";', "crypto.createHmac")],
    ["import, default renamed", "app.mjs", esm('import c from "node:crypto";', "c.createHmac")],
    ["import, namespace", "app.mjs", esm('import * as nc from "node:crypto";', "nc.createHmac")],
    ["import, named", "app.mjs", esm('import { createHmac } from "node:crypto";', "createHmac")],
    [
      "import, named and renamed",
      "app.mjs",
      esm('import { createHmac as h, timingSafeEqual as same } from "crypto";', "h"),
    ],
    [
      "import, and the web crypto in use",
      "app.mjs",
      esm('import { createHmac } from "crypto";\ncrypto.randomUUID();', "createHmac"),
    ],
  ])("%s", async (_name, file, source) => {
    const { dir, text } = await fix(file, source);
    expect(text).toContain("imingSafeEqual");
    if (!file.endsWith(".mjs")) expect(text).not.toMatch(/^import /m);
    expect(run(dir, file)).toEqual([200, 401, 401, 401, 401]);
  });

  it("says so when it leaves a finding alone", async () => {
    const source = cjs("const crypto = 1, nodeCrypto = 2;", 'require("crypto").createHmac');
    const dir = project("app.js", source);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    expect(
      await runFixCommand({ path: dir, write: true, only: "github/timing-unsafe-comparison" }),
    ).toBe(0);
    expect(readFileSync(path.join(dir, "app.js"), "utf8")).toBe(source);
    expect(out.mock.calls.join("")).toMatch(
      /not rewritten.*app\.js:\d+.*timing-unsafe-comparison/s,
    );
  });
});

// The same promise for PHP: a missing header stays a refusal, not an exception. That routine only
// looks at the finding's own line, so the handler is a one-liner. Python's is run in
// packages/rules/test/fix/python-replace-binary-equality.test.ts.
const good = createHmac("sha256", "k").update("body").digest("hex");
const SIGNATURES = [good, `${good.slice(0, -2)}zz`, "short", "\u00e9", null];

describe("a rewritten PHP handler still answers webhooks", () => {
  it.skipIf(spawnSync("php", ["--version"]).status !== 0)("PHP", async () => {
    const { dir, text } = await fix(
      "routes.php",
      `<?php
use Illuminate\\Support\\Facades\\Route;
Route::post('/webhooks/github', function ($request) { return $request->header('X-Hub-Signature-256') === hash_hmac('sha256', $request->getContent(), getenv('GITHUB_WEBHOOK_SECRET')) ? 200 : 401; });
`,
    );
    expect(text).toContain("hash_equals(");
    writeFileSync(
      path.join(dir, "run.php"),
      `<?php
namespace Illuminate\\Support\\Facades { class Route { static $h; static function post($p, $h) { self::$h = $h; } } }
namespace {
class Request { public $s; function header($n) { return $this->s; } function getContent() { return 'body'; } }
require __DIR__ . '/routes.php';
$out = [];
foreach (json_decode($argv[1]) as $s) { $r = new Request; $r->s = $s; $out[] = (Illuminate\\Support\\Facades\\Route::$h)($r); }
echo json_encode($out);
}
`,
    );
    const out = execFileSync("php", [path.join(dir, "run.php"), JSON.stringify(SIGNATURES)], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_WEBHOOK_SECRET: "k" },
    });
    expect(JSON.parse(out)).toEqual([200, 401, 401, 401, 401]);
  });
});
