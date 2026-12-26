// Pure: no fs / http / network / process / node:* (D-28).
//
// Phase 8.2 D-14 #1 (Python timing-unsafe-comparison codegen).
//
// Safety claim (D-11):
//   1. Local: YES (single comparison)
//   2. Semantic-preserving: YES. compare_digest raises TypeError on None (a missing header) and on
//      non-ASCII text, where `==` was just False, so both sides go through str().encode().
//   3. Strengthens security: YES (constant-time)
//   4. No new imports needed: NO — calls hmac by the name the file has for it, or emits
//      importsToAdd=[{module:"hmac"}]; declines when `hmac` means something else in the file
//   5. No type errors: YES (Python has no static type check by default)
//
// v0.5 conservative scope: only `==` operator. `!=` would require `not hmac.compare_digest(...)`
// which is a 2-byte INSERT in addition to the replacement — defer to v0.6+ per [[feedback_recommend_correct_not_cheap]].

import type { Finding, ParsedFile } from "@hookwarden/engine";
import type { FixEdit } from "@hookwarden/fix";
import type { Node as TsNode } from "web-tree-sitter";

const ROUTINE_ID = "python-replace-binary-equality";

export function pythonReplaceBinaryEquality(
  parsedFile: ParsedFile,
  finding: Finding,
): FixEdit | null {
  if (parsedFile.dialect !== "tree-sitter-python") return null;
  if (parsedFile.parse_error !== null) return null;
  if (parsedFile.raw_ast === null || parsedFile.raw_ast === undefined) return null;
  const lineSource = sliceLine(parsedFile.source_text, finding.location.line);
  if (lineSource.includes("compare_digest")) return null;
  const tree = parsedFile.raw_ast as { readonly rootNode: TsNode };
  const candidates = tree.rootNode
    .descendantsOfType("comparison_operator")
    .filter((n) => n?.startPosition.row === finding.location.line - 1)
    .filter((n) => n !== null && findOperatorChild(n)?.type === "==");
  // More than one: never guess which comparison is the signature check.
  const node = candidates[0];
  if (!node || candidates.length > 1 || node.childCount !== 3) return null;
  // Comparison node has children [left, operator, right]; operator must be `==`.
  const operatorChild = findOperatorChild(node);
  if (operatorChild === null || operatorChild.text !== "==") return null;
  const leftChild = node.child(0);
  const rightChild = node.child(node.childCount - 1);
  if (leftChild === null || rightChild === null) return null;
  const source = parsedFile.source_text;
  const before = source.slice(node.startIndex, node.endIndex);
  const leftSrc = source.slice(leftChild.startIndex, leftChild.endIndex);
  const rightSrc = source.slice(rightChild.startIndex, rightChild.endIndex);
  let callee = existingCompareDigest(tree.rootNode);
  let importsToAdd: FixEdit["importsToAdd"];
  if (callee === null) {
    if (isRebound(tree.rootNode, "hmac")) return null;
    callee = "hmac.compare_digest";
    importsToAdd = [{ module: "hmac" }];
  }
  const after = `${callee}(str(${leftSrc}).encode(), str(${rightSrc}).encode())`;
  return {
    ruleId: finding.rule_id,
    routineId: ROUTINE_ID,
    filePath: parsedFile.file_path,
    startByte: node.startIndex,
    endByte: node.endIndex,
    start: { line: node.startPosition.row + 1, col: node.startPosition.column + 1 },
    end: { line: node.endPosition.row + 1, col: node.endPosition.column + 1 },
    before,
    after,
    safety: "safe",
    ...(importsToAdd ? { importsToAdd } : {}),
  };
}

// How this file can already call compare_digest, or null. Module-level imports only.
function existingCompareDigest(root: TsNode): string | null {
  for (const stmt of root.namedChildren) {
    if (stmt?.type !== "import_statement" && stmt?.type !== "import_from_statement") continue;
    const from = stmt.childForFieldName("module_name");
    if (from !== null && from.text !== "hmac") continue;
    for (const name of stmt.childrenForFieldName("name")) {
      const source = name?.childForFieldName("name")?.text ?? name?.text;
      const local = name?.childForFieldName("alias")?.text ?? name?.text ?? "";
      if (source !== (from === null ? "hmac" : "compare_digest") || isRebound(root, local))
        continue;
      if (from === null) return `${local}.compare_digest`;
      if (local === "compare_digest") return local; // the scanner knows it only by this name
    }
  }
  return null;
}

// True when `name` is used other than as an import, `name.x`, `name(...)`, `x.name` or `f(name=...)`:
// an assignment or a parameter could hide the module.
function isRebound(root: TsNode, name: string): boolean {
  return root.descendantsOfType("identifier").some((n) => {
    if (n === null || n.text !== name) return false;
    const parent = n.parent;
    if (parent?.type === "keyword_argument") {
      return parent.childForFieldName("name")?.startIndex !== n.startIndex;
    }
    return !/^(?:attribute|call|dotted_name|aliased_import)$/.test(parent?.type ?? "");
  });
}

function findOperatorChild(node: TsNode): TsNode | null {
  // tree-sitter-python comparison_operator has the operator as a named or anonymous middle child.
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child === null) continue;
    if (child.type === "==" || child.type === "!=" || child.type === "is" || child.type === "in") {
      return child;
    }
  }
  return null;
}

function sliceLine(source: string, line: number): string {
  let currentLine = 1;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    if (currentLine === line) {
      const nl = source.indexOf("\n", i);
      return source.slice(start, nl === -1 ? source.length : nl);
    }
    if (source.charCodeAt(i) === 0x0a) {
      currentLine++;
      start = i + 1;
    }
  }
  return "";
}
