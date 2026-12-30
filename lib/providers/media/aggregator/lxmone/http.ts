import { isIP } from "node:net";
import type { MediaAdapterContext } from "../../contract.js";
import { isCloudMetadataIp, isPrivateOrNonPublicIp } from "../../custom/ssrf.js";
import { scrubKeyShapes } from "../../direct/l3-http.js";
import { adapterError, categoryForStatus, invalidRequest, normalizeAdapterError } from "../shared/errors.js";
import { asRecord, asString, readBody, redactSecret, type VendorErrorView } from "../shared/http.js";

export const LXMONE_PREFIX = "LXMONE";
export const LXMONE_ORIGIN = "https://lxmone.xyz";
export const LXMONE_BASE_URL = "https://lxmone.xyz/v1";
export const DEFAULT_VIDEO_POLL_MS = 5_000;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_CONTENT_REDIRECTS = 5;
const MAX_CONTENT_BYTES = 512 * 1024 * 1024;
const MAX_MESSAGE = 500;

const BLOCKED_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
]);

export function redactLxmone(text: string, apiKey?: string): string {
  return scrubKeyShapes(redactSecret(text, apiKey)).slice(0, MAX_MESSAGE);
}

/** Fixed https://lxmone.xyz/v1 origin; refuses cross-host or insecure overrides so keys never leak. */
export function resolveLxmoneBaseUrl(ctx: MediaAdapterContext): string {
  if (!ctx.baseUrl) return LXMONE_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(ctx.baseUrl.trim());
  } catch {
    throw invalidRequest(LXMONE_PREFIX, "Invalid lxmone.xyz base URL", "INVALID_BASE_URL");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== LXMONE_ORIGIN ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    normalizedPath !== "/v1"
  ) {
    throw invalidRequest(LXMONE_PREFIX, "lxmone.xyz base URL must be https://lxmone.xyz/v1", "INVALID_BASE_URL");
  }
  return LXMONE_BASE_URL;
}

export function requireLxmoneKey(ctx: MediaAdapterContext): string {
  const key = ctx.apiKey?.trim();
  if (!key) {
    throw adapterError({
      prefix: LXMONE_PREFIX,
      category: "auth",
      reason: "AUTH",
      status: 401,
      message: "lxmone.xyz API key is not configured",
      retryable: false,
    });
  }
  return key;
}

export function assertSafeHttpsUrl(rawUrl: string, apiKey: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "INVALID_URL", message: `Invalid ${label} URL`, retryable: false });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  const ipFamily = isIP(host);
  const blockedIp = (ipFamily === 4 || ipFamily === 6)
    && (isCloudMetadataIp(host, ipFamily) || isPrivateOrNonPublicIp(host, ipFamily));
  const secretLeak = apiKey.length >= 6 && rawUrl.includes(apiKey);
  if (
    parsed.protocol !== "https:" ||
    !host ||
    host.includes("%") ||
    parsed.username ||
    parsed.password ||
    BLOCKED_HOSTS.has(host) ||
    host.endsWith(".localhost") ||
    blockedIp ||
    secretLeak
  ) {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "UNSAFE_URL", message: `Blocked unsafe ${label} URL`, retryable: false });
  }
  return parsed.toString();
}

export function parseRetryAfterMs(headerValue: string | null, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, dateMs - nowMs));
  }
  return undefined;
}

export function readLxmoneError(body: unknown, status: number): VendorErrorView {
  const root = asRecord(body);
  const nested = asRecord(root.error);
  const message = asString(nested.message) ?? asString(root.message) ?? (typeof root.error === "string" ? root.error : undefined);
  const code = `${asString(nested.code) ?? ""} ${asString(nested.type) ?? ""} ${asString(root.code) ?? ""}`.toLowerCase();
  if (/content_policy|moderation|safety|policy_violation|rejected/.test(code)) {
    return { message, reason: "MODERATION", category: "moderation", retryable: false };
  }
  if (/insufficient_quota|insufficient_balance|insufficient_credit|billing/.test(code) || status === 402) {
    return { message, reason: "INSUFFICIENT_CREDIT", category: "quota", retryable: false };
  }
  if (status === 401 || status === 403) return { message, reason: "AUTH", category: "auth", retryable: false };
  if (status === 429) return { message, reason: "RATE_LIMITED", category: "rate-limit", retryable: true };
  return { message };
}

export function buildLxmoneHttpError(status: number, body: unknown, apiKey: string) {
  const view = readLxmoneError(body, status);
  const fallback = typeof body === "string" && body.trim() ? body.trim() : `lxmone.xyz HTTP ${status}`;
  return adapterError({
    prefix: LXMONE_PREFIX,
    category: view.category ?? categoryForStatus(status),
    reason: view.reason,
    status,
    retryable: view.retryable,
    message: redactLxmone(view.message ?? fallback, apiKey),
  });
}

export interface LxmoneRequestOptions {
  method: "GET" | "POST";
  path: string;
  headers?: Record<string, string>;
  json?: unknown;
  form?: FormData;
  allowPollBackoff?: boolean;
}

export type LxmoneJsonResult =
  | { kind: "ok"; body: unknown }
  | { kind: "backoff"; pollAfterMs: number; detail: string };

