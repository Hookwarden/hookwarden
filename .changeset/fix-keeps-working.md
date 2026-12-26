---
"hookwarden": patch
"@hookwarden/fix": patch
"@hookwarden/rules": patch
---

`fix --write` no longer breaks a working handler:

- JS/TS: the rewrite calls Node's crypto by the name your file has for it, and adds the right one when there is none: `require` in a CommonJS file, `import` in an ES module. Before, a file with `const { createHmac } = require("crypto")` was given `crypto.timingSafeEqual`, which there is the web `crypto` without that function, so every request failed. If an earlier version rewrote such a file, add `const crypto = require("node:crypto")` to it.
- A missing signature, or one of another length, stays a refusal. The bare `timingSafeEqual`, `hmac.compare_digest` and `hash_equals` calls threw an exception instead, in JS/TS, Python and PHP.
- Python: `from hmac import new` gets the missing `import hmac`, below the docstring and any `from __future__` import. Go: an alias of `crypto/hmac` is used, and `bytes` is removed when nothing uses it any more.
- Findings without a safe rewrite are now listed, in the text output and as `not_rewritten` in the JSON, instead of being left out silently.
