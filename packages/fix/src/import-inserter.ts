// Phase 8.2 D-11 condition 4: atomic import insertion.
//
// Walks the parsedFile.imports list to find an idempotent insertion point.
// Returns null when the import is already present.
//
// Pure: no fs / http / network / process / node:* (D-28).

import type { ParsedFile } from "@hookwarden/engine";
import type { FixEdit, ImportToAdd } from "./index.js";

const IMPORT_INSERTER_RULE_ID = "@import-inserter";

export function insertImports(
  parsedFile: ParsedFile,
  imports: ReadonlyArray<ImportToAdd>,
): ReadonlyArray<FixEdit> {
  // One edit per distinct import: two fixes in a file may ask for the same one, and two different
  // ones may land on the same spot.
  const out = new Map<string, FixEdit>();
  for (const imp of imports) {
    const edit = insertSingleImport(parsedFile, imp);
    if (edit === null) continue;
    const key = `${edit.startByte}:${edit.endByte}`;
    const same = out.get(key);
    if (same === undefined) out.set(key, edit);
    else if (!same.after.includes(edit.after)) {
      out.set(key, { ...same, after: same.after + edit.after });
    }
  }
  return [...out.values()];
}

function insertSingleImport(parsedFile: ParsedFile, imp: ImportToAdd): FixEdit | null {
  if (parsedFile.dialect === "babel") {
    return insertJsImport(parsedFile, imp);
  }
  if (parsedFile.dialect === "tree-sitter-python") {
    return insertPythonImport(parsedFile, imp);
  }
  if (parsedFile.dialect === "tree-sitter-go") {
    return insertGoImport(parsedFile, imp);
  }
  // PHP — v0.5 codegens don't need imports (hash_equals, getenv are core).
  return null;
}

