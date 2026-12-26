// Pure: no fs / http / network / process / node:* (D-28).
//
// Phase 8.2 D-14 #1 (JS/TS timing-unsafe-comparison codegen).
//
// Safety claim (D-11):
//   1. Local — single contiguous byte range within one expression: YES
//   2. Semantic-preserving for non-pathological inputs: YES. timingSafeEqual throws on different
//      lengths and Buffer.from(undefined) throws, where `===` was just false, so the rewrite goes
//      through String() and compares the lengths first. Each operand is still evaluated once
//      (`hmac.digest("hex")` throws the second time).
//   3. Strengthens security: YES (constant-time comparison closes the timing channel)
//   4. No new imports needed: NO — calls Node's crypto by the name the file has for it, or adds one.
//      Never relies on the global `crypto`: that is the web one, without timingSafeEqual.
//   5. No type errors: YES (String() accepts any operand; the parameters are inferred)

import type { Finding, ParsedFile } from "@hookwarden/engine";
import { type FixEdit, jsModuleKind } from "@hookwarden/fix";

interface BabelNodeLike {
  readonly type: string;
  readonly start?: number;
  readonly end?: number;
  readonly loc?: {
    readonly start: { readonly line: number; readonly column: number };
    readonly end: { readonly line: number; readonly column: number };
  };
  readonly operator?: string;
  readonly left?: BabelNodeLike;
  readonly right?: BabelNodeLike;
}

const RULE_OPERATORS: ReadonlySet<string> = new Set(["==", "==="]);
const ROUTINE_ID = "typescript-replace-binary-equality";

export function typescriptReplaceBinaryEquality(
  parsedFile: ParsedFile,
  finding: Finding,
): FixEdit | null {
  if (parsedFile.dialect !== "babel") return null;
  if (parsedFile.parse_error !== null) return null;
  if (parsedFile.raw_ast === null || parsedFile.raw_ast === undefined) return null;
  // The finding is anchored to the handler declaration, but the insecure comparison lives
  // somewhere in the handler body — usually several lines below the route. Search the
  // handler's full line span (location.line..end_line) rather than only the finding's line;
  // otherwise the common case (a multi-line handler) never gets fixed. When the span holds
  // more than one ==/=== comparison the target is ambiguous, so we decline — a safe fixer
  // never guesses which comparison is the signature check.
  const node = findSoleBinaryInHandler(parsedFile.raw_ast, finding.location.line);
  if (node === null) return null;
  // Defense in depth: if the comparison's own line already calls timingSafeEqual, skip.
  const lineSource = sliceLine(
    parsedFile.source_text,
    node.loc?.start.line ?? finding.location.line,
  );
  if (lineSource.includes("timingSafeEqual")) return null;
  if (!node.operator || !RULE_OPERATORS.has(node.operator)) return null;
  if (
    typeof node.start !== "number" ||
    typeof node.end !== "number" ||
    !node.left ||
    !node.right ||
    typeof node.left.start !== "number" ||
    typeof node.left.end !== "number" ||
    typeof node.right.start !== "number" ||
    typeof node.right.end !== "number"
  ) {
    return null;
  }
  const source = parsedFile.source_text;
  const before = source.slice(node.start, node.end);
  const leftSrc = source.slice(node.left.start, node.left.end);
  const rightSrc = source.slice(node.right.start, node.right.end);
  const names = collectNames(parsedFile.raw_ast);
  let callee = existingTimingSafeEqual(parsedFile.raw_ast, names);
  let importsToAdd: FixEdit["importsToAdd"];
  if (callee === null) {
    const name = ["crypto", "nodeCrypto"].find((n) => !names.used.has(n));
    if (name === undefined || jsModuleKind(parsedFile) === null) return null;
    callee = `${name}.timingSafeEqual`;
    importsToAdd = [{ specifier: "node:crypto", default_name: name }];
  }
  const after = `((a, b) => a.length === b.length && ${callee}(a, b))(Buffer.from(String(${leftSrc})), Buffer.from(String(${rightSrc})))`;
  return {
    ruleId: finding.rule_id,
    routineId: ROUTINE_ID,
    filePath: parsedFile.file_path,
    startByte: node.start,
    endByte: node.end,
    start: {
      line: node.loc?.start.line ?? finding.location.line,
      col: (node.loc?.start.column ?? 0) + 1,
    },
    end: {
      line: node.loc?.end.line ?? finding.location.line,
      col: (node.loc?.end.column ?? 0) + 1,
    },
    before,
    after,
    safety: "safe",
    ...(importsToAdd ? { importsToAdd } : {}),
  };
}

interface Names {
  readonly used: ReadonlySet<string>; // every identifier in the file
  readonly declared: ReadonlyMap<string, number>; // how many times a name is declared, in any scope
}

type AnyNode = { readonly type: string } & Readonly<Record<string, unknown>>;

function isNode(value: unknown): value is AnyNode {
  return typeof (value as { type?: unknown } | null | undefined)?.type === "string";
}

function childNodes(node: AnyNode): AnyNode[] {
  return Object.entries(node)
    .filter(([key]) => !/^(?:loc|extra|errors|tokens|.*[cC]omments)$/.test(key))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter(isNode);
}

