---
"hookwarden": patch
"@hookwarden/github-action": patch
---

Security: `--diff-base=--output=FILE` made git write that file. A comparison base (from the flag, the config file or a CI variable) is now turned into a commit ID first, and anything that is not a commit or branch is refused with a clear message. The GitHub Action refuses branch names that start with `-`.
