import { responsesImageGate } from "./imageFeatureGate.js";
import { config } from "../config.js";
import { createOAuthRequestDeadline, OAuthJobAbort, oauthAbortError, withOAuthAbort } from "./oauthJobDeadline.js";
import { logEvent } from "./logger.js";
import { classifyUpstreamError, classifyUpstreamErrorCode } from "./errorClassify.js";
import { errInfo } from "./errInfo.js";
import { setJobPhase } from "./inflight.js";
import type { RouteRuntimeContext } from "./runtimeContext.js";
import {
  parseJson,
  parseStream,
  safeDiagnosticLabel,
  type FinalImageHandler,
  type ParsedResponsesResult,
} from "./responsesParse.js";
import { waitForOAuthReady } from "./oauthProxy.js";
import { oauthFetch } from "./codexBackend/index.js";
import { oauthEndpointLabel } from "./codexBackend/endpoint.js";
import { oauthRateLimitFields, oauthRateLimitRetryConfig } from "./oauthRateLimit.js";
import { apiSafetyFields } from "./safetyIdentifier.js";
import { coerceReasoningEffortForModel } from "./imageModels.js";

interface MakeErrorOptions {
  status?: number | undefined;
  code?: string | undefined;
  cause?: unknown | undefined;
  [key: string]: unknown;
}

export interface ResponsesError extends Error {
  status: number;
  code: string;
  cause?: unknown | undefined;
  [key: string]: unknown;
}

const RESPONSES_ERROR_MARKER = "ima2ResponsesError";

export function makeError(message: string, { status = 500, code = "RESPONSES_IMAGE_ERROR", cause, ...rest }: MakeErrorOptions = {}): ResponsesError {
  const err = new Error(message) as ResponsesError;
  err.status = status;
  err.code = code;
  if (cause) err.cause = cause;
  Object.assign(err, rest);
  Object.defineProperty(err, RESPONSES_ERROR_MARKER, { value: true });
  return err;
}

export interface UpstreamError {
  message: string;
  code: string | null;
  type: string | null;
  param: string | null;
}

export function parseOpenAIErrorBody(text: string): UpstreamError | null {
  try {
    const parsed = JSON.parse(text);
    const error = parsed?.error || {};
    return {
      message: typeof error.message === "string" && error.message ? error.message : "OpenAI request failed",
      code: safeDiagnosticLabel(error.code),
      type: safeDiagnosticLabel(error.type),
      param: safeDiagnosticLabel(error.param),
    };
  } catch {
    return null;
  }
}

export function normalizedCode(upstream: UpstreamError | null | undefined) {
  // The in-process GPT OAuth client reports a missing or unrefreshable ChatGPT session this way.
  if (upstream?.code === "OAUTH_SESSION_REQUIRED") return "AUTH_CHATGPT_EXPIRED";
  const byCode = classifyUpstreamErrorCode(upstream?.code);
  if (byCode !== "UNKNOWN") return byCode;
  const byType = classifyUpstreamErrorCode(upstream?.type);
  if (byType !== "UNKNOWN") return byType;
  const byMessage = classifyUpstreamError(upstream?.message);
  return byMessage !== "UNKNOWN" ? byMessage : "RESPONSES_IMAGE_ERROR";
}

/**
 * Client-safe wording for an upstream 4xx. `endpoint` is the host:port of an external GPT OAuth
 * endpoint (IMA2_NO_OAUTH_PROXY); its rejections name that endpoint, since it may have refused
 * the request before OpenAI ever saw it.
 */
