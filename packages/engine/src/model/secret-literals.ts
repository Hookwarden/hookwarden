// Hardcoded secrets a handler uses: literals in its own body, and literals in constants (or helpers)
// declared elsewhere in the same file that the handler refers to. One entry per literal, at the
// literal's own position.
//
// References are matched by name, without scopes. A name that happens to match still points at a
// real secret in the source, so the cost of a wrong match is a wrong "used by", never a false leak.

import type { File, Node } from "@babel/types";
import { walkBabelAst } from "../parsers/walk.js";
import type { SourceLocation } from "../types/finding.js";
import type { ParsedFile } from "../types/project-model.js";

export interface SecretLiteral {
  readonly prefix: string;
  readonly location: SourceLocation;
  readonly symbol: string | null; // the constant or function that holds it; null inside the handler
}

interface Declaration {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

interface TsNode {
  readonly type: string;
  readonly text: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly namedChildren: ReadonlyArray<TsNode>;
  childForFieldName(name: string): TsNode | null;
  descendantsOfType(types: ReadonlyArray<string>): ReadonlyArray<TsNode>;
}

export function findSecretLiterals(
  file: ParsedFile,
  handler: { readonly start: number; readonly end: number },
  prefixes: ReadonlyArray<string>,
): ReadonlyArray<SecretLiteral> {
  const text = file.source_text;
  const found: Array<{ prefix: string; start: number; end: number }> = [];
  for (const prefix of prefixes) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9_])${escaped}([\\w+/=.-]*)`, "g"))) {
      if (isPlaceholderSecret(m[1] ?? "")) continue;
      found.push({ prefix, start: m.index, end: m.index + m[0].length });
    }
  }
  if (found.length === 0) return [];
  const inHandler = (at: number): boolean => at >= handler.start && at < handler.end;
  const used = found.every((f) => inHandler(f.start))
    ? []
    : usedDeclarations(declarations(file), text, text.slice(handler.start, handler.end));
  const out: SecretLiteral[] = [];
  for (const f of found) {
    let symbol: string | null = null;
    if (!inHandler(f.start)) {
      const holder = used
        .filter((d) => f.start >= d.start && f.start < d.end)
        .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
      if (holder === undefined) continue;
      symbol = holder.name;
    }
    out.push({ prefix: f.prefix, symbol, location: locationOf(text, f.start, f.end) });
  }
  return out;
}

// Real secrets are random characters. `whsec_...`, `whsec_test_secret`, `whsec_xxx`, `whsec_123` and
// `whsec_YOUR_SECRET` are not, and neither is the bare prefix in `startsWith("whsec_")`.
export function isPlaceholderSecret(body: string): boolean {
  if (/your|placeholder|example|change.?me|replace/i.test(body)) return true;
  return body
    .split(/[^A-Za-z0-9]+/)
    .filter((t) => t !== "")
    .every((t) => /^(?:[a-z]{1,12}|\d{1,10}|(.)\1+)$/.test(t));
}

const names = (text: string): string[] =>
  (text.match(/[A-Za-z_$][\w$]*/g) ?? []).map((n) => n.replace(/^\$/, ""));

// Declarations the handler refers to, directly or through another one of them
// (handler → verify() → SECRET).
function usedDeclarations(
  all: ReadonlyArray<Declaration>,
  text: string,
  handlerText: string,
): ReadonlyArray<Declaration> {
  const seen = new Set(names(handlerText));
  const used = new Set<Declaration>();
  for (const name of seen) {
    // A Set visits the entries added while it is being read, so this walks the whole chain.
    for (const d of all) {
      if (d.name !== name || used.has(d)) continue;
      used.add(d);
      for (const n of names(text.slice(d.start, d.end))) seen.add(n);
    }
  }
  return [...used];
}

function declarations(file: ParsedFile): ReadonlyArray<Declaration> {
  if (file.raw_ast === null) return [];
  if (file.dialect === "babel") return babelDeclarations(file.raw_ast as File);
  const root = (file.raw_ast as { rootNode: TsNode }).rootNode;
  const out: Declaration[] = [];
  const add = (target: TsNode | null | undefined, node: TsNode): void => {
    // `$this->secret`, `self.SECRET`, `$secret` → the last name.
    const name = target ? names(target.text).at(-1) : undefined;
    if (name) out.push({ name, start: node.startIndex, end: node.endIndex });
  };
  // Python and PHP node types; a grammar without one of them simply has no such nodes.
  const types =
    file.dialect === "tree-sitter-python"
      ? ["assignment", "function_definition"]
      : file.dialect === "tree-sitter-php"
        ? [
            "assignment_expression",
            "const_element",
            "property_element",
            "function_definition",
            "method_declaration",
            "function_call_expression",
          ]
        : [];
  if (types.length === 0) return [];
  for (const node of root.descendantsOfType(types)) {
    if (node.type === "function_call_expression") {
      // define('SECRET', '…')
      if (node.childForFieldName("function")?.text.toLowerCase() !== "define") continue;
      add(node.childForFieldName("arguments")?.namedChildren[0], node);
    } else {
      add(
        node.childForFieldName("left") ?? node.childForFieldName("name") ?? node.namedChildren[0],
        node,
      );
    }
  }
  return out;
}

function babelDeclarations(ast: File): ReadonlyArray<Declaration> {
  const out: Declaration[] = [];
  const add = (target: Node | null | undefined, node: Node): void => {
    if (target?.type === "MemberExpression") add(target.property, node);
    else if (target?.type === "PrivateName") add(target.id, node);
    else if (target?.type === "Identifier") {
      out.push({
        name: target.name.replace(/^\$/, ""),
        start: node.start ?? 0,
        end: node.end ?? 0,
      });
    }
  };
  walkBabelAst(ast, (node) => {
    switch (node.type) {
      case "VariableDeclarator":
      case "FunctionDeclaration":
        add(node.id, node);
        break;
      case "AssignmentExpression":
        add(node.left, node);
        break;
      case "ClassProperty":
      case "ClassPrivateProperty":
      case "ClassMethod":
      case "ClassPrivateMethod":
        add(node.key, node);
        break;
    }
  });
  return out;
}

function locationOf(text: string, start: number, end: number): SourceLocation {
  const before = text.slice(0, start);
  const line = before.split("\n").length;
  const col = start - (before.lastIndexOf("\n") + 1) + 1;
  return { line, col, end_line: line, end_col: col + (end - start) };
}
