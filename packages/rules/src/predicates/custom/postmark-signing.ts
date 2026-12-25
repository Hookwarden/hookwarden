// Pure: no fs / http / network / process / node:*. Required by .dependency-cruiser.cjs
// rules-predicates-no-node-core + rules-predicates-no-network-libs (D-28).
//
// D-92 custom-predicate slot — fifth occupant. Postmark's default webhook
// authentication model is HTTP Basic Auth + IP allowlist — NOT HMAC. The
// catalog entry sets signing_input_format: 'custom' and the
// missing-signature-verification factory dispatches here via
// CUSTOM_SIGNING_PREDICATES['postmark'].
//
// What this slot answers: "did the handler attempt ANY authentication at all?"
// Postmark verification is two-layer:
//   - Basic Auth: handler reads `Authorization` header and compares to
//     env-var credential (constant-time)
//   - IP allowlist: handler reads `req.ip` / `X-Forwarded-For` and checks
//     against Postmark's documented IP range
// A handler that does NEITHER is completely open → emit not-verified.
// A handler that does AT LEAST ONE is "attempting verification" — defer to the
// dedicated missing-basic-auth and missing-ip-allowlist rules to surface the
// partial-coverage manual-review.
//
// Detection signals (reachability anchors):
//   - Basic Auth: any reach of `req.headers.authorization` or analogous
//     property access, OR sdk_verify_call evidence with provider=postmark
//   - IP allowlist: any reach of `req.ip` / `request.client.host` / etc.
//
// The detection is intentionally conservative — reachability is enough; we
// don't try to value-track the comparison. The dedicated rules (basic-auth /
// ip-allowlist) layer additional checks (timing-unsafe + presence) on top.

import type { ProjectModel, RulePredicate, WebhookHandler } from "@hookwarden/engine";
import {
  CUSTOM_PHP_SIGNING_PREDICATES,
  CUSTOM_SIGNING_PREDICATES,
} from "../missing-signature-verification.js";

const BASIC_AUTH_READ_HINTS: ReadonlyArray<string> = [
  ".authorization",
  "headers.authorization",
  "request.authorization",
  "getHeader.authorization",
  // PHP request shape — Symfony / Laravel
  "headers.get.authorization",
  "request.headers.authorization",
  // Generic basic-auth helper recognised across frameworks
  "express.basicAuth",
  "fastify.basicAuth",
];

const IP_READ_HINTS: ReadonlyArray<string> = [
  ".ip",
  ".ips",
  ".socket.remoteAddress",
  "request.client.host",
  "request.remote_addr",
  // PHP / Laravel
  ".getClientIp",
  ".header.x-forwarded-for",
  "x-forwarded-for",
];

function reaches(handler: WebhookHandler, hints: ReadonlyArray<string>): boolean {
  return handler.reachable_symbols.some((s) => {
    const n = s.qualified_name.toLowerCase();
    return hints.some((h) => n.includes(h.toLowerCase()));
  });
}

// reachable_symbols holds CALLS only, so a plain `req.headers.authorization` or `req.ip` read never
// shows up there. The engine records the header read as evidence (all dialects), and property reads
// survive in redacted_snippet (only string literals are redacted).
export function readsAuthorizationHeader(handler: WebhookHandler): boolean {
  return (
    handler.evidence.some(
      (e) => e.kind === "signature_header_read" && e.detail.toLowerCase() === "authorization",
    ) || reaches(handler, BASIC_AUTH_READ_HINTS)
  );
}

export function readsClientIp(handler: WebhookHandler): boolean {
  return (
    /(?:\.|->)ips?\b|remote_?addr|client\.host|getClientIp/i.test(handler.redacted_snippet) ||
    reaches(handler, IP_READ_HINTS)
  );
}

// The handler calls, or is mounted behind, something named like an auth check that we could not
// see into (`requireAuth`, `verifyRequest(req)`). Not proof either way, so callers report
// manual-review instead of a confident critical.
export function hasOpaqueAuthStep(handler: WebhookHandler): boolean {
  return [
    ...handler.reachable_symbols.map((s) => s.qualified_name),
    ...handler.middleware_chain.map((m) => m.name),
  ].some((n) => /auth(?!0|or\b)|verif/i.test(n));
}

export const postmarkSigningPredicate: RulePredicate = async (
  handler: WebhookHandler,
  _model: ProjectModel,
) => {
  if (handler.provider !== "postmark") return null;
  // sdk_verify_call evidence from build.ts overlay (inline middleware) — defer.
  if (handler.evidence.some((e) => e.kind === "sdk_verify_call" && e.provider === "postmark")) {
    return null;
  }
  // At least one auth layer is reachable — defer to dedicated rules.
  if (readsAuthorizationHeader(handler)) return null;
  if (readsClientIp(handler)) return null;
  if (hasOpaqueAuthStep(handler)) return "manual-review";
  // Neither basic-auth nor ip-allowlist reachable — handler is completely open.
  return "not-verified";
};

CUSTOM_SIGNING_PREDICATES["postmark"] = postmarkSigningPredicate;
// Evidence and snippet exist for PHP too, so the same check replaces the generic hash_hmac one.
CUSTOM_PHP_SIGNING_PREDICATES["postmark"] = postmarkSigningPredicate;