export function safeUpstreamClientMessage(upstream: UpstreamError | null | undefined, status: number, endpoint?: string | null) {
  const code = normalizedCode(upstream);
  const rejecter = endpoint ? `The OAuth endpoint at ${endpoint}` : "OpenAI";
  if (code === "AUTH_CHATGPT_EXPIRED") return "ChatGPT sign-in is missing or expired. Run `ima2 gpt login`.";
  if (code === "AUTH_API_KEY_INVALID") return "API key is invalid or unavailable.";
  if (code === "MODERATION_REFUSED") return "OpenAI refused the image request for safety reasons.";
  if (upstream?.code === "image_generation_user_error" || upstream?.type === "image_generation_user_error") {
    return "OpenAI rejected the image request. Check the image settings, prompt and input images.";
  }
  if (code === "INVALID_REQUEST") {
    return upstream?.param
      ? `${rejecter} rejected the image request parameters.`
      : `${rejecter} rejected the image request.`;
  }
  if (status === 401 || status === 403) return "OpenAI authentication failed.";
  if (status === 429) return "OpenAI rate limited the image request.";
  return `${rejecter} rejected the image request.`;
}

/**
 * Rate-limit kind and wait hint for a rejected GPT OAuth call, read from the raw upstream text
 * before the client message is redacted. Only the kind and a number leave this function.
 */
function rateLimitFieldsOf(ctx: RouteRuntimeContext, res: Response, upstream: UpstreamError | null, text: string) {
  const raw = upstream ? [upstream.message, upstream.code, upstream.type].filter(Boolean).join(" ") : text.slice(0, 2000);
  const { maxDelayMs } = oauthRateLimitRetryConfig(ctx?.config?.oauth?.rateLimitRetry);
  return oauthRateLimitFields(res.status, raw, res.headers, maxDelayMs);
}

export function apiAuthorizationHeader(apiKey: string | undefined) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key) {
    throw makeError("API key is required for API provider image generation", {
      status: 401,
      code: "API_KEY_REQUIRED",
    });
  }
  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw makeError("API key contains invalid characters.", {
      status: 401,
      code: "AUTH_API_KEY_INVALID",
    });
  }
  return `Bearer ${key}`;
}

export function isKnownResponsesError(value: unknown) {
  return Boolean(
    value &&
    typeof value === "object" &&
    (value as { ima2ResponsesError?: unknown | undefined }).ima2ResponsesError === true,
  );
}

async function getEndpoint(ctx: RouteRuntimeContext, provider: string | undefined, signal?: AbortSignal | null) {
  if (provider === "api") {
    return {
      url: "https://api.openai.com/v1/responses",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: apiAuthorizationHeader(ctx.apiKey),
      },
    };
  }
  await waitForOAuthReady(ctx, signal);
  // GPT OAuth: path only; oauthFetch picks the in-process Codex client or the configured proxy.
  return {
    url: null,
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
  };
}

function requestResponses(ctx: RouteRuntimeContext, url: string | null, init: RequestInit): Promise<Response> {
  return url ? fetch(url, init) : oauthFetch(ctx, "/v1/responses", init);
}

export interface PostResponsesArgs {
  ctx: RouteRuntimeContext;
  provider: string | undefined;
  scope: string;
  payload: unknown;
  requestId?: string | null | undefined;
  maxImages?: number | undefined;
  signal?: AbortSignal | null | undefined;
  onPartialImage?: ((partial: { b64: string | undefined; index: number | null | undefined }) => void) | null;
  onFinalImage?: FinalImageHandler | null | undefined;
}

function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  const only = signals[0];
  if (signals.length === 1 && only) return only;
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

type TransportWait = <T>(run: () => Promise<T>) => Promise<T>;

export function transportLifetime(ctx: RouteRuntimeContext, provider: string | undefined, parent?: AbortSignal | null) {
  if (provider !== "api") {
    const lifetime = createOAuthRequestDeadline(
      ctx.config?.oauth?.generationTimeoutMs ?? config.oauth.generationTimeoutMs, parent,
    );
    return { ...lifetime, wait: <T>(run: () => Promise<T>) => withOAuthAbort(run, lifetime.signal) };
  }
  // Preserve API's original scheduling (including negative values) and unraced callbacks.
  const timeoutMs = ctx?.config?.oauth?.generationTimeoutMs || 400 * 1000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: parent ? combineAbortSignals([controller.signal, parent]) : controller.signal,
    wait: <T>(run: () => Promise<T>) => run(),
    dispose: () => clearTimeout(timer),
  };
}

