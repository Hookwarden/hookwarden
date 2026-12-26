---
"hookwarden": minor
"@hookwarden/engine": patch
"@hookwarden/rules": patch
"@hookwarden/github-action": patch
---

`scan` no longer says "No findings." about a webhook handler it could not judge:

- A project's own helper called `verify` (or `verifyWebhookSignature`, `validate`, …) counted as the verify call of every provider that has one by that name. The handler then had several providers, so no provider's rules ran. The name is now ignored when hookwarden read the helper and everything it calls, and nothing there can check a signature. A `verify()` that only parses the body is reported as critical, in the same file or another one.
- When that cannot be decided, `scan` names the handler: in the text output, as `scan.handlers_to_review` in the JSON, as a `note` notification in SARIF, and in the GitHub Action's annotations and PR comment. The exit code does not change. Routes without any sign of a webhook provider are not listed.
