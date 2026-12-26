// JS/TS parser adapter (ENGINE-01). Calls @babel/parser, normalizes the result into ParsedFile.
// Engine-pure: NO fs / http / net / process — caller hands us source_text.
// D-27 all-or-nothing: any parse error short-circuits to a ParseErrorRecord with empty imports.
// Plugin set is permissive per phase-2 Claude's Discretion; Phase 6 will tighten against the 200+ corpus.

import { type ParserPlugin, parse } from "@babel/parser";
import type { File, ImportDeclaration, Node } from "@babel/types";
import type { ImportEdge, ParsedFile, ParseErrorRecord } from "../types/project-model.js";
import { walkBabelAst } from "./walk.js";

export interface ParseJsTsInput {
  readonly file_path: string; // repo-relative
  readonly source_text: string;
  // ENGINE auto-selects plugins by extension; caller may force a hint.
  readonly hint?: "ts" | "tsx" | "js" | "jsx";
}

const TS_FAMILY: ReadonlyArray<ParserPlugin> = ["typescript", "decorators-legacy"];

const JS_FAMILY: ReadonlyArray<ParserPlugin> = ["decorators-legacy"];

const JSX_FAMILY: ReadonlyArray<ParserPlugin> = ["jsx"];

function pluginsFor(hint: ParseJsTsInput["hint"], filePath: string): ReadonlyArray<ParserPlugin> {
  const ext = (hint ?? filePath.split(".").pop() ?? "").toLowerCase();
  const isTs = ext === "ts" || ext === "tsx";
  // Enable JSX for .jsx/.tsx (explicit) AND for .js/.mjs/.cjs (Next.js convention:
  // pages/_app.js + pages/_document.js contain JSX in .js by framework default).
  // Per Babel docs, the `jsx` plugin does not change parsing of non-JSX code, so
  // enabling it for all JS-family extensions is safe. NOT enabled for plain .ts
  // because it would conflict with angle-bracket type assertions like `<Type>(expr)`
  // — TypeScript itself requires the explicit .tsx extension to enable JSX.
  const isExplicitJsx = ext === "tsx" || ext === "jsx";
  const isJsFamily = ext === "js" || ext === "mjs" || ext === "cjs";
  const enableJsx = isExplicitJsx || (!isTs && isJsFamily);
  const out: ParserPlugin[] = isTs ? [...TS_FAMILY] : [...JS_FAMILY];
  if (enableJsx) out.push(...JSX_FAMILY);
  return out;
}

function languageFor(hint: ParseJsTsInput["hint"], filePath: string): "javascript" | "typescript" {
  const ext = (hint ?? filePath.split(".").pop() ?? "").toLowerCase();
  return ext === "ts" || ext === "tsx" ? "typescript" : "javascript";
}

export async function parseJsTs(input: ParseJsTsInput): Promise<ParsedFile> {
  const { file_path, source_text } = input;
  const plugins = pluginsFor(input.hint, file_path);
  const language = languageFor(input.hint, file_path);
  let ast: File | null = null;
  let parseError: ParseErrorRecord | null = null;
  try {
    // Cast: @babel/parser ≥7.29.9 types the result against its own bundled @babel/types,
    // which no longer unifies with ours; the runtime shape is the same File node.
    ast = parse(source_text, {
      sourceType: "module",
      plugins: plugins as ParserPlugin[],
      errorRecovery: false, // D-27: we want the throw, not a partial tree
      tokens: false,
      ranges: false,
      attachComment: false,
      allowReturnOutsideFunction: false,
    }) as unknown as File;
  } catch (err) {
    // Babel's SyntaxError carries .loc = { line, column } (1-indexed line, 0-indexed column).
    const e = err as { message?: string; loc?: { line?: number; column?: number } } | undefined;
    parseError = {
      message: e?.message ?? "babel parse error",
      location: { line: e?.loc?.line ?? 1, col: (e?.loc?.column ?? 0) + 1 },
      source: "babel",
    };
  }
  // D-27: when parse_error is set, downstream rules MUST NOT inspect raw_ast — return empty imports.
  const imports: ReadonlyArray<ImportEdge> =
    ast === null ? [] : extractImports(ast, file_path, source_text);
  return {
    file_path,
    language,
    dialect: "babel",
    source_text,
    raw_ast: ast,
    imports,
    parse_error: parseError,
  };
}

function extractImports(
  ast: File,
  fromFile: string,
  sourceText: string,
): ReadonlyArray<ImportEdge> {
  const out: ImportEdge[] = [];
  for (const stmt of ast.program.body) {
    // ES module imports: import { a, b as c } from 'x'; import d from 'x'; import * as ns from 'x';
    if (stmt.type === "ImportDeclaration") {
      out.push(toImportEdge(stmt, fromFile));
      continue;
    }
    // CJS interop, top level: const x = require('y'); const { a, b: c } = require('y');
    // const x = require('y').a;
    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations) {
        const edge = requireEdge(decl, fromFile);
        if (edge) out.push(edge);
      }
    }
  }
  if (sourceText.includes("require(")) out.push(...nestedRequires(ast, out, fromFile));
  return out;
}

