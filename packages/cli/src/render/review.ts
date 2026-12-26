// Webhook handlers that no rule could decide. Without this they would read as "No findings".
// Pure.

import type { ScanResult, WebhookHandler } from "@hookwarden/engine";

export const REVIEW_REASON = "hookwarden could not tell whether the signature is checked";

/** Handlers with a sign of a webhook provider, no verdict, and no finding that already names them. */
export function handlersToReview(result: ScanResult): ReadonlyArray<WebhookHandler> {
  // Every route of the project is in the inventory; `unknown` means nothing marks it as a webhook.
  return result.inventory.filter(
    (h) =>
      h.verification_state === "manual-review" &&
      h.findings_ref.length === 0 &&
      h.provider !== "unknown",
  );
}

export function renderHandlersToReview(result: ScanResult): string {
  const handlers = handlersToReview(result);
  if (handlers.length === 0) return "";
  const count =
    handlers.length === 1
      ? "1 webhook handler needs a manual look"
      : `${handlers.length} webhook handlers need a manual look`;
  const lines = handlers.map((h) => {
    const provider = h.provider === "multiple" ? "provider unclear" : h.provider;
    return `  ?  ${h.file_path}:${h.location.line}  ${h.route_pattern ?? ""}  ${provider}\n`;
  });
  return `${count}: ${REVIEW_REASON}.\n${lines.join("")}`;
}
