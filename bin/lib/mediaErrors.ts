type Fields = { category?: string; status?: number; retryable?: boolean; field?: string; stepId?: string };
export class MediaApiError extends Error {
  code: string;
  category?: string;
  status?: number;
  retryable?: boolean;
  field?: string;
  stepId?: string;
  constructor(code: string, message: string, fields: Fields = {}) {
    super(message); this.name = "MediaApiError"; this.code = code; Object.assign(this, fields);
  }
}
export function scrub(text: string, secrets: readonly string[] = []): string {
  const values = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  let result = text.replace(/\b(sk-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{20,}|r8_[A-Za-z0-9]{20,})\b/g, "[redacted]");
  for (const secret of values) result = result.replaceAll(secret, "[redacted]");
  for (const secret of values) result = result.replaceAll(secret, "[x]");
  return result;
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}
export function toMediaApiError(error: unknown, secrets: readonly string[] = []): MediaApiError {
  const source = record(error), body = source.body && typeof source.body === "object" ? record(source.body) : source;
  const nested = body.error && typeof body.error === "object" ? record(body.error) : {};
  const fields: Fields = {};
  if (typeof body.category === "string") fields.category = body.category;
  if (typeof body.status === "number") fields.status = body.status;
  else if (typeof source.status === "number") fields.status = source.status;
  if (typeof body.retryable === "boolean") fields.retryable = body.retryable;
  if (typeof body.field === "string") fields.field = body.field;
  if (typeof body.stepId === "string") fields.stepId = body.stepId;
  const message = typeof body.error === "string"
    ? body.error
    : typeof nested.message === "string"
      ? nested.message
      : typeof source.message === "string"
        ? source.message
        : String(error);
  return new MediaApiError(String(body.code ?? nested.code ?? source.code ?? "MEDIA_CLI_ERROR"), scrub(message, secrets), fields);
}
function hintForMissingKey(message?: string): string {
  if (message) {
    if (/\bmcp\b|runway-mcp|higgsfield-mcp/i.test(message)) {
      const hasRunway = /\brunway\b/i.test(message);
      const hasHiggsfield = /\bhiggsfield\b/i.test(message);
      const provider = hasRunway && !hasHiggsfield ? "runway" : hasHiggsfield && !hasRunway ? "higgsfield" : "<provider>";
      return `Connect the MCP provider first: ima2 media mcp connect ${provider} (check status: ima2 media mcp status).`;
    }
    if (/\bsession\b|\boauth\b|\bsign in\b/i.test(message)) {
      const hasGrok = /\b(?:xai|grok)\b|xai-oauth/i.test(message);
      const hasOpenAi = /\b(?:openai|chatgpt|gpt)\b|openai-oauth/i.test(message);
      if (hasGrok && !hasOpenAi) return "Sign in with Grok OAuth: ima2 grok login (check status: ima2 grok status).";
      if (hasOpenAi && !hasGrok) return "Sign in with ChatGPT OAuth: ima2 login (check status: ima2 gpt status).";
      return "Sign in to your OAuth session: ima2 login (ChatGPT / openai-oauth) or ima2 grok login (Grok / xai-oauth).";
    }
  }
  return "Save a key for this route: ima2 media keys set <vocabulary> --key-stdin (list vocabularies: ima2 media keys).";
}
export function mediaErrorHint(code: string, category?: string, message?: string): string | null {
  if (/^RUNWAY_MCP_(?:AUTH|NOT_CONNECTED|LOCKED)$/.test(code)) return "Connect Runway MCP first: ima2 media mcp connect runway (check status: ima2 media mcp status runway).";
  if (/^HIGGSFIELD_MCP_(?:AUTH|NOT_CONNECTED|LOCKED)$/.test(code)) return "Connect Higgsfield MCP first: ima2 media mcp connect higgsfield (check status: ima2 media mcp status higgsfield).";
  if (code === "MCP_NOT_CONNECTED" || code === "MCP_PROVIDER_DISABLED" || /^MCP_AUTH\b/.test(code) || /_MCP_(?:AUTH|NOT_CONNECTED|LOCKED)$/.test(code)) {
    const provider = message && /\brunway\b/i.test(message) ? "runway" : message && /\bhiggsfield\b/i.test(message) ? "higgsfield" : "<provider>";
    return `Connect the MCP provider first: ima2 media mcp connect ${provider} (check status: ima2 media mcp status).`;
  }
  const isAuth = category === "auth";
  if (code === "AUTH_CHATGPT_EXPIRED" || code === "OAUTH_UNAVAILABLE"
    || (/^OPENAI_(?:OAUTH|SESSION)_/.test(code) && (isAuth || /^OPENAI_(?:OAUTH|SESSION)_(?:AUTH|EXPIRED|UNAUTHORIZED|UNAVAILABLE|REQUIRED|MISSING|LOGIN|REAUTH)\b/.test(code)))) {
    return "Sign in with ChatGPT OAuth: ima2 login (check status: ima2 gpt status).";
  }
  if (/^(?:XAI|GROK)_(?:OAUTH|SESSION)_/.test(code)
    && (isAuth || /^(?:XAI|GROK)_(?:OAUTH|SESSION)_(?:AUTH|EXPIRED|UNAUTHORIZED|UNAVAILABLE|REQUIRED|MISSING|LOGIN|REAUTH)\b/.test(code))) {
    return "Sign in with Grok OAuth: ima2 grok login (check status: ima2 grok status).";
  }
  if (code === "MEDIA_SESSION_MISSING" || /^MEDIA_SESSION_/.test(code)) {
    if (message && /xai|grok/i.test(message)) return "Sign in with Grok OAuth: ima2 grok login (or ChatGPT OAuth: ima2 login).";
    if (message && /openai|chatgpt|gpt/i.test(message)) return "Sign in with ChatGPT OAuth: ima2 login (or Grok OAuth: ima2 grok login).";
    return "Sign in to your OAuth session: ima2 login (ChatGPT / openai-oauth) or ima2 grok login (Grok / xai-oauth).";
  }
  if (code === "MEDIA_KEY_MISSING") return hintForMissingKey(message);
  if (/_(API_KEY|CREDENTIAL)_MISSING$/.test(code) || isAuth) return "Save a key for this route: ima2 media keys set <vocabulary> --key-stdin (list vocabularies: ima2 media keys).";
  if (category === "quota" || /_INSUFFICIENT_CREDIT$/.test(code)) return "The provider reports insufficient balance or credit on your key. Top up in the provider console, then retry.";
  if (category === "moderation") return "The provider's safety filter refused this request. Change the prompt or inputs; ima2 does not retry blocked requests.";
  if (code === "MEDIA_ROUTE_UNKNOWN") return "This model is not offered through that route. List its routes: ima2 media models --model <id>.";
  if (code === "MEDIA_MODEL_UNKNOWN") return "Unknown model id. Search the catalog: ima2 media models --json.";
  if (code === "MEDIA_TASK_UNSUPPORTED") return "This route does not support that task. Check tasks: ima2 media models --model <id>.";
  if (code === "MEDIA_ACTION_UNKNOWN") return "Unknown media action. List available actions: ima2 media actions.";
  if (code === "MEDIA_ACTION_UNAVAILABLE") return "This media action is unavailable. Check status with ima2 media actions or reconnect the provider with ima2 media mcp connect <provider>.";
  if (category === "rate-limit" || code === "TOO_MANY_JOBS") return "Too many jobs at once. Wait a few seconds and retry.";
  if (code === "SERVER_UNREACHABLE") return "Start the server: ima2 serve.";
  return null;
}
export function formatMediaError(e: MediaApiError): string { return `${e.code}: ${e.message}${e.category ? ` (${e.category})` : ""}`; }
export function cliErrorJson(e: MediaApiError) { return { ok: false, code: e.code, error: e.message, ...(e.category ? { category: e.category } : {}) }; }
export function mcpErrorStructured(e: MediaApiError) {
  const hint = mediaErrorHint(e.code, e.category, e.message);
  return { ...cliErrorJson(e), ...(e.retryable !== undefined && { retryable: e.retryable }), ...(e.status !== undefined && { status: e.status }), ...(e.field !== undefined && { field: e.field }), ...(e.stepId !== undefined && { stepId: e.stepId }), ...(hint && { hint }) };
}
