// Pure: no fs / http / network / process / node:*. Required by .dependency-cruiser.cjs
// rules-predicates-no-node-core + rules-predicates-no-network-libs (D-28).
//
// Does a handler authenticate the caller by the Authorization header or the client IP? Used by the
// providers that do not sign their webhooks (Auth0, Postmark).
//
// Matched against the handler's own source, without comments, prose strings and log calls, and only
// for INBOUND reads. The engine's `signature_header_read` evidence cannot be used here: it is a
// substring match, so `fetch(url, { headers: { Authorization } })` or a comment would count.
// ponytail: a read that is assigned but never compared still counts; needs value tracking to fix.

import type { ProjectModel, WebhookHandler } from "@hookwarden/engine";
import { delegatesRawRequestToImportedCallee } from "../missing-signature-verification.js";

const NOT_ASSIGNED = String.raw`(?!\s*=(?!=))`;
const AUTHORIZATION_READ = new RegExp(
  [
    String.raw`\bheaders?\??\.authorization\b${NOT_ASSIGNED}`,
    String.raw`\bheaders?(?:\(\))?(?:\?\.)?\[\s*["']authorization["']\s*\]${NOT_ASSIGNED}`,
    String.raw`\b(?:get|header|headers|getHeader|getHeaderLine)\(\s*["']authorization["']\s*[,)]`,
    String.raw`\bauthorization\b[^{}()]{0,200}\}\s*=\s*(?:await\s+)?[\w.]*(?:req|request|headers)\b`,
    String.raw`\bauthorization\s*:[^,)\n]{0,200}=\s*Header\(`,
    String.raw`\brequest\.authorization\b${NOT_ASSIGNED}`,
    String.raw`\bHTTP_AUTHORIZATION\b|\bPHP_AUTH_(?:USER|PW)\b`,
    String.raw`->(?:getPassword|bearerToken)\(|\br(?:eq)?\.BasicAuth\(`,
  ].join("|"),
  "i",
);
const CLIENT_IP_READ =
  /\$?\b(?:req|request|ctx|c)(?:\.req|\.request)?(?:\.|->)ips?\b|\bremote_?addr(?:ess)?\b|\bclient\.host\b|\bgetClientIp\b|["']x-forwarded-for["']/i;
// Basic Auth set up outside the handler: `app.use(path, basicAuth())`, `Depends(HTTPBasic())`,
// `->middleware('auth.basic')`. (`HTTPBasicAuth(...)` is an outgoing credential in Python requests.)
const MOUNTED_AUTH = /(?<!HTTP)\bbasic_?auth\w*\s*\(|["']auth\.basic|\bHTTP(?:Basic|Bearer)\s*\(/i;
const AUTH_NAME = /auth(?!0|ors?\b)|verif/i;
const AUTH_CALL =
  /(?:^|\.)(?:authenticate|(?:require|check|ensure|validate|assert|verify|is)_?(?:basic_?)?auth(?!ors?\b))/i;
// A call that is handed the raw request or its headers, but not a function definition.
const PASSES_REQUEST =
  /(?<!\bfunction\s+|\bdef\s+)\b(?!function\b)[\w.]{1,100}\((?:[^()]*,\s*)?\$?(?:req|request)(?:(?:\.|->)headers)?\s*[,)](?!\s*(?:=>|\{))/;
const LOG_CALL =
  /\b(?:(?:console|logger|log|logging)(?:\.|::|->)\w+|print|error_log)\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/gi;

function codeOnly(source: string, filePath: string): string {
  const py = filePath.endsWith(".py");
  const comment = py
    ? /#[^\n]*/
    : filePath.endsWith(".php")
      ? /\/\*[\s\S]*?\*\/|\/\/[^\n]*|#(?!\[)[^\n]*/
      : /\/\*[\s\S]*?\*\/|\/\/[^\n]*/;
  const tokens = new RegExp(
    String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(${"`"}(?:\\.|[^${"`"}\\])*${"`"})|${comment.source}`,
    "g",
  );
  return source
    .replace(tokens, (_m, quoted?: string, template?: string) => {
      if (template !== undefined) return template;
      // Keep strings that can be a header or middleware name; drop prose.
      if (quoted !== undefined) return /^.[\w.-]*.$/.test(quoted) ? quoted : '""';
      return " ";
    })
    .replace(LOG_CALL, " ");
}

export interface InboundAuth {
  readonly authorization: boolean;
  readonly clientIp: boolean;
  /** Something we could not see into may authenticate the caller: report manual-review. */
  readonly opaque: boolean;
}

export function inboundAuth(handler: WebhookHandler, model: ProjectModel): InboundAuth {
  const file = model?.parsed_files?.find((f) => f.file_path === handler.file_path);
  const source =
    file?.source_text
      .split("\n")
      .slice(handler.location.line - 1, handler.location.end_line)
      .join("\n") ?? handler.redacted_snippet;
  const code = codeOnly(source, handler.file_path);
  const fileCode = codeOnly(file?.source_text ?? "", handler.file_path);
  return {
    authorization: AUTHORIZATION_READ.test(code),
    clientIp: CLIENT_IP_READ.test(code),
    opaque:
      handler.middleware_chain.some((m) => AUTH_NAME.test(m.name)) ||
      handler.reachable_symbols.some((s) => AUTH_CALL.test(s.qualified_name)) ||
      delegatesRawRequestToImportedCallee(handler) ||
      MOUNTED_AUTH.test(fileCode) ||
      (PASSES_REQUEST.test(code) && AUTHORIZATION_READ.test(fileCode)),
  };
}
