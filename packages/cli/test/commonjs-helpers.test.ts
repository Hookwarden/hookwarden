// Verification that lives in a helper file loaded with require() must be followed like an ES
// import, and a helper that does not verify must not hide the missing check.

import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS } from "../src/config/precedence.js";
import { runScan } from "../src/pipeline.js";

const MISSING = "stripe/missing-signature-verification";

const VERIFY = `function verify(req, sig) {
  const h = crypto.createHmac("sha256", process.env.STRIPE_WEBHOOK_SECRET).update(req.body).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(sig))) throw new Error("bad signature");
}`;
const LOG = `function log(req) { console.log(req.headers); }`;

async function missing(head: string, call: string, helper: string, helperPath = "lib/v.js") {
  const out = await runScan({
    rootPath: process.cwd(),
    resolvedConfig: { ...CONFIG_DEFAULTS, baseline_enabled: false },
    diffOnly: false,
    diffBase: null,
    baselineWrite: false,
    verbose: false,
    virtualFiles: [
      {
        path: "app.js",
        text: `const express = require("express");
const app = express();
${head}
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), (req, res) => {
  ${call}
  const event = JSON.parse(req.body);
  res.json({ ok: event.type });
});`,
      },
      { path: helperPath, text: `const crypto = require("crypto");\n${helper}` },
    ],
  });
  return out.result.findings.find((f) => f.rule_id === MISSING)?.state ?? "no finding";
}

const SIG = `req.headers["stripe-signature"]`;

describe("a verifying helper loaded with require() is followed", () => {
  it.each([
    ["{ verify } = require", `const { verify } = require("./lib/v");`, `verify(req, ${SIG});`],
    ["renamed", `const { verify: check } = require("./lib/v");`, `check(req, ${SIG});`],
    ["require().verify", `const check = require("./lib/v").verify;`, `check(req, ${SIG});`],
    ["module object", `const v = require("./lib/v");`, `v.verify(req, ${SIG});`],
    ["inline", ``, `require("./lib/v").verify(req, ${SIG});`],
    ["inside the handler", ``, `const { verify } = require("./lib/v"); verify(req, ${SIG});`],
  ])("%s", async (_n, head, call) => {
    for (const helper of [
      `${VERIFY}\nmodule.exports = { verify };`,
      `module.exports = { verify };\n${VERIFY}`,
      `${VERIFY}\nconst api = { verify, ${"log"}: 1 };\nmodule.exports = api;`,
      `${VERIFY}\nexports.verify = verify;`,
      `module.exports.verify = ${VERIFY.replace("function verify", "function")};`,
      `exports.verify = ${VERIFY.replace("function verify", "").replace(") {", ") => {")};`,
      `module.exports = { ${VERIFY.replace("function ", "")} };`,
      `module.exports = exports = { verify: ${VERIFY.replace("function verify", "function")} };`,
    ]) {
      expect(await missing(head, call, helper), helper).toBe("no finding");
    }
  });

  it.each([
    `${VERIFY}\nmodule.exports = verify;`,
    `module.exports = ${VERIFY};`,
    `module.exports = ${VERIFY.replace("function verify", "function")};`,
  ])("module.exports = fn, under any local name", async (helper) => {
    const head = `const check = require("./lib/v");`;
    expect(await missing(head, `check(req, ${SIG});`, helper)).toBe("no finding");
  });

  it("the same helper through an ES namespace and an anonymous default export", async () => {
    const ns = `import * as v from "./lib/v.js";`;
    expect(await missing(ns, `v.verify(req, ${SIG});`, `export ${VERIFY}`)).toBe("no finding");
    const def = `import check from "./lib/v.js";`;
    const anon = `export default ${VERIFY.replace("function verify", "function")}`;
    expect(await missing(def, `check(req, ${SIG});`, anon)).toBe("no finding");
  });
});

describe("a helper that does not verify does not count as verification", () => {
  const both = `${VERIFY}\n${LOG}\n`;
  it.each([
    [
      "other export",
      `const { log } = require("./lib/v");`,
      `log(req);`,
      "module.exports = { verify, log };",
    ],
    ["member", `const v = require("./lib/v");`, `v.log(req);`, "module.exports = { verify, log };"],
    [
      "renamed to verify",
      `const { log: verify } = require("./lib/v");`,
      `verify(req);`,
      "exports.verify = verify; exports.log = log;",
    ],
    [
      "exported as verify",
      `const { verify } = require("./lib/v");`,
      `verify(req);`,
      "module.exports = { verify: log };",
    ],
    ["default", `const verify = require("./lib/v");`, `verify(req);`, "module.exports = log;"],
    [
      "loaded but never called",
      `const { verify } = require("./lib/v");`,
      ``,
      "module.exports = { verify };",
    ],
    [
      "empty function",
      `const { noop } = require("./lib/v");`,
      `noop(req);`,
      "exports.noop = () => {};",
    ],
  ])("%s", async (_n, head, call, tail) => {
    expect(
      await missing(
        `${head}\nconst S = "stripe-signature";`,
        `${call} req.get("stripe-signature");`,
        both + tail,
      ),
    ).toBe("not-verified");
  });

  it("two functions that each require a different helper under one name are not mixed up", async () => {
    const head = `function other() { const { run } = require("./lib/v"); run(); }`;
    const helper = `${VERIFY}\nexports.run = verify;`;
    const call = `const { run } = require("./lib/missing"); run(1); req.get("stripe-signature");`;
    expect(await missing(head, call, helper)).toBe("not-verified");
  });

  it("raw request handed to a helper outside the scanned files stays manual-review", async () => {
    const head = `const { handle } = require("@acme/webhooks");`;
    expect(await missing(head, `handle(req); req.get("stripe-signature");`, LOG)).toBe(
      "manual-review",
    );
    const viaHelper = `const { go } = require("./lib/v");`;
    const helper = `const { handle } = require("@acme/webhooks");\nexports.go = (r) => handle(r);`;
    expect(await missing(viaHelper, `go(req); req.get("stripe-signature");`, helper)).toBe(
      "manual-review",
    );
  });
});