/** Sends a single auth JSON/FormData request with redirect: "error" and strict secret redaction. */
export async function lxmoneFetchJson(ctx: MediaAdapterContext, opts: LxmoneRequestOptions): Promise<LxmoneJsonResult> {
  const apiKey = requireLxmoneKey(ctx);
  const url = `${resolveLxmoneBaseUrl(ctx)}${opts.path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    ...(opts.headers ?? {}),
  };
  let body: RequestInit["body"] | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form !== undefined) {
    body = opts.form;
  }
  const init: RequestInit = {
    method: opts.method,
    headers,
    redirect: "error",
    ...(body !== undefined ? { body } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
  let res: Response;
  try {
    res = await ctx.fetch(url, init);
  } catch (error) {
    const normalized = normalizeAdapterError(LXMONE_PREFIX, error);
    throw adapterError({
      prefix: LXMONE_PREFIX,
      category: normalized.category,
      reason: normalized.code.slice(LXMONE_PREFIX.length + 1),
      message: redactLxmone(normalized.message, apiKey),
      retryable: normalized.retryable,
    });
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "REDIRECT_BLOCKED", status: res.status, message: "Redirects are blocked on lxmone.xyz API endpoints", retryable: false });
  }
  if (opts.allowPollBackoff && (res.status === 429 || res.status === 409)) {
    await res.body?.cancel().catch(() => undefined);
    const pollAfterMs = res.status === 429 ? (parseRetryAfterMs(res.headers.get("retry-after")) ?? DEFAULT_VIDEO_POLL_MS) : DEFAULT_VIDEO_POLL_MS;
    const detail = res.status === 429 ? "Rate limited; waiting Retry-After" : "Video status busy; backing off";
    return { kind: "backoff", pollAfterMs, detail };
  }
  const parsed = await readBody(res);
  if (!res.ok) throw buildLxmoneHttpError(res.status, parsed, apiKey);
  if (typeof parsed === "string") {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "BAD_RESPONSE", message: "lxmone.xyz returned a non-JSON response", retryable: false });
  }
  return { kind: "ok", body: parsed };
}

/** Validates MP4 ISO BMFF ("ftyp" box at offset 4..7) or WebM EBML header. */
export function hasValidVideoSignature(bytes: Uint8Array, mimeType: string): boolean {
  if (bytes.byteLength < 12) return false;
  const isMp4 = bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
  if (isMp4) return true;
  if (mimeType === "video/webm") {
    return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  }
  return false;
}

export type ContentFallbackResult =
  | { kind: "ok"; bytes: Uint8Array; mimeType: string }
  | { kind: "backoff"; pollAfterMs: number; detail: string };

/**
 * Fallback download via GET /v1/videos/{id}/content using redirect: "manual".
 * Authorization is sent only to https://lxmone.xyz and stripped on every CDN hop.
 */
export async function downloadVideoContentFallback(
  ctx: MediaAdapterContext,
  jobId: string,
): Promise<ContentFallbackResult> {
  const apiKey = requireLxmoneKey(ctx);
  let currentUrl = `${resolveLxmoneBaseUrl(ctx)}/videos/${encodeURIComponent(jobId)}/content`;
  let res: Response | undefined;
  for (let hop = 0; hop <= MAX_CONTENT_REDIRECTS; hop += 1) {
    const parsedCurrent = new URL(currentUrl);
    const headers: Record<string, string> = hop === 0 && parsedCurrent.origin === LXMONE_ORIGIN
      ? { Authorization: `Bearer ${apiKey}` }
      : {};
    res = await ctx.fetch(parsedCurrent.toString(), {
      method: "GET",
      headers,
      redirect: "manual",
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")?.trim();
      await res.body?.cancel().catch(() => undefined);
      if (!location) {
        throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "BAD_REDIRECT", message: "Video content redirect missing Location header", retryable: false });
      }
      if (hop === MAX_CONTENT_REDIRECTS) {
        throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "TOO_MANY_REDIRECTS", message: "Video content download exceeded redirect limit", retryable: false });
      }
      const next = new URL(location, parsedCurrent);
      currentUrl = assertSafeHttpsUrl(next.toString(), apiKey, "video content redirect");
      continue;
    }
    break;
  }
  if (!res) throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "BAD_RESPONSE", message: "Video content request returned no response", retryable: false });
  if (res.status === 429 || res.status === 409) {
    await res.body?.cancel().catch(() => undefined);
    const pollAfterMs = res.status === 429 ? (parseRetryAfterMs(res.headers.get("retry-after")) ?? DEFAULT_VIDEO_POLL_MS) : DEFAULT_VIDEO_POLL_MS;
    return { kind: "backoff", pollAfterMs, detail: res.status === 429 ? "Rate limited on video content; backing off" : "Video content not ready; backing off" };
  }
  if (!res.ok) throw buildLxmoneHttpError(res.status, await readBody(res), apiKey);
  const contentType = (res.headers.get("content-type") ?? "video/mp4").split(";")[0]!.trim().toLowerCase();
  if (contentType.startsWith("text/") || contentType.includes("json") || contentType.includes("html")) {
    await res.body?.cancel().catch(() => undefined);
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "INVALID_VIDEO", message: `Unexpected video content-type: ${contentType}`, retryable: false });
  }
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_CONTENT_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "OUTPUT_TOO_LARGE", message: "Video content exceeds download size limit", retryable: false });
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_CONTENT_BYTES) {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "OUTPUT_TOO_LARGE", message: "Video content exceeds download size limit", retryable: false });
  }
  const mimeType = contentType === "video/webm" ? "video/webm" : "video/mp4";
  if (!hasValidVideoSignature(bytes, mimeType)) {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "INVALID_VIDEO", message: "Video content failed MP4 container validation", retryable: false });
  }
  return { kind: "ok", bytes, mimeType };
}
