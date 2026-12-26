// `hookwarden fix [path]` subcommand. Phase 8.2 D-16 + D-17 + D-22.
//
// Wraps @hookwarden/fix's applyFixes/dryRunFixes. Dry-run is the default;
// --write opt-in mutates files via the atomic-staging path. --format json
// forces dry-run (D-17).

import { promises as fs, statSync } from "node:fs";
import * as path from "node:path";
import {
  type Finding,
  type GoRuntime,
  initGoRuntime,
  initPhpRuntime,
  initPythonRuntime,
  type ParsedFile,
  type PhpRuntime,
  type PythonRuntime,
  parseGo,
  parseJsTs,
  parsePhp,
  parsePython,
} from "@hookwarden/engine";
import {
  applyFixes,
  dryRunFixes,
  type FixEdit,
  FixModeNonTtyRejectedError,
  type FixOptions,
  type FixResult,
} from "@hookwarden/fix";
import {
  commitStaging,
  createStagingRun,
  ensureGitignoreEntry,
  stageFile,
} from "@hookwarden/fix/staging";
import { ALL_CODEGEN_ROUTINES } from "@hookwarden/rules";
import { defineCommand } from "citty";
import { ConfigError, loadConfigFromCwd } from "../config/loader.js";
import { type ResolvedConfig, resolveConfig } from "../config/precedence.js";
import { type RunScanInput, runScan } from "../pipeline.js";
import { shouldUseAnsi } from "../walker/tty.js";
import { loadGoWasmBytes, loadPhpWasmBytes, loadPythonWasmBytes } from "../wasm/loader.js";

export interface FixArgs {
  readonly path?: string;
  readonly write?: boolean;
  readonly mode?: string;
  readonly only?: string;
  readonly format?: string;
  readonly "accept-unsafe"?: boolean;
  readonly "no-color"?: boolean;
  readonly "rules-dir"?: string;
}

const VALID_FIX_MODE: ReadonlySet<string> = new Set(["safe", "all", "manual-only-explain"]);
const VALID_FIX_FORMAT: ReadonlySet<string> = new Set(["text", "json"]);

export async function runFixCommand(args: FixArgs): Promise<number> {
  // Step 0 — value validation (D-17 + D-12).
  if (args.mode !== undefined && !VALID_FIX_MODE.has(args.mode)) {
    process.stderr.write(
      `error: --mode must be one of safe|all|manual-only-explain (got "${args.mode}")\n`,
    );
    return 3;
  }
  if (args.format !== undefined && !VALID_FIX_FORMAT.has(args.format)) {
    process.stderr.write(`error: --format must be one of text|json (got "${args.format}")\n`);
    return 3;
  }
  const mode = (args.mode ?? "safe") as FixOptions["mode"];
  const format = (args.format ?? "text") as "text" | "json";
  // D-17: --format json forces dry-run; emit a stderr warning if --write was also passed.
  const dryRun = args.write !== true || format === "json";
  if (args.write === true && format === "json") {
    process.stderr.write("warning: --format json forces dry-run; --write is ignored (D-17)\n");
  }
  const noColor = args["no-color"] === true;
  const useAnsi = noColor ? false : shouldUseAnsi(process.stdout);
  const isTty = process.stdout.isTTY === true && process.env["HOOKWARDEN_NO_TTY"] !== "1";

  const plan = await planFixes({
    path: args.path,
    rulesDir: args["rules-dir"],
    options: {
      mode,
      write: !dryRun,
      isTty,
      ...(args["accept-unsafe"] !== undefined ? { acceptUnsafe: args["accept-unsafe"] } : {}),
      ...(args.only !== undefined ? { only: args.only.split(",").map((s) => s.trim()) } : {}),
      format,
    },
  });
  if ("error" in plan) {
    process.stderr.write(`error: ${plan.error}\n`);
    return plan.code;
  }
  const { result } = plan;

  // Step 5 — Conflict detection short-circuit.
  if (result.suggestion !== null) {
    process.stderr.write(result.suggestion);
    return 3;
  }

  // Step 6 — Apply via atomic staging when --write.
  const written = !dryRun && result.fixes.length > 0 ? await writeFixes(plan, result.fixes) : null;

  // Step 7 — Render output.
  if (format === "json") {
    process.stdout.write(`${JSON.stringify(buildJsonSchema(result), null, 2)}\n`);
  } else {
    renderTextResult(result, useAnsi);
  }
  if (written !== null && written.refused.length > 0) {
    for (const r of written.refused) process.stderr.write(`error: ${describeRefusal(r)}\n`);
    process.stderr.write(`The refused rewrite is kept in ${written.stagingDir} for inspection.\n`);
    return 1;
  }

  return 0;
}