function collectNames(root: unknown): Names {
  const used = new Set<string>();
  const declared = new Map<string, number>();
  const declare = (target: unknown): void => {
    if (!isNode(target)) return;
    if (target.type === "Identifier") {
      const name = target["name"] as string;
      declared.set(name, (declared.get(name) ?? 0) + 1);
    } else if (target.type === "ObjectProperty") declare(target["value"]);
    else if (target.type === "AssignmentPattern") declare(target["left"]);
    else if (target.type === "TSParameterProperty") declare(target["parameter"]);
    else if (/^(?:ObjectPattern|ArrayPattern|RestElement)$/.test(target.type)) {
      for (const child of childNodes(target)) declare(child);
    }
  };
  const stack = isNode(root) ? [root] : [];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.type === "Identifier") used.add(node["name"] as string);
    if (
      /^(?:VariableDeclarator|(?:Function|Class|TS\w+)(?:Declaration|Expression))$/.test(node.type)
    ) {
      declare(node["id"]);
    }
    if (/^Import\w*Specifier$/.test(node.type)) declare(node["local"]);
    if (node.type === "CatchClause") declare(node["param"]);
    if (Array.isArray(node["params"])) for (const param of node["params"]) declare(param);
    stack.push(...childNodes(node));
  }
  return { used, declared };
}

// How this file can already call Node's timingSafeEqual, or null. Only top-level bindings count, and
// only when nothing else in the file declares the same name: it could shadow the module.
function existingTimingSafeEqual(root: unknown, names: Names): string | null {
  const program = (root as { program?: { body?: unknown } }).program;
  const body = Array.isArray(program?.body) ? program.body.filter(isNode) : [];
  const pick = (whole: boolean, local: unknown): string | null => {
    const name = isNode(local) && local.type === "Identifier" ? (local["name"] as string) : "";
    if (names.declared.get(name) !== 1 || name === "a" || name === "b") return null;
    if (whole) return `${name}.timingSafeEqual`;
    return name === "timingSafeEqual" ? name : null; // the scanner knows it only by this name
  };
  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration" && stmt["importKind"] !== "type") {
      if (!isCryptoSpecifier(stmt["source"])) continue;
      for (const spec of stmt["specifiers"] as AnyNode[]) {
        if (spec["importKind"] === "type") continue;
        const found = pick(spec.type !== "ImportSpecifier", spec["local"]);
        const imported = spec["imported"] as { name?: string } | undefined;
        if (found !== null && (imported === undefined || imported.name === "timingSafeEqual")) {
          return found;
        }
      }
    }
    if (stmt.type !== "VariableDeclaration") continue;
    for (const { id, init } of stmt["declarations"] as { id: AnyNode; init?: AnyNode | null }[]) {
      if (init?.type !== "CallExpression") continue;
      if ((init["callee"] as { name?: string }).name !== "require") continue;
      if (!isCryptoSpecifier((init["arguments"] as unknown[])[0])) continue;
      const found =
        id.type === "ObjectPattern"
          ? (id["properties"] as AnyNode[])
              .filter(
                (p) => (p["key"] as { name?: string } | undefined)?.name === "timingSafeEqual",
              )
              .map((p) => pick(false, p["value"]))[0]
          : pick(true, id);
      if (found) return found;
    }
  }
  return null;
}

function isCryptoSpecifier(node: unknown): boolean {
  const value = isNode(node) ? node["value"] : undefined;
  return value === "crypto" || value === "node:crypto";
}

// The finding's location is a single point (the handler declaration line), not a span, so we
// first derive the handler's extent: the largest end-line among AST nodes that *start* on the
// finding line — i.e. the enclosing `app.post(...)` statement, which spans the whole handler.
// We then collect every ==/=== BinaryExpression starting within [findingLine, handlerEndLine]
// and return the sole match. Zero or many ⇒ null: a safe fixer never guesses which comparison
// is the signature check.
function findSoleBinaryInHandler(root: unknown, findingLine: number): BabelNodeLike | null {
  if (root === null || root === undefined || typeof root !== "object") return null;

  let handlerEndLine = findingLine;
  const binaries: BabelNodeLike[] = [];
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || node === undefined) continue;
    if (typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }
    const n = node as BabelNodeLike & Record<string, unknown>;
    const startLine = n.loc?.start.line;
    const endLine = n.loc?.end.line;
    if (startLine === findingLine && typeof endLine === "number" && endLine > handlerEndLine) {
      handlerEndLine = endLine;
    }
    if (
      n.type === "BinaryExpression" &&
      typeof n.operator === "string" &&
      RULE_OPERATORS.has(n.operator) &&
      typeof startLine === "number"
    ) {
      binaries.push(n);
    }
    for (const key of Object.keys(n)) {
      if (
        key === "loc" ||
        key === "extra" ||
        key === "leadingComments" ||
        key === "trailingComments"
      ) {
        continue;
      }
      const child = n[key];
      if (child !== null && typeof child === "object") stack.push(child);
    }
  }

  const inHandler = binaries.filter((b) => {
    const line = b.loc?.start.line ?? -1;
    return line >= findingLine && line <= handlerEndLine;
  });
  return inHandler.length === 1 ? (inHandler[0] ?? null) : null;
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
