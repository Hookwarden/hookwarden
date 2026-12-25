---
"@hookwarden/rules": minor
"hookwarden": minor
---

Rules checked against each provider's own docs. Several were wrong:

- **Intercom** signs with HMAC-SHA1. The rules told you to switch to SHA-256, which would have broken a working check.
- **Auth0** log streams are not signed; Auth0 sends a static token in `Authorization`. The rules now look for that. Five Auth0 rules that assumed an HMAC are removed: `missing-timestamp-check`, `raw-body-misuse`, `timing-unsafe-comparison`, `unreachable-verification`, `wrong-hmac-algorithm`.
- **Postmark** handlers that check Basic Auth or the client IP are no longer reported as critical.
- **Mailchimp** signed webhooks use `X-Mailchimp-Signature`.
- **Linear** sends a timestamp; the replay rule now says how to use it.
- Dead documentation links replaced for Auth0, Calendly, Intercom, Shopify, Zendesk and Zoom.