export interface PlanFixesInput {
  readonly path?: string | undefined;
  readonly rulesDir?: string | undefined;
  readonly options: FixOptions;
}

export interface FixPlan {
  readonly result: FixResult;
  readonly cwd: string;
  readonly scanInput: RunScanInput; // the scan the plan is based on, and what it found
  readonly findings: ReadonlyArray<Finding>;
}

export type PlanFixesOutput = FixPlan | { readonly error: string; readonly code: 2 | 3 };

/**
 * Steps 1–4 of `hookwarden fix`: resolve config, scan, re-parse the touched files,
 * and compute the edits (dry-run or apply-mode). Shared with `hookwarden ui`.
 * Never writes to disk — pair with writeFixes().
 */
export async function planFixes(input: PlanFixesInput): Promise<PlanFixesOutput> {
  // Step 1 — Config + scan target.
  // `fix path/to/handler.js` is valid: scan the file directly, but resolve config, the touched
  // files (whose paths are reported relative to the scanned directory), and the staging dir
  // against the file's PARENT directory. Using the file path itself as the base made
  // path.join() produce bogus paths, so the codegen never re-parsed the file → "0 fixable
  // findings" on any single-file invocation.
  const rootPath = path.resolve(input.path ?? ".");
  let isDir = false;
  try {
    isDir = statSync(rootPath).isDirectory();
  } catch {
    // Path doesn't exist — the scan step reports it; don't crash here.
  }
  const cwd = isDir ? rootPath : path.dirname(rootPath);
  let resolvedConfig: ResolvedConfig;
  try {
    const configResult = await loadConfigFromCwd({ cwd, disabled: false });
    resolvedConfig = resolveConfig(
      input.rulesDir !== undefined ? { rules_dir: input.rulesDir } : {},
      process.env,
      configResult.config,
    );
  } catch (e) {
    if (e instanceof ConfigError) return { error: e.message, code: 3 };
    throw e;
  }

  // Step 2 — Initial scan.
  const scanInput: RunScanInput = {
    rootPath,
    resolvedConfig,
    diffOnly: false,
    diffBase: null,
    baselineWrite: false,
    verbose: false,
  };
  const scanOutput = await runScan(scanInput);
  if (scanOutput.engineError !== null) return { error: scanOutput.engineError.message, code: 2 };

  // Step 3 — Re-parse the touched files so the codegen routines can run.
  const touchedFiles = uniqueFilePaths(scanOutput.result.findings);
  const parsedFiles = await parseFilesByPath(cwd, touchedFiles);

  // Step 4 — Invoke the orchestrator.
  const context = {
    parsedFiles,
    codegenRegistry: ALL_CODEGEN_ROUTINES,
  };
  try {
    const result = input.options.write
      ? await applyFixes(scanOutput.result, scanOutput.ruleSet, input.options, context)
      : await dryRunFixes(scanOutput.result, scanOutput.ruleSet, input.options, context);
    return { result, cwd, scanInput, findings: scanOutput.result.findings };
  } catch (e) {
    if (e instanceof FixModeNonTtyRejectedError) {
      // D-12 verbatim user-visible message — lives in the CLI handler only.
      return { error: "--mode all in non-TTY requires --accept-unsafe (D-12)", code: 3 };
    }
    return { error: (e as Error).message, code: 2 };
  }
}

export interface RefusedFix {
  readonly filePath: string;
  readonly reason: string;
}

export interface WriteFixesOutput {
  readonly refused: ReadonlyArray<RefusedFix>;
  readonly stagingDir: string | null; // kept only when something was refused
}

export function describeRefusal(r: RefusedFix): string {
  return `${r.filePath}: ${r.reason}. The file was not changed.`;
}

/**
 * Step 6 of `hookwarden fix`: stage the edits, re-scan the project with the staged copies in place
 * of the originals, and rename only the copies that pass. Every other original stays untouched.
 */
