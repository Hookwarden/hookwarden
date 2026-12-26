---
"hookwarden": patch
---

`hookwarden scan --history` and `--since` work. They were documented since 0.10.0, but the command line refused them with "unknown flag '--history'": the scan code had them, the argument parser did not.

- `--history` runs the normal scan and adds secrets from the last 1000 commits that are no longer in the working tree, including files deleted since. Each one names the commit that added it. Old handlers that have been fixed are not reported.
- `--since` takes a git ref or a past date (`2026-01-31`, or with a time). Anything else exits 3. git would have read a mistyped tag as some date and scanned the wrong range.
- `--include`, `--exclude`, the default test-file exclusion, `--diff-only` and `--baseline write` work together with `--history`, and a scan of a subfolder stays in that subfolder.
- A shallow clone prints a warning, because only the fetched commits can be scanned.
- Repositories with a long file list or many merges no longer stop the history scan with an error.
