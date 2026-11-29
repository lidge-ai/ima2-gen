import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import type { McpPresetValue } from "../../../mcp/modelCapabilities.js";
import type { MediaTaskPoll } from "../../../mcp/providerAdapter.js";
import { listProviders } from "../../../mcp/providerRegistry.js";
import type {
  MediaAdapterContext, MediaJobState, MediaKind, MediaMcpConnectionManager, MediaOptionSpec,
  MediaOutput, MediaProviderError, MediaSubmitRequest, MediaTask, MediaTaskFieldName,
} from "../contract.js";

export type AssertPublicTarget = (url: URL) => Promise<void>;

export class McpAdapterError extends Error {
  readonly reason: string;
  readonly category: MediaProviderError["category"];
  readonly retryable: boolean;
  readonly status?: number;
  readonly providerState?: string;

  constructor(
    reason: string,
    message: string,
    opts: { category: MediaProviderError["category"]; retryable?: boolean; status?: number; providerState?: string },
  ) {
    super(message);
    this.name = "McpAdapterError";
    this.reason = reason;
    this.category = opts.category;
    this.retryable = opts.retryable ?? false;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.providerState !== undefined) this.providerState = opts.providerState;
  }
}

export interface McpSessionCheckOptions {
  descriptor?: { executable: boolean; lockReason?: string };
}

export function requireConnectedMcp(
  ctx: MediaAdapterContext,
  provider: string,
  _errorPrefix: string,
  options: McpSessionCheckOptions = {},
): MediaMcpConnectionManager {
  const descriptor = options.descriptor ?? listProviders([provider]).find((entry) => entry.id === provider);
  if (!descriptor || !descriptor.executable) {
    throw new McpAdapterError("LOCKED", descriptor?.lockReason ?? `${provider} MCP execution is locked`, { category: "auth", status: 403 });
  }
  const manager = ctx.mcpConnectionManager;
  if (!manager) {
    throw new McpAdapterError("NOT_CONNECTED", `${provider} MCP session is not connected`, { category: "auth", status: 401 });
  }
  let state: string;
  try {
    state = manager.status(provider).state;
  } catch {
    state = "disconnected";
  }
  if (state !== "connected") {
    throw new McpAdapterError("NOT_CONNECTED", `${provider} MCP session is ${state}; connect it first`, {
      category: "auth", status: 401, providerState: state,
    });
  }
  return manager;
}

export function validateMcpSession(
  ctx: MediaAdapterContext,
  provider: string,
  options: McpSessionCheckOptions = {},
): { ok: boolean; reason?: string } {
  const descriptor = options.descriptor ?? listProviders([provider]).find((entry) => entry.id === provider);
  if (!descriptor || !descriptor.executable) {
    return { ok: false, reason: descriptor?.lockReason ?? `${provider} MCP execution is locked` };
  }
  const manager = ctx.mcpConnectionManager;
  if (!manager) return { ok: false, reason: `${provider} MCP session is not connected` };
  try {
    const { state } = manager.status(provider);
    return state === "connected" ? { ok: true } : { ok: false, reason: `${provider} MCP session is ${state}` };
  } catch {
    return { ok: false, reason: `${provider} MCP session is disconnected` };
  }
}

export function rejectUnknownVendorOptions(vendorOptions: Readonly<Record<string, unknown>> | undefined, allowed: ReadonlySet<string>): void {
  if (!vendorOptions) return;
  for (const key of Object.keys(vendorOptions)) {
    if (!allowed.has(key)) {
      throw new McpAdapterError("UNKNOWN_OPTION", `Unsupported vendor option: ${key}`, { category: "invalid-request", status: 400 });
    }
  }
}

export interface NumericOptionRule {
  integer?: boolean;
  min?: number;
  max?: number;
  allowed?: readonly number[];
}

export function coerceBooleanOption(name: string, value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new McpAdapterError("INVALID_OPTION", `${name} must be a boolean`, { category: "invalid-request", status: 400 });
}

export function coerceNumberOption(name: string, value: unknown, rule?: NumericOptionRule): number {
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    num = Number(value.trim());
  } else {
    throw new McpAdapterError("INVALID_OPTION", `${name} must be a number`, { category: "invalid-request", status: 400 });
  }
  if (!Number.isFinite(num)) {
    throw new McpAdapterError("INVALID_OPTION", `${name} must be a finite number`, { category: "invalid-request", status: 400 });
  }
  if (rule?.integer && !Number.isInteger(num)) {
    throw new McpAdapterError("INVALID_OPTION", `${name} must be an integer`, { category: "invalid-request", status: 400 });
  }
  if (rule?.min !== undefined && num < rule.min) {
    throw new McpAdapterError("INVALID_OPTION", `${name} must be >= ${rule.min}`, { category: "invalid-request", status: 400 });
  }
  if (rule?.max !== undefined && num > rule.max) {
    throw new McpAdapterError("INVALID_OPTION", `${name} must be <= ${rule.max}`, { category: "invalid-request", status: 400 });
  }
  if (rule?.allowed && !rule.allowed.includes(num)) {
    throw new McpAdapterError("INVALID_OPTION", `${name} must be one of ${rule.allowed.join(", ")}`, { category: "invalid-request", status: 400 });
  }
  return num;
}