export async function writeFixes(
  plan: FixPlan,
  fixes: ReadonlyArray<FixEdit>,
): Promise<WriteFixesOutput> {
  const { cwd } = plan;
  await ensureGitignoreEntry(cwd);
  const run = await createStagingRun(cwd);
  // Group edits by file, build the post-edit source per file, then stage.
  const editsByFile = new Map<string, FixEdit[]>();
  for (const edit of fixes) {
    const list = editsByFile.get(edit.filePath) ?? [];
    list.push(edit);
    editsByFile.set(edit.filePath, list);
  }
  for (const [filePath, edits] of editsByFile) {
    const original = await fs.readFile(path.join(cwd, filePath), "utf-8");
    const next = applyEditsInPlace(original, edits);
    await stageFile(run, filePath, next);
  }

  // Drop the files that fail and scan the rest again, because they were checked together.
  const refused: RefusedFix[] = [];
  let staged = run.stagedFiles;
  while (staged.length > 0) {
    const after = await runScan({
      ...plan.scanInput,
      readFrom: new Map(staged.map((f) => [f.from, f.staged])),
    });
    if (after.engineError !== null) throw after.engineError;
    const kept = new Set(staged.map((f) => f.rel));
    const edits = fixes.filter((f) => kept.has(f.filePath));
    const failed = findRegressions(plan.findings, after.result.findings, edits);
    if (failed.size === 0) break;
    // A problem in a file that was not edited cannot be pinned on one edit: keep none of them.
    const elsewhere = [...failed].find(([file]) => !kept.has(file));
    for (const rel of kept) {
      const reason = failed.get(rel) ?? (elsewhere && `${elsewhere[1]} (in ${elsewhere[0]})`);
      if (reason !== undefined) refused.push({ filePath: rel, reason });
    }
    const out = new Set(refused.map((r) => r.filePath));
    staged = staged.filter((f) => !out.has(f.rel));
  }
  await commitStaging({ ...run, stagedFiles: staged }, { keepStagingDir: refused.length > 0 });
  return { refused, stagingDir: refused.length > 0 ? run.stagingDir : null };
}

// File → what is wrong with it after the edits. Each edit must remove one finding of its rule, and
// no rule may report more than before. Findings are counted per file and rule: an edit moves lines
// and can change fingerprints. `verified` findings are good news, not problems.
function findRegressions(
  before: ReadonlyArray<Finding>,
  after: ReadonlyArray<Finding>,
  edits: ReadonlyArray<FixEdit>,
): Map<string, string> {
  const key = (file: string, rule: string): string => JSON.stringify([file, rule]);
  const allowed = new Map<string, number>();
  const add = (k: string, n: number): void => void allowed.set(k, (allowed.get(k) ?? 0) + n);
  for (const f of before) if (f.state !== "verified") add(key(f.file_path, f.rule_id), 1);
  const edited = new Set<string>();
  for (const e of edits) {
    const k = key(e.filePath, e.ruleId);
    edited.add(k);
    if (allowed.has(k)) add(k, -1);
  }
  const out = new Map<string, string>();
  for (const f of after) {
    if (f.state === "verified") continue;
    const k = key(f.file_path, f.rule_id);
    add(k, -1);
    if ((allowed.get(k) ?? 0) >= 0 || out.has(f.file_path)) continue;
    out.set(
      f.file_path,
      f.rule_id === "engine/parse-error"
        ? "the fixed file no longer parses"
        : edited.has(k)
          ? `after the fix, ${f.rule_id} is still there`
          : `the fix causes a new finding: ${f.rule_id}`,
    );
  }
  return out;
}

function uniqueFilePaths(findings: ReadonlyArray<{ readonly file_path: string }>): string[] {
  return [...new Set(findings.map((f) => f.file_path))];
}

