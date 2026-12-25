// Pure: no fs / http / network / process / node:*. Required by .dependency-cruiser.cjs
// rules-predicates-no-node-core + rules-predicates-no-network-libs (D-28).
//
// D-92 custom-predicate slot. Auth0 Log Streams deliveries are not signed: Auth0 sends the stream's
// Authorization Token verbatim in the `Authorization` header
// (https://auth0.com/docs/customize/log-streams/custom-log-streams). A handler that never reads that
// header is open. Presence of the read is enough; the comparison itself is not value-tracked.

import type { ProjectModel, RulePredicate, WebhookHandler } from "@hookwarden/engine";
import {
  CUSTOM_PHP_SIGNING_PREDICATES,
  CUSTOM_SIGNING_PREDICATES,
} from "../missing-signature-verification.js";
import { inboundAuth } from "./inbound-auth.js";

export const auth0TokenPredicate: RulePredicate = async (
  handler: WebhookHandler,
  model: ProjectModel,
) => {
  if (handler.provider !== "auth0") return null;
  if (handler.evidence.some((e) => e.kind === "sdk_verify_call" && e.provider === "auth0")) {
    return null;
  }
  const auth = inboundAuth(handler, model);
  if (auth.authorization) return null;
  return auth.opaque ? "manual-review" : "not-verified";
};

CUSTOM_SIGNING_PREDICATES["auth0"] = auth0TokenPredicate;
CUSTOM_PHP_SIGNING_PREDICATES["auth0"] = auth0TokenPredicate;
