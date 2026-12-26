// Phase 28 LEAK-05 — git-history walk orchestrator.
//
// `hookwarden scan --history [--since <ref|date>]` dispatches here. The orchestrator:
//   1. runs the normal working-tree scan (every rule, the same options),
//   2. enumerates every unique blob in the commit range INCLUDING deleted ones (gitHistoryBlobs),
//   3. feeds the ones that contain a known secret prefix through the EXISTING engine via the
//      pipeline's virtualFiles seam (no engine change — detection reuses secret_literal_match),
//   4. adds the leaked secrets that are no longer in the working tree, with provenance (commit
//      short-SHA + historical path).
//
// Only leaked secrets come out of the history: a secret stays compromised after it is deleted, while
// an old handler that has been fixed since is not a bug, and nobody could make that finding go away.
//
// Fully OSS and UNGATED (D-09) — --history is never entitlement-gated.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { Finding, ScanResult } from "@hookwarden/engine";
import { PROVIDER_CATALOG } from "@hookwarden/rules";
import { writeBaseline } from "../baseline/write.js";
import type { ResolvedConfig } from "../config/precedence.js";
import {
  gitCommitForBlob,
  gitHistoryBlobs,
  gitIsShallow,
  gitShowPrefix,
  resolveHistoryRange,
} from "../diff/git.js";
import { extractCredential } from "../liveness/index.js";
import { type RunScanOutput, runScan } from "../pipeline.js";
import { createPathFilter } from "../walker/index.js";

export interface HistoryScanInput {
  readonly rootPath: string;
  readonly resolvedConfig: ResolvedConfig;
  // null → default bound (last `defaultN` commits); otherwise a git ref or date.
  readonly since: string | null;
  readonly defaultN: number;
  readonly verbose: boolean;
  readonly diffOnly?: boolean;
  readonly diffBase?: string | null;
  readonly baselineWrite?: boolean;
  readonly providerFilter?: ReadonlySet<string> | null;
  readonly severityClassGroup?: string | null;
  readonly excludeGlobs?: ReadonlyArray<string>;
  readonly includeGlobs?: ReadonlyArray<string>;
}

// A LEAK finding is a hardcoded-credential leak (the `*/hardcoded-secret-prefix` rules).
export function isLeakFinding(f: Finding): boolean {
  return f.rule_id.endsWith("/hardcoded-secret-prefix");
}

const SECRET_PREFIXES: ReadonlyArray<string> = [
  ...new Set(Object.values(PROVIDER_CATALOG).flatMap((p) => p.secret_literal_prefix)),
];

// Identity of a leaked secret: where, which rule, which credential. Held in memory only. The line
// hash will not do: two different secrets on the same line of code, years apart, share it.
function leakKey(f: Finding, sourceText: string): string | null {
  const credential = extractCredential(
    sourceText,
    { line: f.location.line, endLine: f.location.end_line },
    PROVIDER_CATALOG[f.provider]?.secret_literal_prefix ?? [],
  );
  return credential === null ? null : JSON.stringify([f.file_path, f.rule_id, credential]);
}