async function parseFilesByPath(
  cwd: string,
  files: ReadonlyArray<string>,
): Promise<Readonly<Record<string, ParsedFile>>> {
  const out: Record<string, ParsedFile> = {};
  let pyRuntime: PythonRuntime | null = null;
  let phpRuntime: PhpRuntime | null = null;
  let goRuntime: GoRuntime | null = null;
  const ext = (f: string) => f.slice(f.lastIndexOf(".")).toLowerCase();
  const needPython = files.some((f) => ext(f) === ".py" || ext(f) === ".pyi");
  const needPhp = files.some((f) => ext(f) === ".php");
  const needGo = files.some((f) => ext(f) === ".go");
  if (needPython) {
    const bytes = await loadPythonWasmBytes();
    if (bytes !== null) pyRuntime = await initPythonRuntime({ wasmBytes: bytes });
  }
  if (needPhp) {
    const bytes = await loadPhpWasmBytes();
    if (bytes !== null) phpRuntime = await initPhpRuntime({ wasmBytes: bytes });
  }
  if (needGo) {
    const bytes = await loadGoWasmBytes();
    if (bytes !== null) goRuntime = await initGoRuntime({ wasmBytes: bytes });
  }
  for (const rel of files) {
    const abs = path.join(cwd, rel);
    let source: string;
    try {
      source = await fs.readFile(abs, "utf-8");
    } catch {
      continue;
    }
    const e = ext(rel);
    if (e === ".py" || e === ".pyi") {
      if (pyRuntime === null) continue;
      out[rel] = await parsePython({ file_path: rel, source_text: source }, pyRuntime);
    } else if (e === ".php") {
      if (phpRuntime === null) continue;
      out[rel] = await parsePhp({ file_path: rel, source_text: source }, phpRuntime);
    } else if (e === ".go") {
      if (goRuntime === null) continue;
      out[rel] = await parseGo({ file_path: rel, source_text: source }, goRuntime);
    } else {
      out[rel] = await parseJsTs({ file_path: rel, source_text: source });
    }
  }
  return out;
}

function applyEditsInPlace(
  source: string,
  edits: Array<{ startByte: number; endByte: number; after: string }>,
): string {
  const sorted = [...edits].sort((a, b) => b.startByte - a.startByte);
  let result = source;
  for (const e of sorted) {
    result = result.slice(0, e.startByte) + e.after + result.slice(e.endByte);
  }
  return result;
}

function buildJsonSchema(result: FixResult): unknown {
  return {
    version: "1.0",
    schema_url: "https://hookwarden.dev/schemas/fix-output.v1.json",
    fixes: result.fixes.map((f) => ({
      rule_id: f.ruleId,
      safety: f.safety,
      file: f.filePath,
      range: { start: f.start, end: f.end },
      before: f.before,
      after: f.after,
      applied: false,
    })),
    not_rewritten: result.notRewritten.map((f) => ({
      rule_id: f.rule_id,
      file: f.file_path,
      line: f.location.line,
    })),
    summary: {
      fixable: result.fixes.length,
      applied: result.applied,
      skipped: result.skipped,
      rejected: result.rejected.length,
    },
  };
}

function renderTextResult(result: FixResult, useAnsi: boolean): void {
  const open = useAnsi ? "\x1b[36m" : "";
  const close = useAnsi ? "\x1b[0m" : "";
  process.stdout.write(`${open}hookwarden fix${close} — ${result.fixes.length} fixable findings\n`);
  for (const fix of result.fixes) {
    process.stdout.write(`  ${fix.filePath}:${fix.start.line}:${fix.start.col}  ${fix.ruleId}\n`);
    process.stdout.write(`    - ${fix.before}\n`);
    process.stdout.write(`    + ${fix.after.trim()}\n`);
  }
  if (result.notRewritten.length > 0) {
    process.stdout.write("\nnot rewritten, no safe rewrite for this code. Fix by hand:\n");
    for (const f of result.notRewritten) {
      process.stdout.write(`  ${f.file_path}:${f.location.line}:${f.location.col}  ${f.rule_id}\n`);
    }
  }
  if (result.rejected.length > 0) {
    process.stdout.write(`\n${result.rejected.length} fixes rejected:\n`);
    for (const r of result.rejected) {
      process.stdout.write(`  - ${r.edit.ruleId}: ${r.reason}\n`);
    }
  }
}

export const fixCommand = defineCommand({
  meta: {
    name: "fix",
    description: "Apply mechanical fixes for safety:safe findings (dry-run by default).",
  },
  args: {
    path: { type: "positional", required: false, default: "." },
    write: {
      type: "boolean",
      description: "Write fixes to disk via atomic staging. Default: dry-run.",
    },
    mode: { type: "string", description: "safe | all | manual-only-explain (default: safe)" },
    only: { type: "string", description: "Comma-separated rule IDs to filter." },
    format: {
      type: "string",
      description: "Output format: text | json. --format json forces dry-run.",
    },
    "accept-unsafe": { type: "boolean", description: "Required for --mode all in non-TTY (D-12)." },
    "no-color": { type: "boolean" },
    "rules-dir": { type: "string", description: "Override the bundled rule pack (dev-only)." },
  },
  run: async ({ args }) => runFixCommand(args as FixArgs),
});
