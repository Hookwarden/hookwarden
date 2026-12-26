// Phase 8.2 Plan 08 Task 2: D-11 condition 4 import-inserter tests.

import { parseJsTs } from "@hookwarden/engine";
import { describe, expect, it } from "vitest";
import { insertImports } from "../src/import-inserter.js";

describe("insertImports — JS/TS", () => {
  it('inserts `import * as crypto from "node:crypto";` at byte 0 when no imports exist', async () => {
    const src = "const x = 1;\n";
    const parsed = await parseJsTs({ file_path: "x.ts", source_text: src });
    const edits = insertImports(parsed, [{ specifier: "node:crypto", default_name: "crypto" }]);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.startByte).toBe(0);
    expect(edits[0]?.endByte).toBe(0);
    expect(edits[0]?.after).toBe('import * as crypto from "node:crypto";\n');
  });

  it("preserves shebang — insertion at start of line 2", async () => {
    const src = "#!/usr/bin/env node\nconst x = 1;\n";
    const parsed = await parseJsTs({ file_path: "x.ts", source_text: src });
    const edits = insertImports(parsed, [{ specifier: "node:crypto", default_name: "crypto" }]);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.startByte).toBe("#!/usr/bin/env node\n".length);
  });

  it.each([
    [
      "a CommonJS file gets require",
      'const a = require("a");\n',
      "x.js",
      0,
      "const crypto = require(",
    ],
    ["an ES module gets import", 'import a from "a";\n', "x.js", 0, "import * as crypto from"],
    [
      "directives stay first",
      '"use strict";\nexports.a = 1;\n',
      "x.js",
      14,
      "const crypto = require(",
    ],
  ])("%s", async (_n, src, file, at, text) => {
    const parsed = await parseJsTs({ file_path: file, source_text: src });
    const crypto = { specifier: "node:crypto", default_name: "crypto" };
    const edits = insertImports(parsed, [crypto, crypto]); // asked twice, inserted once
    expect(edits.map((e) => [e.startByte, e.after.startsWith(text)])).toEqual([[at, true]]);
  });

  it("idempotent — returns empty edits when crypto is already imported", async () => {
    const src = 'import crypto from "node:crypto";\nconst x = 1;\n';
    const parsed = await parseJsTs({ file_path: "x.ts", source_text: src });
    const edits = insertImports(parsed, [{ specifier: "node:crypto", default_name: "crypto" }]);
    expect(edits).toHaveLength(0);
  });
});
