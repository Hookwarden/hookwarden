---
"hookwarden": patch
---

`--verify-secrets` is no longer in the docs. The command never accepted it, and it depends on a paid plan that is not open. `hookwarden scan --fix` now answers with a pointer to `hookwarden fix [<path>]`, as documented, instead of "unknown flag".