// Phase 27 (FIX-GO-01): insert a Go stdlib import (e.g. crypto/hmac). Idempotent. The common Go
// idiom is a grouped block `import (\n\t"a"\n\t"b"\n)` — insert a new `\t"<module>"` line right
// after the opening `(`. Fall back to a fresh `import "<module>"` line after the `package` clause.
// In practice this is nearly unreachable for the timing fixer: a handler computing an HMAC already
// imports crypto/hmac (it called hmac.New), so goReplaceBinaryEquality emits no importsToAdd.
function insertGoImport(parsedFile: ParsedFile, imp: ImportToAdd): FixEdit | null {
  if (imp.module === undefined) return null;
  if (imp.remove === true) return removeGoImport(parsedFile, imp.module);
  for (const edge of parsedFile.imports) {
    if (edge.to_module === imp.module) return null; // already imported — idempotent
  }
  const source = parsedFile.source_text;

  // Grouped import block: insert after `import (` + its newline.
  const grouped = source.match(/\bimport\s*\(\s*\n/);
  if (grouped?.index !== undefined) {
    const insertionByte = grouped.index + grouped[0].length;
    return buildEdit(parsedFile, insertionByte, `\t"${imp.module}"\n`);
  }

  // Otherwise insert a fresh import line after the `package <name>` clause.
  const pkg = source.match(/^package\s+\w+[^\n]*\n/m);
  if (pkg?.index !== undefined) {
    const insertionByte = pkg.index + pkg[0].length;
    return buildEdit(parsedFile, insertionByte, `\nimport "${imp.module}"\n`);
  }
  return null;
}

function removeGoImport(parsedFile: ParsedFile, module: string): FixEdit | null {
  const quoted = `"${module.replace(/[/.]/g, "\\$&")}"`;
  const line = new RegExp(`^[ \\t]*(?:import[ \\t]+)?${quoted}[ \\t]*(?://[^\\n]*)?\\n`, "m");
  const found = parsedFile.source_text.match(line);
  if (found?.index === undefined) return null;
  const edit = buildEdit(parsedFile, found.index, "");
  return { ...edit, endByte: found.index + found[0].length, before: found[0] };
}

// Whether to write `import` or `require`. Null when the file gives no sign of either: the wrong one
// would stop the file from loading.
export function jsModuleKind(parsedFile: ParsedFile): "esm" | "commonjs" | null {
  const body = (parsedFile.raw_ast as { program?: { body?: { type: string }[] } } | null)?.program
    ?.body;
  if (body?.some((s) => /^(?:Import|Export)\w*Declaration$/.test(s.type))) return "esm";
  if (/\.m[jt]s$/.test(parsedFile.file_path)) return "esm";
  if (/\.c[jt]s$/.test(parsedFile.file_path)) return "commonjs";
  return /\brequire\s*\(|\bexports\b/.test(parsedFile.source_text) ? "commonjs" : null;
}

function insertJsImport(parsedFile: ParsedFile, imp: ImportToAdd): FixEdit | null {
  if (imp.specifier === undefined || imp.default_name === undefined) return null;
  // Idempotence check.
  for (const edge of parsedFile.imports) {
    if (edge.to_module !== imp.specifier) continue;
    const hasName = edge.imported_names.some(
      (n) => n.local === imp.default_name && (n.source === "default" || n.source === "*"),
    );
    if (hasName) return null;
  }
  // `* as`, because a default import of a Node module is undefined in TypeScript projects without
  // esModuleInterop.
  const after =
    jsModuleKind(parsedFile) === "commonjs"
      ? `const ${imp.default_name} = require("${imp.specifier}");\n`
      : `import * as ${imp.default_name} from "${imp.specifier}";\n`;
  const at = findJsInsertionByte(parsedFile);
  const midLine = at > 0 && parsedFile.source_text[at - 1] !== "\n";
  return buildEdit(parsedFile, at, midLine ? `\n${after}` : after);
}

function insertPythonImport(parsedFile: ParsedFile, imp: ImportToAdd): FixEdit | null {
  if (imp.module === undefined) return null;
  // No check for an existing import: it may sit inside another function, and a repeat is harmless.
  return buildEdit(parsedFile, findPythonInsertionByte(parsedFile), `import ${imp.module}\n`);
}

function findJsInsertionByte(parsedFile: ParsedFile): number {
  // After the shebang and the directives ("use strict", "use server"), which only work when first.
  const source = parsedFile.source_text;
  const program = (parsedFile.raw_ast as { program?: { directives?: { end?: number }[] } } | null)
    ?.program;
  const directiveEnd = program?.directives?.at(-1)?.end;
  if (directiveEnd === undefined && !source.startsWith("#!")) return 0;
  const nl = source.indexOf("\n", directiveEnd ?? 0);
  // Code after the directive on the same line: insert right behind the directive instead.
  if (directiveEnd !== undefined && source.slice(directiveEnd, nl === -1 ? undefined : nl).trim()) {
    return directiveEnd;
  }
  return nl === -1 ? source.length : nl + 1;
}

function findPythonInsertionByte(parsedFile: ParsedFile): number {
  // After what must stay first: the leading comments (shebang, coding), the docstring and the
  // `from __future__` imports.
  const root = (parsedFile.raw_ast as { rootNode?: PyNode } | null)?.rootNode;
  let end = -1;
  for (const node of root?.namedChildren ?? []) {
    const kind = node?.type === "expression_statement" ? node.namedChildren[0]?.type : node?.type;
    if (node === null || !/^(?:comment|string|future_import_statement)$/.test(kind ?? "")) break;
    end = node.endIndex;
  }
  if (end === -1) return 0;
  const nl = parsedFile.source_text.indexOf("\n", end);
  return nl === -1 ? parsedFile.source_text.length : nl + 1;
}

interface PyNode {
  readonly type: string;
  readonly endIndex: number;
  readonly namedChildren: ReadonlyArray<PyNode | null>;
}

function buildEdit(parsedFile: ParsedFile, insertionByte: number, after: string): FixEdit {
  return {
    ruleId: IMPORT_INSERTER_RULE_ID,
    routineId: IMPORT_INSERTER_RULE_ID,
    filePath: parsedFile.file_path,
    startByte: insertionByte,
    endByte: insertionByte,
    start: { line: 1, col: 1 },
    end: { line: 1, col: 1 },
    before: "",
    after,
    safety: "safe",
  };
}
