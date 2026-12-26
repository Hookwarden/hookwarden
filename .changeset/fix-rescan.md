---
"@hookwarden/fix": patch
"hookwarden": patch
---

`hookwarden fix --write` now does the re-scan the README always promised. The staged copy is scanned together with the rest of the project before it replaces the original. If the finding is still there, a new one appears, or the file no longer parses, the original stays untouched, the command names the file and the reason, and exits 1. "Apply" in `hookwarden ui` follows the same rule. The docs no longer claim that types are checked.