type ImportedName = ImportEdge["imported_names"][number];

/** Module name of a `require('y')` call, or null for anything else. */
export function requiredModule(node: Node | null | undefined): string | null {
  if (node?.type !== "CallExpression") return null;
  if (node.callee.type !== "Identifier" || node.callee.name !== "require") return null;
  const arg = node.arguments[0];
  return arg?.type === "StringLiteral" ? arg.value : null;
}

/** `require('y').a` → { module: "y", member: "a" }; `require('y')` → member null. */
function requireTarget(
  node: Node | null | undefined,
): { readonly module: string; readonly member: string | null } | null {
  const whole = requiredModule(node);
  if (whole !== null) return { module: whole, member: null };
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const module = requiredModule(node.object);
  return module !== null && node.property.type === "Identifier"
    ? { module, member: node.property.name }
    : null;
}

function requireEdge(
  decl: { readonly id: Node; readonly init?: Node | null | undefined },
  fromFile: string,
): ImportEdge | null {
  const target = requireTarget(decl.init);
  if (target === null) return null;
  const names: ImportedName[] = [];
  if (decl.id.type === "Identifier") {
    names.push({ local: decl.id.name, source: target.member ?? "default" });
  } else if (decl.id.type === "ObjectPattern" && target.member === null) {
    for (const prop of decl.id.properties) {
      if (prop.type !== "ObjectProperty" || prop.computed) continue;
      const source =
        prop.key.type === "Identifier"
          ? prop.key.name
          : prop.key.type === "StringLiteral"
            ? prop.key.value
            : null;
      const bound = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
      if (source !== null && bound.type === "Identifier") names.push({ local: bound.name, source });
    }
  }
  return {
    from_file: fromFile,
    to_module: target.module,
    imported_names: names,
    is_default: decl.id.type === "Identifier" && target.member === null,
  };
}

// require() below the top level: `const { verify } = require('./x')` inside a function, and
// `require('./x').verify(req)`. Import edges have no scope, so a name counts only when nothing else
// in the file uses it — two functions that each load a different `run` must not be mixed up.
function nestedRequires(
  ast: File,
  topLevel: ReadonlyArray<ImportEdge>,
  fromFile: string,
): ReadonlyArray<ImportEdge> {
  const uses = new Map<string, number>();
  const use = (name: string): void => {
    uses.set(name, (uses.get(name) ?? 0) + 1);
  };
  for (const edge of topLevel) for (const n of edge.imported_names) use(n.local);
  const topDecls = new Set<Node>(
    ast.program.body.flatMap((s) => (s.type === "VariableDeclaration" ? s.declarations : [])),
  );
  const found: ImportEdge[] = [];
  walkBabelAst(ast, (node) => {
    if (node.type === "FunctionDeclaration" && node.id) use(node.id.name);
    if (node.type === "VariableDeclarator") {
      const edge = requireEdge(node, fromFile);
      if (edge === null) {
        if (node.id.type === "Identifier") use(node.id.name);
      } else if (!topDecls.has(node)) {
        for (const n of edge.imported_names) use(n.local);
        found.push(edge);
      }
    }
    if (node.type === "CallExpression") {
      const target = requireTarget(node.callee);
      if (target === null || target.member === null) return;
      use(target.member);
      found.push({
        from_file: fromFile,
        to_module: target.module,
        imported_names: [{ local: target.member, source: target.member }],
        is_default: false,
      });
    }
  });
  return found.map((edge) => ({
    ...edge,
    imported_names: edge.imported_names.filter((n) => uses.get(n.local) === 1),
  }));
}

function toImportEdge(node: ImportDeclaration, fromFile: string): ImportEdge {
  const toModule = node.source.value;
  const names: Array<{ local: string; source: string }> = [];
  let isDefault = false;
  for (const spec of node.specifiers) {
    if (spec.type === "ImportDefaultSpecifier") {
      isDefault = true;
      names.push({ local: spec.local.name, source: "default" });
    } else if (spec.type === "ImportSpecifier") {
      const importedName =
        spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
      names.push({ local: spec.local.name, source: importedName });
    } else if (spec.type === "ImportNamespaceSpecifier") {
      names.push({ local: spec.local.name, source: "*" });
    }
  }
  return { from_file: fromFile, to_module: toModule, imported_names: names, is_default: isDefault };
}

// Re-export for narrow downstream use (e.g. evaluator dispatching on AST node kind).
export type BabelFile = File;
export type BabelNode = Node;
