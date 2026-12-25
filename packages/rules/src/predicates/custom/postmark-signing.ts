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
// Detection lives in inbound-auth.ts. Presence of the read is enough; the comparison itself is not
// value-tracked. The dedicated rules (basic-auth / ip-allowlist) layer on top.

import type { ProjectModel, RulePredicate, WebhookHandler } from "@hookwarden/engine";
import {
  CUSTOM_PHP_SIGNING_PREDICATES,
  CUSTOM_SIGNING_PREDICATES,
} from "../missing-signature-verification.js";
import { inboundAuth } from "./inbound-auth.js";

export const postmarkSigningPredicate: RulePredicate = async (
  handler: WebhookHandler,
  model: ProjectModel,
) => {
  if (handler.provider !== "postmark") return null;
  // sdk_verify_call evidence from build.ts overlay (inline middleware) — defer.
  if (handler.evidence.some((e) => e.kind === "sdk_verify_call" && e.provider === "postmark")) {
    return null;
  }
  const auth = inboundAuth(handler, model);
  // At least one auth layer is present — defer to dedicated rules.
  if (auth.authorization || auth.clientIp) return null;
  return auth.opaque ? "manual-review" : "not-verified";
};

CUSTOM_SIGNING_PREDICATES["postmark"] = postmarkSigningPredicate;
// The source check works for PHP too, so it replaces the generic hash_hmac one.
CUSTOM_PHP_SIGNING_PREDICATES["postmark"] = postmarkSigningPredicate;
