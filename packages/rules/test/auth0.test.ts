// Auth0 Log Streams are not signed: Auth0 sends a static token in the Authorization header.
// These run the real engine on source text, because hand-built handlers are how the previous
// (wrong) HMAC rules kept passing their tests.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const providers = {
  auth0: { env: "AUTH0_WEBHOOK_TOKEN", open: "auth0/missing-signature-verification" },
  postmark: { env: "POSTMARK_WEBHOOK_TOKEN", open: "postmark/missing-signature-verification" },
} as const;

const express = (route: string, args: string, body: string) =>
  `import crypto from "node:crypto";
import express from "express";
import { requireAuth, helper } from "./lib";
const app = express();
app.post("${route}", ${args}(req, res) => { ${body} res.status(204).end(); });
`;

describe.each(Object.entries(providers))("%s token authentication", (name, p) => {
  const route = `/webhooks/${name}`;
  const compare = (read: string) =>
    `if (!crypto.timingSafeEqual(Buffer.from(${read}), Buffer.from(process.env.${p.env}))) return res.status(401).end();`;
  const files: Record<string, string> = {
    "open.ts": express(route, "", "console.log(req.body.length);"),
    "property.ts": express(route, "", compare("req.headers.authorization")),
    "getter.ts": express(route, "", compare('req.get("Authorization")')),
    // None of these authenticate the caller, although each one mentions authorization.
    "bad-outgoing.ts": express(
      route,
      "",
      "fetch(process.env.URL, { headers: { Authorization: process.env.KEY } });",
    ),
    "bad-comment.ts": express(route, "", "/* authorization: see req.headers.authorization */"),
    "bad-log.ts": express(route, "", "console.log(req.headers.authorization, req.ip);"),
    "bad-names.ts": express(route, "", "saveAuthEvent(req.body); listAuthors(req.body.ip);"),
    "bad-outgoing.py": `import requests
from flask import Flask, request
app = Flask(__name__)
@app.route("${route}", methods=["POST"])
def hook():
    # authorization is not needed
    requests.post("https://x.test", headers={"Authorization": "k"}, json=request.json)
    return "", 204
`,
    "bad-outgoing.php": `<?php
use Illuminate\\Support\\Facades\\Route;
use Illuminate\\Http\\Request;
Route::post('${route}', function (Request $request) {
    Http::withHeaders(['Authorization' => 'Bearer x'])->post('https://x.test', $request->all());
    return response()->noContent();
});
`,
    "same-file-helper.ts": `${express(route, "", "if (!check(req)) return res.status(401).end();")}
function check(req) { return req.headers.authorization === process.env.${p.env}; }
`,
    "middleware.ts": express(route, "requireAuth, ", "helper(req.body);"),
    "token.py": `import hmac, os
from flask import Flask, request
app = Flask(__name__)
@app.route("${route}", methods=["POST"])
def hook():
    if not hmac.compare_digest(request.headers.get("Authorization", ""), os.environ["${p.env}"]):
        return "", 401
    return "", 204
`,
    "token.php": `<?php
use Illuminate\\Support\\Facades\\Route;
use Illuminate\\Http\\Request;
Route::post('${route}', function (Request $request) {
    if (!hash_equals(env('${p.env}'), $request->header('Authorization', ''))) { abort(401); }
    return response()->noContent();
});
`,
  };
  let dir: string;
  const states = new Map<string, string>();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "hw-token-"));
    for (const [f, src] of Object.entries(files)) writeFileSync(join(dir, f), src);
    let out: string;
    try {
      out = execFileSync(process.execPath, [CLI, "scan", dir, "--format", "json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (e) {
      out = (e as { stdout: string }).stdout; // exit 1 = findings
    }
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v !== null && typeof v === "object") {
        const o = v as Record<string, unknown>;
        if (o.rule_id === p.open) states.set(String(o.file_path), String(o.state));
        Object.values(o).forEach(walk);
      }
    };
    walk(JSON.parse(out));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reports an open handler", () => expect(states.get("open.ts")).toBe("not-verified"));
  it.each(["property.ts", "getter.ts", "token.py", "token.php"])("accepts %s", (f) =>
    expect(states.has(f)).toBe(false),
  );
  it.each([
    "bad-outgoing.ts",
    "bad-comment.ts",
    "bad-log.ts",
    "bad-names.ts",
    "bad-outgoing.py",
    "bad-outgoing.php",
  ])("still reports %s", (f) => expect(states.get(f)).toBe("not-verified"));
  it("asks for review when a helper in the same file does the check", () =>
    expect(states.get("same-file-helper.ts")).toBe("manual-review"));
  it("asks for review when an auth middleware could not be inspected", () =>
    expect(states.get("middleware.ts")).toBe("manual-review"));
});