export function transportAbortError(error: unknown, signal: AbortSignal, provider?: string, parent?: AbortSignal | null) {
  if (provider === "api") {
    return parent?.aborted
      ? makeError("Generation canceled", { status: 499, code: "GENERATION_CANCELED", cause: error })
      : makeError("Responses image generation timed out", { status: 504, code: "RESPONSES_IMAGE_TIMEOUT", cause: error });
  }
  const aborted = signal.aborted ? oauthAbortError(signal) : new OAuthJobAbort("request-timeout");
  return makeError(aborted.message, { status: aborted.status, code: aborted.code, cause: error });
}

async function readResponses(res: Response, args: PostResponsesArgs, wait: TransportWait) {
  const { ctx, provider, scope, requestId, maxImages = 1, onPartialImage = null, onFinalImage = null } = args;
  logEvent(scope, "response", { requestId, provider, status: res.status, contentType: res.headers.get("content-type") });
  if (!res.ok) {
    const text = await wait(() => res.text());
    const upstream = parseOpenAIErrorBody(text);
    const rateLimit = provider === "api" ? {} : rateLimitFieldsOf(ctx, res, upstream, text);
    if (res.status >= 400 && res.status < 500 && upstream?.message) {
      const feature = provider === "api" ? responsesImageGate(res.status, upstream, args.payload) : null;
      const message = feature
        ? `OpenAI has not enabled ${feature} for this API key's organization or project.`
        : safeUpstreamClientMessage(upstream, res.status, provider === "api" ? null : oauthEndpointLabel(ctx));
      throw makeError(message, {
        status: res.status,
        code: feature ? "IMAGE_FEATURE_NOT_ENABLED" : normalizedCode(upstream),
        upstreamBodyChars: text.length,
        upstreamCode: upstream.code,
        upstreamType: upstream.type,
        upstreamParam: upstream.param,
        upstreamMessageRedacted: true,
        ...rateLimit,
      });
    }
    throw makeError(`${provider === "api" ? "OpenAI API" : "OAuth proxy"} returned ${res.status}`, {
      status: res.status,
      upstreamBodyChars: text.length,
      ...rateLimit,
    });
  }
  if (requestId) setJobPhase(requestId, "streaming");
  const contentType = res.headers.get("content-type") || "";
  return contentType.includes("text/event-stream")
    ? await wait(() => parseStream(res, { requestId, scope, maxImages, onPartialImage, onFinalImage }))
    : await wait(() => parseJson(res, maxImages));
}

export async function postResponses(args: PostResponsesArgs): Promise<ParsedResponsesResult> {
  const { ctx, provider, payload, signal = null } = args;
  const { url, headers } = await getEndpoint(ctx, provider, signal);
  const body = payload && typeof payload === "object" && !Array.isArray(payload)
    ? { ...payload, ...apiSafetyFields(provider, ctx.config) }
    : payload;
  if (body && typeof body === "object" && "model" in body && typeof body.model === "string" && "reasoning" in body && body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)) {
    const reasoning = body.reasoning as Record<string, unknown>;
    if (typeof reasoning.effort === "string") {
      body.reasoning = { ...reasoning, effort: coerceReasoningEffortForModel(body.model, reasoning.effort) };
    }
  }
  const lifetime = transportLifetime(ctx, provider, signal);
  try {
    const res = await lifetime.wait(() => requestResponses(ctx, url, {
      method: "POST", headers: headers as Record<string, string>,
      signal: lifetime.signal, body: JSON.stringify(body),
    }));
    return await readResponses(res, args, lifetime.wait);
  } catch (e) {
    const err = errInfo(e);
    if (err.name === "AbortError") throw transportAbortError(err.raw, lifetime.signal, provider, signal);
    if (isKnownResponsesError(err.raw)) throw err.raw;
    throw makeError("Responses request failed before receiving a response", {
      status: 502, code: "NETWORK_FAILED", errorName: err.name, upstreamMessageRedacted: true,
    });
  } finally {
    lifetime.dispose();
  }
}

