// Checks the rule pack against the providers' own docs: every provider_docs_url still resolves, and
// for each provider at least one of those pages names the signature header and the hash the catalog
// expects. This is what catches a dead link, a changed scheme, or a header that never existed.
//
// Needs `pnpm build` first (reads @hookwarden/rules dist). Exit 1 on a confirmed problem; a page
// that blocks bots or times out is only a warning.
//   node scripts/check-provider-docs.mjs [--self-test]
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const log = (line) => process.stdout.write(`${line}\n`);

// Providers whose docs cannot confirm a field, with the reason.
const SKIP_HEADER = {
  n8n: "generic rules for user-built workflows, no fixed header",
  "anthropic-agent-sdk": "generic rules for agent tool endpoints, no fixed header",
};
// Docs that describe the scheme without naming the header.
const HEADER_ALIAS = { postmark: "basic auth" };
const SKIP_HASH = {
  auth0: "static token, not signed",
  postmark: "HTTP Basic Auth, not signed",
  discord: "ed25519, not HMAC",
  braintree: "docs defer to the SDK and do not name the hash",
  twilio: "docs page names the hash only in prose for the SDK validator",
};

export function problemsFor(provider, entry, pages) {
  const problems = [];
  const live = [];
  for (const p of pages) {
    if (p.status === 404 || p.status === 410) problems.push(`dead link (${p.status}): ${p.url}`);
    else if (p.status === 200) live.push(p.text.toLowerCase());
  }
  if (!entry || live.length === 0) return problems;
  const headers = [...entry.signature_header, HEADER_ALIAS[provider]]
    .filter(Boolean)
    .map((h) => h.toLowerCase());
  if (!(provider in SKIP_HEADER) && !live.some((t) => headers.some((h) => t.includes(h)))) {
    problems.push(`no docs page mentions header ${headers.join(" / ")}`);
  }
  const hash = new RegExp(`sha-?${entry.hmac_algorithm.replace("sha", "")}(?!\\d)`);
  if (!(provider in SKIP_HEADER) && !(provider in SKIP_HASH) && !live.some((t) => hash.test(t))) {
    problems.push(`no docs page mentions ${entry.hmac_algorithm}`);
  }
  return problems;
}

async function fetchPage(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(20_000),
        headers: { "user-agent": "Mozilla/5.0 (compatible; docs-link-check)" },
      });
      if (res.status < 500 && res.status !== 429) {
        return { url, status: res.status, text: await res.text() };
      }
      await res.body?.cancel(); // an unread body keeps the process alive
    } catch {
      // network error or timeout: retry
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  return { url, status: 0, text: "" };
}

function selfTest() {
  const entry = { signature_header: ["x-sig"], hmac_algorithm: "sha1" };
  const page = (text, status = 200) => [{ url: "u", status, text }];
  assert.deepEqual(problemsFor("p", entry, page("X-Sig is HMAC-SHA1")), []);
  assert.equal(problemsFor("p", entry, page("X-Sig is HMAC-SHA256")).length, 1);
  assert.equal(problemsFor("p", entry, page("Other header, sha-1")).length, 1);
  assert.equal(problemsFor("p", entry, page("", 404)).length, 1);
  assert.equal(problemsFor("p", entry, page("", 0)).length, 0);
  log("self-test ok");
}

async function main() {
  const { PROVIDER_CATALOG } = await import("../packages/rules/dist/index.js");
  const root = fileURLToPath(new URL("../packages/rules/rules/", import.meta.url));
  const results = await Promise.all(
    readdirSync(root).map(async (provider) => {
      const urls = new Set(
        readdirSync(root + provider).flatMap(
          (f) =>
            readFileSync(`${root}${provider}/${f}`, "utf8").match(
              /(?<=^provider_docs_url: )\S+/m,
            ) ?? [],
        ),
      );
      const pages = await Promise.all([...urls].map(fetchPage));
      return {
        provider,
        pages,
        problems: problemsFor(provider, PROVIDER_CATALOG[provider], pages),
      };
    }),
  );
  let failed = 0;
  for (const { provider, pages, problems } of results) {
    for (const p of pages) {
      if (![200, 404, 410].includes(p.status)) {
        log(`warn  ${provider}: could not read ${p.url} (${p.status || "no response"})`);
      }
    }
    for (const problem of problems) {
      failed++;
      log(`FAIL  ${provider}: ${problem}`);
    }
  }
  log(`${results.length} providers checked, ${failed} problem(s)`);
  process.exit(failed > 0 ? 1 : 0);
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
