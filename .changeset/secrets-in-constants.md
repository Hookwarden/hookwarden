---
"@hookwarden/engine": minor
"hookwarden": minor
---

Hardcoded secrets are found when they sit in a constant, not only when they are written inside the webhook handler. A constant, class field, config object, `define()` or small helper in the same file counts as soon as a handler uses it. JavaScript, TypeScript, Python and PHP are covered, for all four rules (Stripe, GitHub, n8n, Anthropic Agent SDK). This can add findings to a project that was clean before.

Each secret is reported once, on its own line instead of the line where the handler starts. Obvious placeholders such as `whsec_...`, `whsec_test_secret` and `whsec_YOUR_SECRET` are no longer reported. Existing baseline entries and ignore comments stay valid.