export function coerceVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
  optionSpecs: readonly MediaOptionSpec[],
  numericRules: Readonly<Record<string, NumericOptionRule>> = {},
  task?: MediaTask,
): Record<string, McpPresetValue> {
  const byName = new Map(optionSpecs.map((spec) => [spec.name, spec]));
  rejectUnknownVendorOptions(vendorOptions, new Set(byName.keys()));
  const out: Record<string, McpPresetValue> = {};
  for (const [key, raw] of Object.entries(vendorOptions ?? {})) {
    if (raw === undefined) continue;
    const spec = byName.get(key)!;
    if (spec.tasks && task && !spec.tasks.includes(task)) {
      throw new McpAdapterError("UNKNOWN_OPTION", `Option ${key} is not supported for task ${task}`, { category: "invalid-request", status: 400 });
    }
    const numRule = numericRules[key];
    if (numRule) {
      out[key] = coerceNumberOption(key, raw, numRule);
    } else if (spec.type === "boolean") {
      out[key] = coerceBooleanOption(key, raw);
    } else if (spec.type === "enum") {
      if (typeof raw !== "string" || (spec.values && !spec.values.includes(raw))) {
        throw new McpAdapterError("INVALID_OPTION", `${key} must be one of ${(spec.values ?? []).join(", ")}`, { category: "invalid-request", status: 400 });
      }
      out[key] = raw;
    } else {
      if (typeof raw !== "string" || raw.trim().length === 0 || (spec.maxLength !== undefined && raw.length > spec.maxLength)) {
        throw new McpAdapterError("INVALID_OPTION", `${key} must be a non-empty string`, { category: "invalid-request", status: 400 });
      }
      out[key] = raw.trim();
    }
  }
  for (const spec of optionSpecs) {
    if (spec.required && (!spec.tasks || !task || spec.tasks.includes(task)) && out[spec.name] === undefined) {
      throw new McpAdapterError("INVALID_OPTION", `Missing required vendor option: ${spec.name}`, { category: "invalid-request", status: 400 });
    }
  }
  return out;
}

const ALL_TASK_FIELDS: readonly MediaTaskFieldName[] = [
  "prompt", "negativePrompt", "durationSec", "resolution", "aspectRatio", "audio", "seed", "count", "quality",
];

export function rejectDisallowedTaskFields(request: MediaSubmitRequest, accepts: readonly MediaTaskFieldName[]): void {
  const allowed = new Set(accepts);
  for (const field of ALL_TASK_FIELDS) {
    if (!allowed.has(field) && request[field] !== undefined) {
      throw new McpAdapterError("INVALID_REQUEST", `${request.model} (${request.task}) does not accept ${field}`, { category: "invalid-request", status: 400 });
    }
  }
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const raw = (error as { status?: unknown }).status;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error || "MCP error";
  if (error && typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message || "MCP error";
  }
  return error === undefined || error === null ? "Unknown MCP error" : String(error);
}

