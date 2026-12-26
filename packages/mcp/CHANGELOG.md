# @hookwarden/mcp

## 0.9.7

### Patch Changes

- Updated dependencies [f3d9ecc]
- Updated dependencies [330ac1c]
- Updated dependencies [d605683]
- Updated dependencies [330dde1]
  - @hookwarden/engine@0.14.0
  - @hookwarden/rules@0.14.0

## 0.9.6

### Patch Changes

- Updated dependencies [88d8932]
  - @hookwarden/rules@0.13.0
  - @hookwarden/engine@0.13.0

## 0.9.5

### Patch Changes

- Updated dependencies [27d451c]
- Updated dependencies [d412f4e]
- Updated dependencies [4486c54]
  - @hookwarden/rules@0.12.0
  - @hookwarden/engine@0.12.0

## 0.9.4

### Patch Changes

- fdd2fc7: Follow webhook verification across files. Reachability now resolves `../../`-style relative imports against the importing file (exact path first, so a same-named file elsewhere in the tree is never picked), looks up aliased imports in the file that declared them (not the handler), and walks 4 hops by default (was 3). Handlers that verify through a helper → shared util (the n8n trigger shape) no longer get false `missing-timing-safe-equal` / `missing-timestamp-check` findings. `raw-body-misuse` now reports `manual-review` instead of `not-verified` when verification is only reachable through a helper, since the raw-body read lives in code the heuristic can't see. Provider attribution no longer treats a bare verify name imported from an unrelated package (e.g. graphql's `validate`) as that provider's SDK verification — the deeper walk had started surfacing those. `--verify-secrets` copy no longer points at a dashboard that isn't live yet.
- Updated dependencies [fdd2fc7]
  - @hookwarden/engine@0.11.2
  - @hookwarden/rules@0.11.2

## 0.9.3

### Patch Changes

- Updated dependencies
  - @hookwarden/rules@0.11.1
  - @hookwarden/engine@0.11.1

## 0.9.2

### Patch Changes

- @hookwarden/engine@0.11.0
- @hookwarden/rules@0.11.0

## 0.9.1

### Patch Changes

- @hookwarden/engine@0.10.0
- @hookwarden/rules@0.10.0

## 0.9.0

### Minor Changes

- 50e8113: scan_handler now supports Go and PHP, giving the MCP full language parity with the CLI (js/ts/python/php/go). Bundles the tree-sitter-go and tree-sitter-php grammars, lazy-loads each dialect's WASM runtime per request, and removes the stale "PHP not in preview — use the CLI" rejection. AI coding agents can now scan Go and PHP webhook handlers directly through the MCP.

### Patch Changes

- Updated dependencies
  - @hookwarden/engine@0.9.1
  - @hookwarden/rules@0.9.1

## 0.8.10

### Patch Changes

- Updated dependencies
  - @hookwarden/engine@0.9.0
  - @hookwarden/rules@0.9.0

## 0.8.9

### Patch Changes

- Updated dependencies [3aa485c]
  - @hookwarden/rules@0.8.1
  - @hookwarden/engine@0.8.1

## 0.8.8

### Patch Changes

- Updated dependencies [8f8c131]
- Updated dependencies [a7424fc]
- Updated dependencies [46c2a97]
- Updated dependencies [ade4609]
- Updated dependencies [056ba21]
- Updated dependencies [c7f1046]
- Updated dependencies [729c7a1]
- Updated dependencies [1bd1791]
- Updated dependencies [c10427a]
  - @hookwarden/engine@0.8.0
  - @hookwarden/rules@0.8.0

## 0.8.8-beta.1

### Patch Changes

- Updated dependencies [8f8c131]
- Updated dependencies [ade4609]
- Updated dependencies [c7f1046]
- Updated dependencies [729c7a1]
  - @hookwarden/engine@0.8.0-beta.2
  - @hookwarden/rules@0.8.0-beta.2

## 0.8.8-beta.0

### Patch Changes

- Updated dependencies [a7424fc]
- Updated dependencies [056ba21]
- Updated dependencies [1bd1791]
- Updated dependencies [c10427a]
  - @hookwarden/rules@0.8.0-beta.1
  - @hookwarden/engine@0.8.0-beta.1

## 0.8.6

### Patch Changes

- @hookwarden/engine@0.7.5
- @hookwarden/rules@0.7.5

## 0.8.5

### Patch Changes

- Updated dependencies
  - @hookwarden/engine@0.7.4
  - @hookwarden/rules@0.7.4

## 0.8.4

### Patch Changes

- Updated dependencies
  - @hookwarden/engine@0.7.3
  - @hookwarden/rules@0.7.3

## 0.8.3

### Patch Changes

- Updated dependencies
  - @hookwarden/engine@0.7.2
  - @hookwarden/rules@0.7.2

## 0.8.2

### Patch Changes

- Updated dependencies
  - @hookwarden/engine@0.7.1
  - @hookwarden/rules@0.7.1
