// Per-handler rule visitor. Walks ruleSet.rules, applies matcher OR predicate per D-28,
// emits one Finding per (rule, handler) match per D-30 (engine never dedups; renderer rollups).

import { computeFindingId, computePrimaryLocationLineHash } from "../findings/fingerprint.js";
import type { Finding, FindingId, SourceLocation, Verdict } from "../types/finding.js";
import type { WebhookEvidence, WebhookHandler } from "../types/handler.js";
import type { ProjectModel } from "../types/project-model.js";
import type { RuleDefinition, RuleSet } from "../types/rule-set.js";
import { applyMatcher } from "./matchers.js";

const VERDICT_RANK: Record<Verdict, number> = {
  verified: 0,
  "manual-review": 1,
  "not-verified": 2,
};

export interface EvaluateForHandlerInput {
  readonly handler: WebhookHandler;
  readonly ruleSet: RuleSet;
  readonly model: ProjectModel;
}

export interface EvaluateForHandlerOutput {
  readonly findings: ReadonlyArray<Finding>;
  readonly findings_ref: ReadonlyArray<FindingId>;
  readonly worst_state: Verdict;
}

export async function evaluateRulesForHandler(
  input: EvaluateForHandlerInput,
): Promise<EvaluateForHandlerOutput> {
  const { handler, ruleSet, model } = input;
  const findings: Finding[] = [];
  const findingsRef: FindingId[] = [];
  let worst: Verdict = "verified"; // optimistic baseline; rules promote toward not-verified
  for (const rule of ruleSet.rules) {
    if (!ruleAppliesToFramework(rule, handler.framework)) continue;
    const verdict = await runRule(rule, handler, model, ruleSet);
    if (verdict === null) continue; // rule does not apply
    for (const site of findingSites(rule, handler)) {
      const finding = await buildFinding(rule, handler, verdict, site);
      findings.push(finding);
      findingsRef.push(finding.id);
    }
    if (VERDICT_RANK[verdict] > VERDICT_RANK[worst]) worst = verdict;
  }
  return { findings, findings_ref: findingsRef, worst_state: worst };
}

function ruleAppliesToFramework(
  rule: RuleDefinition,
  framework: WebhookHandler["framework"],
): boolean {
  if (rule.applies_to === "all") return true;
  if (rule.applies_to.includes(framework)) return true;
  // A Remix `action` receives a Web Fetch API Request, identical to a Next.js App Router handler —
  // every rule that applies to nextjs applies to remix. This lets remix piggyback nextjs's coverage
  // without listing "remix" in 247 rule YAMLs (rule YAMLs MAY still target it explicitly).
  if (framework === "remix" && rule.applies_to.includes("nextjs")) return true;
  return false;
}

async function runRule(
  rule: RuleDefinition,
  handler: WebhookHandler,
  model: ProjectModel,
  ruleSet: RuleSet,
): Promise<Verdict | null> {
  // D-28: a rule may have a matcher, a predicate, or both. If both are present, BOTH must agree
  // (return same verdict) for the rule to fire — conservative. If only one is present, its
  // verdict is the rule's verdict. Unmatched rule → null.
  let matcherVerdict: Verdict | null = null;
  if (rule.matcher !== null) {
    matcherVerdict = applyMatcher({
      matcher: rule.matcher,
      handler,
      model,
      providers: ruleSet.providers,
      emits_state: rule.emits_state,
    });
  }
  let predicateVerdict: Verdict | null = null;
  if (rule.predicate_name !== null) {
    const fn = ruleSet.predicates[rule.predicate_name];
    if (fn) predicateVerdict = await fn(handler, model);
  }
  if (rule.matcher !== null && rule.predicate_name !== null) {
    if (matcherVerdict === null || predicateVerdict === null) return null;
    return matcherVerdict === predicateVerdict ? matcherVerdict : null;
  }
  return matcherVerdict ?? predicateVerdict;
}

interface FindingSite {
  readonly location: SourceLocation;
  readonly line_text: string; // fingerprint input; never contains the secret
  readonly snippet: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

// Where a rule's findings point. A leaked secret is reported once per literal, at the literal; every
// other rule is about the handler as a whole.
function findingSites(rule: RuleDefinition, handler: WebhookHandler): ReadonlyArray<FindingSite> {
  const whole: FindingSite = {
    location: handler.location,
    line_text: extractLineFromHandler(handler),
    snippet: handler.redacted_snippet,
  };
  if (rule.matcher?.name !== "secretLiteralPrefix") return [whole];
  const literals = handler.evidence.filter(
    (e) => e.kind === "secret_literal_match" && e.detail === rule.matcher?.args["prefix"],
  );
  const seen = new Map<string, number>();
  return literals.map((e: WebhookEvidence) => {
    // The first literal inside a handler keeps the fingerprint this rule always had, so baselines
    // written before stay valid. The others get their own: sharing one would let a baselined secret
    // hide a second one.
    const text = e.symbol === undefined ? whole.line_text : `${e.symbol} = <SECRET_LITERAL>`;
    const nth = (seen.get(text) ?? 0) + 1;
    seen.set(text, nth);
    return {
      location: e.location,
      line_text: nth === 1 ? text : `${text} #${nth}`,
      snippet: e.symbol === undefined ? whole.snippet : text,
      metadata: {
        secret_prefix: e.detail,
        // Ignore comments written when this rule still pointed at the handler keep working.
        ...(e.symbol === undefined ? { handler_line: handler.location.line } : {}),
      },
    };
  });
}

async function buildFinding(
  rule: RuleDefinition,
  handler: WebhookHandler,
  verdict: Verdict,
  site: FindingSite,
): Promise<Finding> {
  const primaryLocationLineHash = await computePrimaryLocationLineHash({
    rule_id: rule.rule_id,
    file_path: handler.file_path,
    node_kind: "WebhookHandler",
    line_text: site.line_text,
  });
  const id = await computeFindingId({
    rule_id: rule.rule_id,
    handler_id: handler.id,
    file_path: handler.file_path,
    primary_location_line_hash: primaryLocationLineHash,
  });
  return {
    id,
    rule_id: rule.rule_id,
    provider: rule.provider,
    severity: rule.severity,
    state: verdict,
    file_path: handler.file_path,
    location: site.location,
    snippet: site.snippet,
    handler_id: handler.id,
    primary_location_line_hash: primaryLocationLineHash,
    message: rule.message,
    metadata: {
      framework: handler.framework,
      route_pattern: handler.route_pattern,
      ...site.metadata,
    },
  };
}

function extractLineFromHandler(handler: WebhookHandler): string {
  // First line of the handler's redacted snippet — sufficient for the SARIF-style fingerprint
  // (Plan 02's computePrimaryLocationLineHash normalizes whitespace before hashing).
  const firstNl = handler.redacted_snippet.indexOf("\n");
  return firstNl < 0 ? handler.redacted_snippet : handler.redacted_snippet.slice(0, firstNl);
}
