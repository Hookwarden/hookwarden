// A webhook handler that no rule could decide must not read as "all clear".

import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS } from "../src/config/precedence.js";
import { runScan } from "../src/pipeline.js";
import { renderFindings, renderJson, renderSarif } from "../src/render/index.js";

const app = (route: string, helper: string): string => `const express = require("express");
const app = express();
const { verify } = require("./verify");
${helper}
app.post("${route}", express.raw({ type: "application/json" }), (req, res) => {
  let event; try { event = verify(req); } catch (e) { return res.status(400).end(); }
  res.json({ received: event.id });
});
`;
const verify = (body: string, before = ""): string =>
  `${before}\nfunction verify(req) { ${body} }\nmodule.exports = { verify };\n`;

async function scan(files: Record<string, string>) {
  const rootPath = path.resolve("/virtual/undecided");
  const out = await runScan({
    rootPath,
    resolvedConfig: { ...CONFIG_DEFAULTS, baseline_enabled: false },
    diffOnly: false,
    diffBase: null,
    baselineWrite: false,
    verbose: false,
    virtualFiles: Object.entries(files).map(([file, text]) => ({
      path: path.join(rootPath, file),
      text,
    })),
  });
  if (out.engineError !== null) throw out.engineError;
  const input = { scanResult: out.result, ruleSet: out.ruleSet, stale: out.stale };
  return {
    rules: out.result.findings.map((f) => `${f.rule_id} ${f.state}`),
    text: renderFindings(out.result, out.ruleSet, { useAnsi: false, cwd: rootPath }),
    json: JSON.parse(renderJson(input)).scan.handlers_to_review,
    sarif: JSON.parse(renderSarif(input)).runs[0],
  };
}

const PARSE = "console.log(req.headers['stripe-signature']); return JSON.parse(req.body);";
const MISSING = "stripe/missing-signature-verification not-verified";

describe("a helper called verify() that only parses the body", () => {
  it.each([
    ["in another file", { "app.js": app("/webhooks/stripe", ""), "verify.js": verify(PARSE) }],
    [
      "in the same file",
      {
        "app.js": app("/webhooks/stripe", `function verify(req) { ${PARSE} }`).replace(
          'const { verify } = require("./verify");\n',
          "",
        ),
      },
    ],
    [
      "through a second helper",
      {
        "app.js": app("/webhooks/stripe", ""),
        "verify.js": verify(
          "return parse(req);",
          "function parse(r) { return JSON.parse(r.body); }",
        ),
      },
    ],
  ])("is reported as critical, %s", async (_n, files) => {
    const out = await scan(files);
    expect(out.rules).toEqual([MISSING]);
    expect(out.json).toEqual([]);
    expect(out.text).not.toContain("manual look");
  });
});

describe("a helper that may check the signature in a way hookwarden cannot read", () => {
  it.each([
    [
      "a package",
      'const lib = require("@acme/auth");',
      "lib.check(req); return JSON.parse(req.body);",
    ],
    ["a class", "const c = new Checker();", "c.check(req); return JSON.parse(req.body);"],
    ["fetch", "", "ask(fetch(url, req)); return JSON.parse(req.body);"],
    [
      "a token",
      "",
      "if (req.headers.token !== TOKEN) throw new Error(); return JSON.parse(req.body);",
    ],
    [
      "web crypto",
      "",
      "crypto.subtle.verify('HMAC', k, s, req.body); return JSON.parse(req.body);",
    ],
  ])("is named for a manual look: %s", async (_n, before, body) => {
    const files = { "app.js": app("/webhooks/stripe", ""), "verify.js": verify(body, before) };
    const out = await scan(files);
    expect(out.rules).toEqual([]);
    expect(out.text).not.toMatch(/^No findings\.$/m);
    expect(out.text).toMatch(/1 webhook handler needs a manual look[\s\S]*app\.js:5/);
    expect(out.json).toEqual([
      {
        file_path: "/virtual/undecided/app.js",
        location: { col: 1, line: 5 },
        provider: "multiple",
        route_pattern: "/webhooks/stripe",
      },
    ]);
    expect(out.sarif.results).toEqual([]);
    const [invocation] = out.sarif.invocations;
    expect(invocation.executionSuccessful).toBe(true);
    expect(invocation.toolExecutionNotifications).toHaveLength(1);
    expect(JSON.stringify(invocation.toolExecutionNotifications)).toContain('/app.js"');
  });

  it("an ordinary route of no known provider is not mentioned", async () => {
    const out = await scan({
      "app.js": app("/users", ""),
      "verify.js": verify("return JSON.parse(req.body);"),
    });
    expect(out.text).toBe("No findings.\n");
  });
});
