// Phase 8.2 Plan 06 Task 2: Python timing-unsafe-comparison codegen tests.

import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  type Finding,
  initPythonRuntime,
  type PythonRuntime,
  parsePython,
} from "@hookwarden/engine";
import { insertImports } from "@hookwarden/fix";
import { beforeAll, describe, expect, it } from "vitest";
import { applyEdits } from "../../../fix/src/text-range-applier.js";
import { pythonReplaceBinaryEquality } from "../../src/fix/python-replace-binary-equality.js";

const CLI_WASM_DIR = path.resolve(__dirname, "../../../cli/wasm");
let pythonRuntime: PythonRuntime;

beforeAll(async () => {
  const bytes = await fs.readFile(path.join(CLI_WASM_DIR, "tree-sitter-python.wasm"));
  pythonRuntime = await initPythonRuntime({ wasmBytes: bytes });
}, 30_000);

function mkFinding(line: number): Finding {
  return {
    id: "test:1" as Finding["id"],
    rule_id: "stripe/timing-unsafe-comparison",
    provider: "stripe",
    severity: "critical",
    state: "not-verified",
    file_path: "f.py",
    location: { line, col: 1 },
    snippet: "",
    handler_id: null,
    primary_location_line_hash: "0",
    message: "test",
    metadata: {},
  };
}

describe("pythonReplaceBinaryEquality — positive cases", () => {
  it("rewrites `expected == sig` → hmac.compare_digest(...)", async () => {
    const src = "import hmac\nif expected == sig:\n    pass\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    const fix = pythonReplaceBinaryEquality(parsed, mkFinding(2));
    expect(fix).not.toBeNull();
    expect(fix!.before).toBe("expected == sig");
    expect(fix!.after).toBe("hmac.compare_digest(str(expected).encode(), str(sig).encode())");
    expect(fix!.safety).toBe("safe");
    expect(fix!.importsToAdd).toBeUndefined();
  });

  it("emits importsToAdd when hmac is NOT imported", async () => {
    const src = "if expected == sig:\n    pass\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    const fix = pythonReplaceBinaryEquality(parsed, mkFinding(1));
    expect(fix).not.toBeNull();
    expect(fix!.importsToAdd).toEqual([{ module: "hmac" }]);
  });
});

describe("pythonReplaceBinaryEquality — names for hmac", () => {
  it.each([
    ["import hmac as h", "h.compare_digest(", undefined],
    ["from hmac import new, compare_digest", "compare_digest(", undefined],
    ["from hmac import compare_digest as cd", "hmac.compare_digest(", [{ module: "hmac" }]],
    ["from hmac import new", "hmac.compare_digest(", [{ module: "hmac" }]],
    ["def g():\n    import hmac", "hmac.compare_digest(", [{ module: "hmac" }]],
    ["from hmac import new\nhmac = new(k)", null, undefined],
  ])("%s", async (line, callee, importsToAdd) => {
    const src = `${line}\nif a == b: pass\n`;
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    const fix = pythonReplaceBinaryEquality(parsed, mkFinding(src.split("\n").length - 1));
    expect(fix?.after ?? null).toBe(callee && `${callee}str(a).encode(), str(b).encode())`);
    expect(fix?.importsToAdd).toEqual(importsToAdd);
  });
});

describe("pythonReplaceBinaryEquality — the rewritten code runs", () => {
  it.skipIf(spawnSync("python3", ["--version"]).status !== 0)(
    "refuses a missing or odd signature without raising",
    async () => {
      const src =
        '"""Docs."""\nfrom __future__ import annotations\nfrom hmac import new\ndef ok(a, b): return a == b\n';
      const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
      const fix = pythonReplaceBinaryEquality(parsed, mkFinding(4));
      const edits = [...insertImports(parsed, fix?.importsToAdd ?? []), ...(fix ? [fix] : [])];
      const out = applyEdits(
        src,
        edits.map((e) => ({ start: e.startByte, end: e.endByte, replacement: e.after })),
      );
      const run = `${out}\nprint([ok(s, "abcd") for s in ("abcd", "abcz", "ab", "abc\\u00e9", None)])`;
      expect(execFileSync("python3", ["-c", run], { encoding: "utf8" }).trim()).toBe(
        "[True, False, False, False, False]",
      );
    },
  );
});

describe("pythonReplaceBinaryEquality — negative cases", () => {
  it("returns null when the line holds two == comparisons", async () => {
    const src = "import hmac\nif method == 'POST' and a == b: pass\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    expect(pythonReplaceBinaryEquality(parsed, mkFinding(2))).toBeNull();
  });

  it("returns null for `!=` (v0.5 only supports ==)", async () => {
    const src = "if expected != sig:\n    pass\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    expect(pythonReplaceBinaryEquality(parsed, mkFinding(1))).toBeNull();
  });

  it("returns null when dialect is not tree-sitter-python", async () => {
    const src = "x = 1\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    const fake = { ...parsed, dialect: "babel" as const };
    expect(pythonReplaceBinaryEquality(fake, mkFinding(1))).toBeNull();
  });

  it("returns null when parse_error is non-null", async () => {
    const src = "def )(:\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    expect(parsed.parse_error).not.toBeNull();
    expect(pythonReplaceBinaryEquality(parsed, mkFinding(1))).toBeNull();
  });

  it("returns null when source already uses hmac.compare_digest on that line", async () => {
    const src = "hmac.compare_digest(a, b)\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    expect(pythonReplaceBinaryEquality(parsed, mkFinding(1))).toBeNull();
  });

  it("returns null when no comparison at finding.line", async () => {
    const src = "x = 1\n";
    const parsed = await parsePython({ file_path: "f.py", source_text: src }, pythonRuntime);
    expect(pythonReplaceBinaryEquality(parsed, mkFinding(1))).toBeNull();
  });
});
