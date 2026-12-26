/** Stability retired its image API on 2026-12-10. Keep polling old job references.
 * Stable Audio 2.5 answers with bytes, while 3 returns an asynchronous job ID.
 * https://docs.stability.ai/release-notes
 */
import type {
  MediaAdapterContext, MediaJobRef, MediaJobState, MediaKind, MediaProviderAdapter, MediaSubmitRequest,
} from "../contract.js";
import { fail, makeError, MediaAdapterError, normalizeUnknownError, redactedTransportError } from "./_l4kit/errors.js";
import { asRecord, httpError, readBody, readString } from "./_l4kit/http.js";
import { findModel, requireApiKey } from "./_l4kit/request.js";
import { byteResultRef, isSyncRef, readSyncResult } from "./_l4kit/syncJobs.js";
import { buildStabilityBody } from "./stabilityBody.js";
import { STABILITY_MODELS } from "./stabilityModels.js";

/**
 * Direct image and 3D endpoints move to Comfy for individual users on this
 * date; audio stays. https://kb.stability.ai/knowledge-base/transitioning-stability-ai-image-3d-api-endpoints-to-comfyui
 */
export const STABILITY_IMAGE_SUNSET = "2026-12-10";

const PREFIX = "STABILITY";
const LABEL = "Stability AI";
const JOB_ID = /^[a-zA-Z0-9_-]+$/;

function base(ctx: MediaAdapterContext): string {
  return (ctx.baseUrl ?? "https://api.stability.ai").replace(/\/+$/, "");
}

function headers(key: string, accept: string): Record<string, string> {
  return { authorization: `Bearer ${key}`, accept };
}

async function send(ctx: MediaAdapterContext, url: string, init: RequestInit, key: string): Promise<Response> {
  try {
    return await ctx.fetch(url, { ...init, ...(ctx.signal ? { signal: ctx.signal } : {}) });
  } catch (error) {
    throw redactedTransportError(error, [key]);
  }
}

async function throwIfError(res: Response, key: string): Promise<void> {
  if (res.ok) return;
  const body = await readBody(res);
  const override = res.status === 403 ? { reason: "MODERATED", category: "moderation" as const, retryable: false } : undefined;
  throw httpError({ prefix: PREFIX, label: LABEL, status: res.status, body, secrets: [key], ...(override ? { override } : {}) });
}

function failure(reason: string, message: string, category: "unknown" | "moderation" | "upstream", state?: string): MediaJobState {
  const options = state ? { category, retryable: false, providerState: state } : { category, retryable: false };
  return { status: "failed", error: makeError(PREFIX, reason, message, options) };
}

export async function bytesResult(res: Response, kind: MediaKind): Promise<MediaJobState> {
  const finish = res.headers.get("finish-reason");
  if (finish === "CONTENT_FILTERED") return failure("MODERATED", "Stability filtered this result", "moderation", finish);
  if (finish && finish !== "SUCCESS") return failure("UNEXPECTED_STATUS", `Stability returned finish-reason ${finish}`, "unknown", finish);
  const mimeType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!mimeType.startsWith(`${kind}/`)) return failure("BAD_RESPONSE", `Stability returned ${mimeType || "no content type"} instead of ${kind} bytes`, "upstream");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0) return failure("BAD_RESPONSE", "Stability returned an empty result", "upstream");
  return { status: "succeeded", outputs: [{ kind, bytes, mimeType }] };
}

async function submit(ctx: MediaAdapterContext, request: MediaSubmitRequest): Promise<MediaJobRef> {
  const key = requireApiKey(PREFIX, LABEL, ctx);
  const model = findModel(PREFIX, STABILITY_MODELS, request.model);
  const built = buildStabilityBody(model, request);
  const accept = "audio/*";
  const res = await send(ctx, `${base(ctx)}${built.path}`, { method: "POST", headers: headers(key, accept), body: built.body }, key);
  await throwIfError(res, key);
  if (built.async && res.status === 202) {
    const id = readString(asRecord((await readBody(res)).json), "id");
    if (!id || !JOB_ID.test(id)) fail(PREFIX, "BAD_RESPONSE", "Stability response lacks a valid id", { category: "upstream", retryable: false });
    return { providerJobId: id, pollAfterMs: 2000, resume: { kind: model.kind } };
  }
  if (!built.async && res.status === 200) {
    const state = await bytesResult(res, model.kind);
    if (state.status === "failed") throw new MediaAdapterError(state.error);
    if (state.status === "succeeded") return byteResultRef(state.outputs);
  }
  return fail(PREFIX, "UNEXPECTED_STATUS", `Stability returned unexpected HTTP ${res.status}`, { category: "unknown", retryable: false });
}

async function poll(ctx: MediaAdapterContext, job: MediaJobRef): Promise<MediaJobState> {
  if (isSyncRef(job)) return readSyncResult(PREFIX, job);
  const kind = job.resume?.["kind"];
  if ((kind !== "image" && kind !== "audio") || !JOB_ID.test(job.providerJobId)) {
    fail(PREFIX, "BAD_JOB_REF", "Invalid Stability job reference", { category: "invalid-request", retryable: false });
  }
  const key = requireApiKey(PREFIX, LABEL, ctx);
  const route = kind === "audio" ? "/v2beta/audio/results/" : "/v2beta/results/";
  const res = await send(ctx, `${base(ctx)}${route}${job.providerJobId}`, { method: "GET", headers: headers(key, kind === "audio" ? "audio/*" : "*/*") }, key);
  await throwIfError(res, key);
  if (res.status === 202) return { status: "running" };
  if (res.status === 200) return bytesResult(res, kind);
  return failure("UNEXPECTED_STATUS", `Stability returned unexpected HTTP ${res.status}`, "unknown");
}

async function validateKey(ctx: MediaAdapterContext): Promise<{ ok: boolean; reason?: string }> {
  const key = ctx.apiKey?.trim();
  if (!key) return { ok: false, reason: "API key is not configured" };
  const res = await send(ctx, `${base(ctx)}/v1/user/balance`, { method: "GET", headers: headers(key, "application/json") }, key);
  if (res.ok) return { ok: true };
  const body = await readBody(res);
  return { ok: false, reason: httpError({ prefix: PREFIX, label: LABEL, status: res.status, body, secrets: [key] }).message };
}

export const adapter: MediaProviderAdapter = {
  id: "stability",
  label: LABEL,
  route: "direct",
  errorPrefix: PREFIX,
  credential: { keyVocabulary: "stability", envVars: ["STABILITY_API_KEY"], configKey: "stabilityApiKey", consoleUrl: "https://platform.stability.ai/dashboard/api-keys" },
  inputTransport: "inline",
  listModels: () => STABILITY_MODELS,
  validateKey,
  submit,
  poll,
  normalizeError: (error) => normalizeUnknownError(PREFIX, error),
};
