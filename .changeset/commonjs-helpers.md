---
"@hookwarden/engine": patch
"@hookwarden/rules": patch
"hookwarden": patch
---

Signature checks in CommonJS helper files are followed. `const { verify } = require("./x")`, `require("./x").verify`, `v.verify(...)`, `module.exports = fn`, `module.exports = { verify }` and `exports.verify = ...` used to be reported as a missing check (critical).

The opposite is fixed too: a helper that was read completely and does not check anything is now reported as not verified. Before, handing it the request was enough for "manual review", and a function that only shared its name with the check could count as one.
