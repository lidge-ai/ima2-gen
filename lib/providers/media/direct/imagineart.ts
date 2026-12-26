/**
 * ImagineArt direct adapter (platform.imagine.art/docs, read 2026-12-17).
 * Generation is asynchronous: POST /v1/image/generate answers 202 with a
 * generation id, then GET /v1/generations/{id}/status is polled until the
 * generation completes or fails. The shared runner materializes outputs as
 * soon as they are ready, without inventing a fixed URL expiry.
 */
import type { MediaAdapterContext, MediaJobRef, MediaJobState, MediaProviderAdapter, MediaSubmitRequest } from "../contract.js";
import { fail, makeError, normalizeUnknownError, MediaAdapterError } from "./_l4kit/errors.js";
import { asRecord, httpError, readBody, readString, type ResponseBody } from "./_l4kit/http.js";
import { findModel, readVendorOptions, refuseUnsupportedFields, requireApiKey, requirePrompt, requireSingleOutput, requireTask } from "./_l4kit/request.js";
import { IMAGINEART_MODELS } from "./imagineartModels.js";

const P = "IMAGINEART";
const LABEL = "ImagineArt";
function base(ctx: MediaAdapterContext): string {
  return (ctx.baseUrl ?? "https://api.imagine.art/v1").replace(/\/+$/, "");
}

function headers(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}`, accept: "application/json", "content-type": "application/json" };
}

async function call(ctx: MediaAdapterContext, path: string, init: RequestInit, key: string): Promise<ResponseBody> {
  let res: Response;
  let body: ResponseBody;
  try {
    res = await ctx.fetch(`${base(ctx)}${path}`, { ...init, ...(ctx.signal ? { signal: ctx.signal } : {}), redirect: "error" });
    body = await readBody(res);
  } catch (error) {
    throw new MediaAdapterError(normalizeUnknownError(P, error, [key]));
  }
  if (!res.ok) {
    const override = res.status === 422
      ? { reason: "MODERATED", category: "moderation" as const, retryable: false }
      : undefined;
    throw httpError({ prefix: P, label: LABEL, status: res.status, body: { text: "", json: null }, secrets: [key], ...(override ? { override } : {}) });
  }
  const envelope = asRecord(body.json);
  if (envelope?.status !== "success" || !asRecord(envelope.data)) {
    fail(P, "BAD_RESPONSE", "Invalid ImagineArt response", { category: "upstream", retryable: false });
  }
  return body;
}

function dataOf(body: ResponseBody): Record<string, unknown> {
  return asRecord(asRecord(body.json)?.["data"]) ?? {};
}

async function submit(ctx: MediaAdapterContext, request: MediaSubmitRequest): Promise<MediaJobRef> {
  const key = requireApiKey(P, LABEL, ctx);
  const model = findModel(P, IMAGINEART_MODELS, request.model);
  requireTask(P, model, request);
  readVendorOptions(P, request, []);
  refuseUnsupportedFields(P, model, request);
  requireSingleOutput(P, request);
  if (request.inputs.length) fail(P, "UNSUPPORTED_PARAM", `${model.id} takes no input images`, { category: "invalid-request" });
  const prompt = requirePrompt(P, request);
  if ([...prompt].length > 2000) fail(P, "INVALID_PROMPT", "Prompt exceeds 2000 characters", { category: "invalid-request" });
  const input: Record<string, unknown> = { prompt };
  if (request.aspectRatio) input["aspect_ratio"] = request.aspectRatio;
  const body = await call(ctx, "/image/generate", {
    method: "POST",
    headers: headers(key),
    body: JSON.stringify({ model: model.upstreamId, input }),
  }, key);
  const id = readString(dataOf(body), "id");
  if (!id || id.includes(key) || !/^[A-Za-z0-9_-]+$/.test(id)) fail(P, "BAD_RESPONSE", "ImagineArt did not return a valid generation id", { category: "upstream", retryable: false });
  return { providerJobId: id, pollAfterMs: 3000 };
}

function failed(reason: string, message: string, state: string): MediaJobState {
  return { status: "failed", error: makeError(P, reason, message, { category: "upstream", retryable: false, providerState: state }) };
}

function completed(data: Record<string, unknown>, key: string): MediaJobState {
  const images = data["images"];
  if (!Array.isArray(images) || images.length !== 1) return failed("BAD_RESPONSE", "ImagineArt returned an unexpected output count", "completed");
  const outputs = [];
  for (const item of images) {
    const url = readString(asRecord(item), "url");
    let parsed: URL | undefined;
    try { parsed = url ? new URL(url) : undefined; } catch { parsed = undefined; }
    if (!url || parsed?.protocol !== "https:" || parsed.username || parsed.password || url.includes(key)) return failed("BAD_RESPONSE", "ImagineArt returned an invalid output URL", "completed");
    outputs.push({
      kind: "image" as const,
      url,
      downloadPolicy: { enforceSsrf: true },
      mimeType: "application/octet-stream",
    });
  }
  return { status: "succeeded", outputs };
}

async function poll(ctx: MediaAdapterContext, job: MediaJobRef): Promise<MediaJobState> {
  const key = requireApiKey(P, LABEL, ctx);
  if (!/^[A-Za-z0-9_-]+$/.test(job.providerJobId)) fail(P, "BAD_JOB_REF", "Invalid generation ID", { category: "invalid-request" });
  const body = await call(ctx, `/generations/${job.providerJobId}/status`, { method: "GET", headers: headers(key) }, key);
  const data = dataOf(body);
  if (data.id !== job.providerJobId) return failed("BAD_RESPONSE", "Unexpected generation ID", "unknown");
  const status = readString(data, "status") ?? "";
  if (status === "pending" || status === "processing") return { status: "running", pollAfterMs: 3000 };
  if (status === "completed") return completed(data, key);
  if (status === "failed") {
    return failed("GENERATION_FAILED", "ImagineArt generation failed", status);
  }
  return failed("UNEXPECTED_STATUS", "ImagineArt returned an unknown status", "unknown");
}

async function validateKey(ctx: MediaAdapterContext): Promise<{ ok: boolean; reason?: string }> {
  const key = ctx.apiKey?.trim();
  if (!key) return { ok: false, reason: "API key is not configured" };
  try {
    // A free read: the remaining credit balance for this key's organization.
    await call(ctx, "/usage/balance", { method: "GET", headers: headers(key) }, key);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: normalizeUnknownError(P, error, [key]).message };
  }
}

export const adapter: MediaProviderAdapter = {
  id: "imagineart",
  label: LABEL,
  route: "direct",
  errorPrefix: P,
  credential: { keyVocabulary: "imagineart", envVars: ["IMAGINE_API_KEY"], configKey: "imagineartApiKey", consoleUrl: "https://platform.imagine.art" },
  inputTransport: "url",
  listModels: () => IMAGINEART_MODELS,
  validateKey,
  submit,
  poll,
  normalizeError: (error) => normalizeUnknownError(P, error),
};