export async function runHistoryScan(input: HistoryScanInput): Promise<RunScanOutput> {
  const cwd = input.rootPath;
  // Git questions first: "not a repository" and a bad --since fail before any scanning.
  const prefix = gitShowPrefix(cwd);
  const rangeArgs = resolveHistoryRange(input.since, input.defaultN, cwd);
  const shallow = gitIsShallow(cwd);

  // Git paths are relative to the repository; everything else here is relative to the scan root.
  const pathFilter = createPathFilter({
    scanTests: input.resolvedConfig.scan_tests,
    excludeGlobs: input.excludeGlobs ?? [],
    includeGlobs: input.includeGlobs ?? [],
  });
  const blobs = gitHistoryBlobs(
    rangeArgs,
    cwd,
    (p) => p.startsWith(prefix) && pathFilter(p.slice(prefix.length)) === "keep",
  )
    .filter((b) => SECRET_PREFIXES.some((s) => b.text.includes(s)))
    .map((b) => ({ ...b, path: b.path.slice(prefix.length) }));

  const shared = {
    rootPath: cwd,
    resolvedConfig: input.resolvedConfig,
    baselineWrite: false,
    verbose: input.verbose,
    providerFilter: input.providerFilter ?? null,
    severityClassGroup: input.severityClassGroup ?? null,
    excludeGlobs: input.excludeGlobs ?? [],
    includeGlobs: input.includeGlobs ?? [],
  };
  const worktree = await runScan({
    ...shared,
    diffOnly: input.diffOnly ?? false,
    diffBase: input.diffBase ?? null,
  });
  if (shallow) {
    process.stderr.write(
      "warning: this is a shallow clone, so --history only sees the commits that were fetched; run 'git fetch --unshallow' (or set fetch-depth: 0 in CI)\n",
    );
  }
  if (worktree.engineError !== null) return worktree;

  let output = worktree;
  if (blobs.length > 0) {
    const history = await runScan({
      ...shared,
      diffOnly: false,
      diffBase: null,
      virtualFiles: blobs.map((b) => ({ path: b.path, text: b.text })),
    });
    if (history.engineError !== null) return history;
    output = mergeHistory(worktree, history, blobs, cwd);
  }

  if (input.baselineWrite === true) {
    await writeBaseline(
      path.resolve(cwd, input.resolvedConfig.baseline_path),
      output.result,
      input.diffOnly ?? false,
    );
  }
  return output;
}

function mergeHistory(
  worktree: RunScanOutput,
  history: RunScanOutput,
  blobs: ReadonlyArray<{ readonly blobSha: string; readonly path: string; readonly text: string }>,
  cwd: string,
): RunScanOutput {
  const seen = new Set<string | null>(
    worktree.result.findings
      .filter(isLeakFinding)
      .map((f) => leakKey(f, readFileSync(path.resolve(cwd, f.file_path), "utf8"))),
  );
  const oldestFirst = [...blobs].reverse(); // rev-list lists the newest first
  const added: Finding[] = [];
  for (const f of history.result.findings.filter(isLeakFinding)) {
    // A path can have many versions in history, and a finding only knows its path. Take the oldest
    // version that holds each secret at the reported place.
    for (const blob of oldestFirst) {
      if (blob.path !== f.file_path) continue;
      const key = leakKey(f, blob.text);
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      const commit = gitCommitForBlob(blob.blobSha, cwd);
      const where = commit !== null ? `commit ${commit}, path ${f.file_path}` : f.file_path;
      added.push({
        ...f,
        // Prepend a user-readable provenance line to the message (every renderer surfaces it) and
        // carry machine-readable provenance in metadata.
        message: `In git history — ${where} (no longer in the working tree).\n\n${f.message}`,
        metadata: { ...f.metadata, history_commit: commit, history_path: f.file_path },
      });
    }
  }

  const findings = [...worktree.result.findings, ...added];
  const a = worktree.result.metadata;
  const b = history.result.metadata;
  const result: ScanResult = {
    ...worktree.result,
    findings,
    metadata: {
      ...a,
      parse_errors_count: a.parse_errors_count + b.parse_errors_count,
      parsed_files_count: a.parsed_files_count + b.parsed_files_count,
      total_files_count: a.total_files_count + b.total_files_count,
      parse_candidates_count: a.parse_candidates_count + b.parse_candidates_count,
    },
  };
  // An ignore pattern or baseline entry is stale only when neither scan used it. Inline comments
  // live in the working tree, so that scan alone decides.
  const unusedInHistory = new Set(history.stale.map((s) => JSON.stringify(s)));
  return {
    ...worktree,
    result,
    durationMs: worktree.durationMs + history.durationMs,
    stale: worktree.stale.filter(
      (s) => s.source === "inline" || unusedInHistory.has(JSON.stringify(s)),
    ),
    preExistingCount: findings.filter((f) => f.suppressed?.source === "baseline").length,
    suppressedCount: findings.filter((f) => f.suppressed != null).length,
  };
}