export interface PostOAuthImagesArgs {
  ctx: RouteRuntimeContext;
  scope: string;
  kind: "generations" | "edits";
  /** JSON body for /v1/images/generations. */
  json?: Record<string, unknown> | undefined;
  /** Multipart body for /v1/images/edits. */
  form?: FormData | undefined;
  requestId?: string | null | undefined;
  signal?: AbortSignal | null | undefined;
}

export interface OAuthImagesResult {
  images: Array<{ b64: string }>;
  usage: Record<string, number> | null;
  background: string | null;
  outputFormat: string | null;
}

/**
 * Render through the GPT OAuth Images API (gpt-image-2 on the ChatGPT backend, called in
 * process by lib/codexBackend). Shares postResponses' endpoint readiness, timeout, cancellation and upstream
 * error classification so OAuth failures surface with the same codes as before.
 */
async function readOAuthImages(res: Response, args: PostOAuthImagesArgs, wait: TransportWait): Promise<OAuthImagesResult> {
  const { ctx, scope, kind, requestId } = args;
  logEvent(scope, "images_response", { requestId, kind, status: res.status });
  const text = await wait(() => res.text());
  if (!res.ok) {
    const upstream = parseOpenAIErrorBody(text);
    const rateLimit = rateLimitFieldsOf(ctx, res, upstream, text);
    if (res.status >= 400 && res.status < 500 && upstream?.message) {
      throw makeError(safeUpstreamClientMessage(upstream, res.status, oauthEndpointLabel(ctx)), {
        status: res.status,
        code: normalizedCode(upstream),
        upstreamBodyChars: text.length,
        upstreamCode: upstream.code,
        upstreamType: upstream.type,
        upstreamParam: upstream.param,
        upstreamMessageRedacted: true,
        ...rateLimit,
      });
    }
    throw makeError(`GPT OAuth returned ${res.status}`, { status: res.status, upstreamBodyChars: text.length, ...rateLimit });
  }
  let parsed: { data?: Array<{ b64_json?: unknown }>; usage?: Record<string, number>; background?: unknown; output_format?: unknown };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeError("GPT OAuth returned a non-JSON image response", { status: 502, upstreamBodyChars: text.length });
  }
  const images = (Array.isArray(parsed.data) ? parsed.data : [])
    .map((item) => (typeof item?.b64_json === "string" && item.b64_json ? { b64: item.b64_json } : null))
    .filter((item): item is { b64: string } => item !== null);
  logEvent(scope, "images_end", { requestId, kind, imageCount: images.length });
  return {
    images,
    usage: parsed.usage && typeof parsed.usage === "object" ? parsed.usage : null,
    background: typeof parsed.background === "string" ? parsed.background : null,
    outputFormat: typeof parsed.output_format === "string" ? parsed.output_format : null,
  };
}

export async function postOAuthImages(args: PostOAuthImagesArgs): Promise<OAuthImagesResult> {
  const { ctx, kind, json, form, signal = null } = args;
  await waitForOAuthReady(ctx, signal);
  const lifetime = transportLifetime(ctx, "oauth", signal);
  try {
    const res = await lifetime.wait(() => oauthFetch(ctx, `/v1/images/${kind}`, {
      method: "POST",
      ...(json ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) } : { body: form ?? null }),
      signal: lifetime.signal,
    }));
    return await readOAuthImages(res, args, lifetime.wait);
  } catch (e) {
    const err = errInfo(e);
    if (err.name === "AbortError") throw transportAbortError(err.raw, lifetime.signal);
    if (isKnownResponsesError(err.raw)) throw err.raw;
    throw makeError("OAuth image request failed before receiving a response", {
      status: 502, code: "NETWORK_FAILED", errorName: err.name, upstreamMessageRedacted: true,
    });
  } finally {
    lifetime.dispose();
  }
}
