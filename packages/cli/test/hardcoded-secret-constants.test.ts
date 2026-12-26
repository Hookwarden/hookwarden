// A hardcoded secret is reported at the literal itself, once, wherever in the file it is declared,
// as long as a webhook handler uses it. All secrets here are made up.

import { describe, expect, it } from "vitest";
import { CONFIG_DEFAULTS } from "../src/config/precedence.js";
import { runScan } from "../src/pipeline.js";

const BODY = "Zk3v9QpL2mXc7RtY8wBn4HsJ";

async function leaks(path: string, text: string) {
  const out = await runScan({
    rootPath: process.cwd(),
    resolvedConfig: { ...CONFIG_DEFAULTS, baseline_enabled: false },
    diffOnly: false,
    diffBase: null,
    baselineWrite: false,
    verbose: false,
    virtualFiles: [{ path, text }],
  });
  const found = out.result.findings.filter((f) => f.rule_id.endsWith("/hardcoded-secret-prefix"));
  expect(JSON.stringify(out.result)).not.toContain(BODY);
  return found;
}

const lineOf = (text: string, needle: string): number =>
  text.slice(0, text.indexOf(needle)).split("\n").length;

const express = (head: string, secret: string, route = "/webhooks/stripe") => `
const express = require("express");
const stripe = require("stripe")(process.env.STRIPE_KEY);
const app = express();
${head}
app.post("${route}", express.raw({ type: "application/json" }), (req, res) => {
  const event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], ${secret});
  res.json({ ok: event.type });
});
`;

describe("JavaScript and TypeScript", () => {
  const LIT = `"whsec_${BODY}"`;
  it.each([
    ["passed directly", "", LIT],
    ["const", `const SECRET = ${LIT};`, "SECRET"],
    ["template literal", `const SECRET = \`whsec_${BODY}\`;`, "SECRET"],
    ["fallback after env", `const SECRET = process.env.STRIPE_SECRET || ${LIT};`, "SECRET"],
    ["object member", `const config = {\n  port: 1,\n  secret: ${LIT},\n};`, "config.secret"],
    ["second constant", `const RAW = ${LIT};\nconst SECRET = RAW.trim();`, "SECRET"],
    ["helper function", `function secret() {\n  return ${LIT};\n}`, "secret()"],
    ["assigned later", `let secret;\nsecret = ${LIT};`, "secret"],
  ])("%s: one finding, on the literal's own line", async (_n, head, use) => {
    const text = express(head, use);
    const found = await leaks("app.js", text);
    expect(found.map((f) => f.location.line)).toEqual([lineOf(text, `whsec_${BODY}`)]);
  });

  it("each literal once, also when two handlers share it", async () => {
    const shared = express(`const SECRET = ${LIT};`, "SECRET");
    const second = `app.post("/webhooks/stripe-connect", (req, res) => { stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], SECRET); });\n`;
    expect(await leaks("app.js", shared + second)).toHaveLength(1);
    const two = express(
      `const LIVE = ${LIT};\nconst CONNECT = "whsec_${BODY}2";`,
      "req.query.c ? CONNECT : LIVE",
    );
    const found = await leaks("app.js", two);
    expect(found.map((f) => f.location.line).sort()).toEqual([5, 6]);
    // Separate identities: a baseline that accepts one must not hide the other.
    expect(new Set(found.map((f) => f.primary_location_line_hash)).size).toBe(2);
  });

  it("class field in TypeScript", async () => {
    const text = `import express from "express";
import Stripe from "stripe";
const stripe = new Stripe(process.env.STRIPE_KEY!);
class Hooks {
  private secret = ${LIT};
  register(app: express.Express) {
    app.post("/webhooks/stripe", (req, res) => {
      stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"] as string, this.secret);
      res.end();
    });
  }
}`;
    expect((await leaks("app.ts", text)).map((f) => f.location.line)).toEqual([5]);
  });

  it.each([
    ["process.env", "const SECRET = process.env.STRIPE_WEBHOOK_SECRET;"],
    ["not a secret", `const SECRET = "stripe-signing-secret";`],
    ["bare prefix", `const SECRET = process.env.S; if (!SECRET.startsWith("whsec_")) throw 1;`],
    ["dots", `const SECRET = "whsec_...";`],
    ["test word", `const SECRET = "whsec_test_secret";`],
    ["x filler", `const SECRET = "whsec_xxxxxxxxxxxxxxxxxxxxxxxx";`],
    ["your secret here", `const SECRET = "whsec_YOUR_SECRET_HERE";`],
    ["digits", `const SECRET = "whsec_123456";`],
    ["prefix inside a word", `const SECRET = "not_whsec_${BODY}";`],
    ["not used by the handler", `const UNRELATED = ${LIT}; const SECRET = process.env.S;`],
  ])("silent: %s", async (_n, head) => {
    expect(await leaks("app.js", express(head, "SECRET"))).toEqual([]);
  });
});

describe("ignore comments", () => {
  it("work on the secret's line and, as before, on the handler's", async () => {
    const off = "// hookwarden-disable-next-line stripe/hardcoded-secret-prefix\n";
    const inside = express("", `\n"whsec_${BODY}"`);
    for (const text of [
      inside.replace('"whsec_', `${off}"whsec_`),
      inside.replace("app.post(", `${off}app.post(`),
      express(`${off}const SECRET = "whsec_${BODY}";`, "SECRET"),
    ]) {
      expect((await leaks("app.js", text)).map((f) => f.suppressed)).toEqual([
        { source: "inline" },
      ]);
    }
  });
});