function classifyMessage(prefix: string, message: string, status: number | undefined): MediaProviderError {
  const lower = message.toLowerCase();
  const withStatus = (fallback: number) => ({ status: status ?? fallback });
  if (status === 401 || status === 403 || /\bmcp_(?:not_connected|provider_disabled|shutting_down|auth_)\b|unauthoriz|unauthenticated|forbidden|\b401\b|\b403\b/.test(lower)) {
    return { code: prefix + "_AUTH", message, ...withStatus(401), retryable: false, category: "auth" };
  }
  if (status === 429 || /\b429\b|rate[ -]?limit|too many requests|throttl/.test(lower)) {
    return { code: prefix + "_RATE_LIMIT", message, ...withStatus(429), retryable: true, category: "rate-limit" };
  }
  if (status === 402 || /\b402\b|quota|credit|insufficient|balance|billing|payment/.test(lower)) {
    return { code: prefix + "_QUOTA", message, ...withStatus(402), retryable: false, category: "quota" };
  }
  if (status === 422 || /\b422\b|nsfw|moderation|safety|policy|ip_detected|content.?filter/.test(lower)) {
    return { code: prefix + "_MODERATION", message, ...withStatus(422), retryable: false, category: "moderation" };
  }
  if (status === 408 || status === 504 || /timeout|timed out|etimedout|aborterror/.test(lower)) {
    return { code: prefix + "_TIMEOUT", message, ...withStatus(504), retryable: true, category: "timeout" };
  }
  if (status === 404 || /\b404\b|not found|mcp_provider_unknown/.test(lower)) {
    return { code: prefix + "_NOT_FOUND", message, ...withStatus(404), retryable: false, category: "not-found" };
  }
  if (status === 400 || /mcp_(?:model_unsupported|parameter_unsupported|parameter_invalid|input_role_unsupported|end_frame_requires_start|request_invalid|upload_empty|upload_too_large|download_insecure|download_private_ip)|invalid|bad request/.test(lower)) {
    return { code: prefix + "_INVALID_REQUEST", message, ...withStatus(400), retryable: false, category: "invalid-request" };
  }
  if ((status !== undefined && status >= 500) || /econnreset|econnrefused|mcp_tool_error|mcp_upload_|mcp_import_url_/.test(lower)) {
    return { code: prefix + "_UPSTREAM", message, ...(status !== undefined ? { status } : {}), retryable: status !== undefined ? status >= 500 : true, category: "upstream" };
  }
  return { code: prefix + "_UNKNOWN", message, ...(status !== undefined ? { status } : {}), retryable: false, category: "unknown" };
}

export function normalizeMcpMediaError(error: unknown, errorPrefix: string): MediaProviderError {
  if (error instanceof McpAdapterError) {
    return {
      code: errorPrefix + "_" + error.reason,
      message: error.message,
      retryable: error.retryable,
      category: error.category,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.providerState ? { providerState: error.providerState } : {}),
    };
  }
  const message = errorMessage(error);
  if (error instanceof TypeError) {
    return { code: errorPrefix + "_NETWORK", message, retryable: true, category: "upstream" };
  }
  return classifyMessage(errorPrefix, message, errorStatus(error));
}

export async function validateOutputUrl(rawUrl: string, assertTarget: AssertPublicTarget = assertPublicHttps): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpAdapterError("OUTPUT_URL_INVALID", "MCP output URL is malformed", { category: "invalid-request", status: 400 });
  }
  if (parsed.protocol !== "https:") {
    throw new McpAdapterError("OUTPUT_URL_INSECURE", `MCP output URL must use https: (${parsed.protocol})`, { category: "invalid-request", status: 400 });
  }
  try {
    await assertTarget(parsed);
  } catch (error) {
    throw new McpAdapterError("OUTPUT_URL_BLOCKED", errorMessage(error), { category: "invalid-request", status: 400 });
  }
  return parsed.toString();
}

export function guessOutputMime(rawUrl: string, kind: MediaKind | "3d"): string {
  const path = new URL(rawUrl).pathname.toLowerCase();
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".mp4")) return "video/mp4";
  if (path.endsWith(".webm")) return "video/webm";
  if (path.endsWith(".mov")) return "video/quicktime";
  if (path.endsWith(".mp3")) return "audio/mpeg";
  if (path.endsWith(".wav")) return "audio/wav";
  if (path.endsWith(".m4a")) return "audio/mp4";
  if (path.endsWith(".ogg")) return "audio/ogg";
  if (path.endsWith(".flac")) return "audio/flac";
  if (path.endsWith(".glb")) return "model/gltf-binary";
  if (kind === "video") return "video/mp4";
  if (kind === "audio") return "audio/mpeg";
  if (kind === "3d") return "model/gltf-binary";
  return "image/png";
}

export async function toMcpPollState(
  poll: MediaTaskPoll,
  kind: MediaKind,
  errorPrefix: string,
  assertTarget: AssertPublicTarget = assertPublicHttps,
): Promise<MediaJobState> {
  if (poll.status === "pending") return { status: "queued", pollAfterMs: 3_000 };
  if (poll.status === "running" || poll.status === "unknown") return { status: "running", pollAfterMs: 3_000 };
  if (poll.status === "canceled") return { status: "canceled" };
  if (poll.status === "failed") {
    return { status: "failed", error: normalizeMcpMediaError(new Error(poll.detail ?? "MCP task failed"), errorPrefix) };
  }
  if (poll.outputUrls.length === 0) {
    return {
      status: "failed",
      error: { code: errorPrefix + "_NO_OUTPUT", message: "MCP task succeeded without an output URL", retryable: false, category: "upstream" },
    };
  }
  const outputs: MediaOutput[] = [];
  for (const rawUrl of poll.outputUrls) {
    const safeUrl = await validateOutputUrl(rawUrl, assertTarget);
    outputs.push({ kind, url: safeUrl, mimeType: guessOutputMime(safeUrl, kind) });
  }
  return { status: "succeeded", outputs };
}