describe("every provider with this rule", () => {
  it.each([
    ["stripe", "whsec_", "/webhooks/stripe", "stripe-signature"],
    ["github", "ghs_", "/webhooks/github", "x-hub-signature-256"],
    ["n8n", "n8n_api_", "/webhooks/n8n", "x-n8n-signature"],
    ["anthropic-agent-sdk", "sk-ant-", "/webhooks/anthropic-agent", "x-signature"],
  ])("%s", async (provider, prefix, route, header) => {
    const text = (head: string, use: string) => `const express = require("express");
const app = express();
${head}
app.post("${route}", (req, res) => { check(req.body, req.headers["${header}"], ${use}); res.end(); });
`;
    const inside = await leaks("app.js", text("", `"${prefix}${BODY}"`));
    const constant = await leaks("app.js", text(`const KEY = "${prefix}${BODY}";`, "KEY"));
    expect(inside.map((f) => [f.rule_id, f.location.line])).toEqual([
      [`${provider}/hardcoded-secret-prefix`, 4],
    ]);
    expect(constant.map((f) => [f.rule_id, f.location.line])).toEqual([
      [`${provider}/hardcoded-secret-prefix`, 3],
    ]);
  });
});

describe("Python", () => {
  const flask = (head: string, use: string) => `import stripe
from flask import Flask, request
app = Flask(__name__)
${head}
@app.route("/webhooks/stripe", methods=["POST"])
def hook():
    event = stripe.Webhook.construct_event(request.data, request.headers["Stripe-Signature"], ${use})
    return "ok"
`;
  it.each([
    ["module constant", `SECRET = "whsec_${BODY}"`, "SECRET"],
    ["env fallback", `SECRET = os.environ.get("S", "whsec_${BODY}")`, "SECRET"],
    ["settings class", `class Settings:\n    secret = "whsec_${BODY}"`, "Settings.secret"],
    ["dict", `CONFIG = {\n    "secret": "whsec_${BODY}",\n}`, `CONFIG["secret"]`],
    ["helper", `def secret():\n    return "whsec_${BODY}"`, "secret()"],
  ])("Flask, %s", async (_n, head, use) => {
    const text = flask(head, use);
    expect((await leaks("app.py", text)).map((f) => f.location.line)).toEqual([
      lineOf(text, "whsec_"),
    ]);
  });
  it("FastAPI and Django", async () => {
    const fastapi = `import stripe
from fastapi import FastAPI, Request
SECRET = "whsec_${BODY}"
app = FastAPI()
@app.post("/webhooks/stripe")
async def hook(request: Request):
    stripe.Webhook.construct_event(await request.body(), request.headers["stripe-signature"], SECRET)
`;
    const django = `import stripe
from django.urls import path
from django.views import View
SECRET = "whsec_${BODY}"
class Hook(View):
    def post(self, request):
        stripe.Webhook.construct_event(request.body, request.META["HTTP_STRIPE_SIGNATURE"], SECRET)
urlpatterns = [path("webhooks/stripe", Hook.as_view())]
`;
    expect((await leaks("main.py", fastapi)).map((f) => f.location.line)).toEqual([3]);
    expect((await leaks("views.py", django)).map((f) => f.location.line)).toEqual([4]);
  });
  it("silent: environment and placeholder", async () => {
    expect(await leaks("app.py", flask(`SECRET = os.environ["S"]`, "SECRET"))).toEqual([]);
    expect(await leaks("app.py", flask(`SECRET = "whsec_test_secret"`, "SECRET"))).toEqual([]);
  });
});

describe("PHP", () => {
  const laravel = (head: string, use: string) => `<?php
use Illuminate\\Support\\Facades\\Route;
${head}
Route::post('/webhooks/stripe', function (\\Illuminate\\Http\\Request $request) use ($secret) {
    $event = \\Stripe\\Webhook::constructEvent($request->getContent(), $_SERVER['HTTP_STRIPE_SIGNATURE'], ${use});
    return response('ok');
});
`;
  const symfony = (member: string, use: string) => `<?php
use Symfony\\Component\\Routing\\Attribute\\Route;
class StripeController {
    ${member}
    #[Route('/webhooks/stripe', methods: ['POST'])]
    public function hook(Request $request) {
        return \\Stripe\\Webhook::constructEvent($request->getContent(), $request->headers->get('Stripe-Signature'), ${use});
    }
}
`;
  const plain = (head: string, use: string) => `<?php
${head}
$payload = file_get_contents('php://input');
$sig = $_SERVER['HTTP_STRIPE_SIGNATURE'];
$event = \\Stripe\\Webhook::constructEvent($payload, $sig, ${use});
`;
  it.each([
    ["Laravel constant", laravel(`const SECRET = 'whsec_${BODY}';`, "SECRET")],
    ["Symfony class constant", symfony(`const SECRET = 'whsec_${BODY}';`, "self::SECRET")],
    ["Symfony property", symfony(`private $secret = 'whsec_${BODY}';`, "$this->secret")],
    ["variable", plain(`$secret = 'whsec_${BODY}';`, "$secret")],
    ["define", plain(`define('SECRET', 'whsec_${BODY}');`, "SECRET")],
  ])("%s", async (_n, text) => {
    expect((await leaks("webhook.php", text)).map((f) => f.location.line)).toEqual([
      lineOf(text, "whsec_"),
    ]);
  });
  it("silent: getenv and placeholder", async () => {
    expect(await leaks("webhook.php", plain("$secret = getenv('S');", "$secret"))).toEqual([]);
    expect(await leaks("webhook.php", plain("$secret = 'whsec_...';", "$secret"))).toEqual([]);
  });
});
