/**
 * lxmone.xyz BYOK media aggregator adapter (image + video).
 *
 * Opt-in only: disabled until LXMONE_API_KEY (or config lxmoneApiKey) is set.
 * Fixed base URL https://lxmone.xyz/v1 (Bearer auth, docs: https://lxmone.xyz/docs/).
 * - Auth probe: GET /v1/models (redirect: "error", key redacted)
 * - Image: POST /v1/images/generations (JSON) and POST /v1/images/edits (multipart FormData)
 * - Video: single-attempt billable POST /v1/videos (Idempotency-Key, redirect: "error"),
 *   poll GET /v1/videos/{id} (429 Retry-After & 409 backoff, terminal halt on failed/unverified/
 *   cancelled/canceled/expired/rejected), and /v1/videos/{id}/content fallback with
 *   redirect: "manual", stripped Authorization on CDN hops, HTTPS-only URLs, and MP4 validation.
 */
import { randomUUID } from "node:crypto";
import type {
  MediaAdapterContext, MediaInput, MediaJobRef, MediaJobState, MediaOutput, MediaProviderAdapter, MediaSubmitRequest,
} from "../contract.js";
import { fromBase64, parkSyncResult, scrubKeyShapes, takeSyncResult } from "../direct/l3-http.js";
import { adapterError, invalidRequest, normalizeAdapterError } from "./shared/errors.js";
import { asArray, asNumber, asRecord, asString } from "./shared/http.js";
import { checkVendorOptions, inputToUrl, inputsWithRole, mimeFromUrl, requirePrompt, requireTask } from "./shared/inputs.js";
import { LXMONE_CATALOG, LXMONE_DOCS_URL, LXMONE_SPECS, type LxmoneModelMeta } from "./lxmone/catalog.js";
import {
  DEFAULT_VIDEO_POLL_MS,
  LXMONE_ORIGIN,
  LXMONE_PREFIX,
  assertSafeHttpsUrl,
  downloadVideoContentFallback,
  lxmoneFetchJson,
  redactLxmone,
  requireLxmoneKey,
} from "./lxmone/http.js";

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_.:-]+$/;
const QUEUED_STATES: ReadonlySet<string> = new Set(["queued", "pending", "submitted", "created"]);
const RUNNING_STATES: ReadonlySet<string> = new Set(["in_progress", "running", "processing", "generating", "rendering"]);
const CANCELED_STATES: ReadonlySet<string> = new Set(["cancelled", "canceled"]);
const TERMINAL_FAILED_STATES: ReadonlySet<string> = new Set(["failed", "error", "unverified", "expired", "rejected"]);
const COMPLETED_STATES: ReadonlySet<string> = new Set(["completed", "succeeded", "done"]);

function findEntry(modelId: string): LxmoneModelMeta {
  const entry = LXMONE_CATALOG.find((item) => item.spec.id === modelId);
  if (!entry) throw invalidRequest(LXMONE_PREFIX, `Model ${modelId} is not available on lxmone.xyz`, "MODEL_UNSUPPORTED");
  return entry;
}

function assertListed<T>(name: string, value: T | undefined, allowed: readonly T[] | undefined): void {
  if (value === undefined) return;
  if (!allowed || !allowed.includes(value)) {
    throw invalidRequest(LXMONE_PREFIX, `Unsupported ${name}: ${String(value)}`, "UNSUPPORTED_PARAM");
  }
}

function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return "image/webp";
  return "image/png";
}

function validateCommon(entry: LxmoneModelMeta, request: MediaSubmitRequest): string {
  const { spec } = entry;
  requireTask(LXMONE_PREFIX, spec, request);
  checkVendorOptions(LXMONE_PREFIX, request.vendorOptions, new Set());
  if (request.negativePrompt !== undefined || request.seed !== undefined || request.quality !== undefined) {
    throw invalidRequest(LXMONE_PREFIX, `${spec.id} does not support negativePrompt, seed, or quality on lxmone.xyz`, "UNSUPPORTED_PARAM");
  }
  assertListed("resolution", request.resolution, spec.params.resolutions);
  assertListed("aspectRatio", request.aspectRatio, spec.params.aspectRatios);
  return requirePrompt(LXMONE_PREFIX, request);
}

function validateImageInputs(entry: LxmoneModelMeta, request: MediaSubmitRequest): void {
  if (request.durationSec !== undefined || request.audio !== undefined) {
    throw invalidRequest(LXMONE_PREFIX, `${entry.spec.id} does not accept video parameters`, "UNSUPPORTED_PARAM");
  }
  if (request.count !== undefined && (!Number.isInteger(request.count) || request.count < 1 || request.count > 10)) {
    throw invalidRequest(LXMONE_PREFIX, "count must be an integer between 1 and 10", "UNSUPPORTED_PARAM");
  }
  if (request.task === "text-to-image") {
    if (request.inputs.length > 0) throw invalidRequest(LXMONE_PREFIX, "text-to-image takes no input images", "UNSUPPORTED_INPUT");
    return;
  }
  const sources = inputsWithRole(request, "source-image");
  const refs = inputsWithRole(request, "reference-image");
  const masks = inputsWithRole(request, "mask");
  if (sources.length !== 1) throw invalidRequest(LXMONE_PREFIX, "image-to-image requires exactly one source-image", "MISSING_INPUT");
  if (masks.length > 1 || (masks.length > 0 && !entry.supportsMask)) {
    throw invalidRequest(LXMONE_PREFIX, `${entry.spec.id} does not accept a mask input`, "UNSUPPORTED_INPUT");
  }
  const maxTotal = entry.spec.params.maxReferenceImages ?? 1;
  if (sources.length + refs.length > maxTotal || sources.length + refs.length + masks.length !== request.inputs.length) {
    throw invalidRequest(LXMONE_PREFIX, `${entry.spec.id} accepts at most ${maxTotal} image inputs`, "UNSUPPORTED_INPUT");
  }
  for (const input of request.inputs) {
    if (!input.bytes?.byteLength) throw invalidRequest(LXMONE_PREFIX, "image-to-image requires inline image bytes", "INVALID_INPUT");
  }
}

function parseImageOutputs(body: unknown, apiKey: string): MediaOutput[] {
  const items = asArray(asRecord(body).data);
  const outputs: MediaOutput[] = [];
  for (const raw of items) {
    const item = asRecord(raw);
    const b64 = asString(item.b64_json)?.trim();
    if (b64) {
      const bytes = fromBase64(b64);
      if (bytes.byteLength === 0) continue;
      outputs.push({ kind: "image", bytes, mimeType: sniffImageMime(bytes) });
      continue;
    }
    const url = asString(item.url)?.trim();
    if (url) {
      const safeUrl = assertSafeHttpsUrl(url, apiKey, "image output");
      outputs.push({ kind: "image", url: safeUrl, mimeType: mimeFromUrl(safeUrl, "image/png"), downloadPolicy: { enforceSsrf: true } });
    }
  }
  if (outputs.length === 0) {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "NO_OUTPUT", message: "lxmone.xyz returned no image outputs", retryable: false });
  }
  return outputs;
}

async function submitImage(ctx: MediaAdapterContext, entry: LxmoneModelMeta, request: MediaSubmitRequest, prompt: string): Promise<MediaJobRef> {
  validateImageInputs(entry, request);
  const apiKey = requireLxmoneKey(ctx);
  let res;
  if (request.task === "image-to-image") {
    const form = new FormData();
    form.append("model", entry.spec.upstreamId);
    form.append("prompt", prompt);
    if (request.resolution) form.append("size", request.resolution);
    if (request.aspectRatio) form.append("aspect_ratio", request.aspectRatio);
    if (request.count !== undefined) form.append("n", String(request.count));
    for (const input of request.inputs) {
      const blob = new Blob([new Uint8Array(input.bytes!)], { type: input.mimeType });
      form.append(input.role === "mask" ? "mask" : "image", blob, `${input.role}.png`);
    }
    res = await lxmoneFetchJson(ctx, { method: "POST", path: "/images/edits", form });
  } else {
    const json: Record<string, unknown> = { model: entry.spec.upstreamId, prompt };
    if (request.resolution) json.size = request.resolution;
    if (request.aspectRatio) json.aspect_ratio = request.aspectRatio;
    if (request.count !== undefined) json.n = request.count;
    res = await lxmoneFetchJson(ctx, { method: "POST", path: "/images/generations", json });
  }
  if (res.kind !== "ok") {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "BAD_RESPONSE", message: "Unexpected image backoff state", retryable: false });
  }
  return parkSyncResult(LXMONE_PREFIX, { status: "succeeded", outputs: parseImageOutputs(res.body, apiKey) });
}

function encodeVideoInput(entry: LxmoneModelMeta, input: MediaInput, apiKey: string): string {
  if (entry.publicHttpsInputsOnly) {
    if (!input.url || input.bytes) {
      throw invalidRequest(LXMONE_PREFIX, `${entry.spec.id} requires public HTTPS URLs for ${input.role}`, "INPUT_NOT_URL");
    }
    return assertSafeHttpsUrl(input.url, apiKey, input.role);
  }
  if (input.url) return assertSafeHttpsUrl(input.url, apiKey, input.role);
  return inputToUrl(LXMONE_PREFIX, input);
}

function buildVideoBody(entry: LxmoneModelMeta, request: MediaSubmitRequest, prompt: string, apiKey: string): Record<string, unknown> {
  const { spec } = entry;
  if (request.count !== undefined && request.count !== 1) {
    throw invalidRequest(LXMONE_PREFIX, "Video generation supports count=1 only", "UNSUPPORTED_PARAM");
  }
  assertListed("durationSec", request.durationSec, spec.params.durationsSec);
  if (request.audio === true && !spec.params.nativeAudio) {
    throw invalidRequest(LXMONE_PREFIX, `${spec.id} does not support native audio output on lxmone.xyz`, "UNSUPPORTED_PARAM");
  }
  const body: Record<string, unknown> = { model: spec.upstreamId, prompt };
  if (request.durationSec !== undefined) body.seconds = request.durationSec;
  if (request.resolution) body.resolution = request.resolution;
  if (request.aspectRatio) body.aspect_ratio = request.aspectRatio;
  if (request.audio !== undefined && spec.params.nativeAudio) body.generate_audio = request.audio;
  attachVideoInputs(entry, request, body, apiKey);
  return body;
}

function attachVideoInputs(entry: LxmoneModelMeta, request: MediaSubmitRequest, body: Record<string, unknown>, apiKey: string): void {
  if (request.task === "text-to-video") {
    if (request.inputs.length > 0) throw invalidRequest(LXMONE_PREFIX, "text-to-video takes no media inputs", "UNSUPPORTED_INPUT");
    return;
  }
  if (request.task === "image-to-video") {
    const first = inputsWithRole(request, "first-frame", "source-image");
    const last = inputsWithRole(request, "last-frame");
    if (first.length !== 1) throw invalidRequest(LXMONE_PREFIX, "image-to-video requires one first-frame image", "MISSING_INPUT");
    if (last.length > 1 || (last.length > 0 && !entry.supportsFirstLastFrame)) {
      throw invalidRequest(LXMONE_PREFIX, `${entry.spec.id} does not support last-frame control`, "UNSUPPORTED_INPUT");
    }
    if (first.length + last.length !== request.inputs.length) {
      throw invalidRequest(LXMONE_PREFIX, "Unsupported input role for image-to-video", "UNSUPPORTED_INPUT");
    }
    body.image_url = encodeVideoInput(entry, first[0]!, apiKey);
    if (last[0]) body.last_frame_url = encodeVideoInput(entry, last[0], apiKey);
    return;
  }
  const images = inputsWithRole(request, "reference-image");
  const videos = inputsWithRole(request, "reference-video");
  const audios = inputsWithRole(request, "reference-audio");
  if (request.inputs.length === 0 || images.length + videos.length + audios.length !== request.inputs.length) {
    throw invalidRequest(LXMONE_PREFIX, "reference-to-video requires reference-image, reference-video, or reference-audio inputs", "UNSUPPORTED_INPUT");
  }
  if (images.length > (entry.spec.params.maxReferenceImages ?? 0)) throw invalidRequest(LXMONE_PREFIX, "Too many reference images", "UNSUPPORTED_INPUT");
  if (videos.length > (entry.spec.params.maxReferenceVideos ?? 0)) throw invalidRequest(LXMONE_PREFIX, "Too many reference videos", "UNSUPPORTED_INPUT");
  if (audios.length > (entry.maxReferenceAudios ?? 0)) throw invalidRequest(LXMONE_PREFIX, "Too many reference audios", "UNSUPPORTED_INPUT");
  if (images.length > 0) body.reference_image_urls = images.map((i) => encodeVideoInput(entry, i, apiKey));
  if (videos.length > 0) body.reference_video_urls = videos.map((i) => encodeVideoInput(entry, i, apiKey));
  if (audios.length > 0) body.reference_audio_urls = audios.map((i) => encodeVideoInput(entry, i, apiKey));
}

async function submitVideo(ctx: MediaAdapterContext, entry: LxmoneModelMeta, request: MediaSubmitRequest, prompt: string): Promise<MediaJobRef> {
  const apiKey = requireLxmoneKey(ctx);
  const body = buildVideoBody(entry, request, prompt, apiKey);
  // Single-attempt billable submission with Idempotency-Key; never auto-retried inside the adapter.
  const res = await lxmoneFetchJson(ctx, {
    method: "POST",
    path: "/videos",
    headers: { "Idempotency-Key": randomUUID() },
    json: body,
  });
  if (res.kind !== "ok") {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "BAD_RESPONSE", message: "Unexpected submit response", retryable: false });
  }
  const data = asRecord(res.body);
  const nested = asRecord(data.data);
  const id = asString(data.id) ?? asString(data.task_id) ?? asString(data.job_id) ?? asString(nested.id);
  if (!id || !SAFE_JOB_ID_RE.test(id) || (apiKey.length >= 6 && id.includes(apiKey))) {
    throw adapterError({ prefix: LXMONE_PREFIX, category: "upstream", reason: "BAD_RESPONSE", message: "lxmone.xyz did not return a valid video job id", retryable: false });
  }
  return { providerJobId: id, pollAfterMs: DEFAULT_VIDEO_POLL_MS, resume: { kind: "video" } };
}

function extractDirectVideoUrl(data: Record<string, unknown>): string | undefined {
  const direct = asString(data.video_url) ?? asString(data.url)
    ?? asString(asRecord(data.metadata).direct_url)
    ?? asString(asRecord(data.output).video_url) ?? asString(asRecord(data.output).url);
  if (direct) return direct;
  const list = [...asArray(data.outputs), ...asArray(data.data)];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) return item.trim();
    const rec = asRecord(item);
    const u = asString(rec.video_url) ?? asString(rec.url);
    if (u) return u;
  }
  return undefined;
}

function isAuthenticatedContentRef(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/^\/v1\/videos\/[^/?#]+\/content\/?(?:\?.*)?$/.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.origin === LXMONE_ORIGIN && /^\/v1\/videos\/[^/?#]+\/content\/?$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function terminalFailure(state: string, data: Record<string, unknown>, apiKey: string): MediaJobState {
  const errObj = asRecord(data.error);
  const raw = asString(errObj.message) ?? (typeof data.error === "string" ? data.error : undefined) ?? asString(data.message) ?? `lxmone.xyz video job ${state}`;
  const message = redactLxmone(raw, apiKey);
  const category = state === "rejected" ? "moderation" : state === "expired" ? "not-found" : "upstream";
  const reason = state === "rejected" ? "REJECTED" : state === "expired" ? "EXPIRED" : state === "unverified" ? "UNVERIFIED" : "GENERATION_FAILED";
  return {
    status: "failed",
    error: adapterError({ prefix: LXMONE_PREFIX, category, reason, message, retryable: false, providerState: state }).detail,
  };
}

async function pollVideo(ctx: MediaAdapterContext, job: MediaJobRef): Promise<MediaJobState> {
  const apiKey = requireLxmoneKey(ctx);
  if (!SAFE_JOB_ID_RE.test(job.providerJobId)) {
    throw invalidRequest(LXMONE_PREFIX, "Invalid video job ID", "BAD_JOB_REF");
  }
  const polled = await lxmoneFetchJson(ctx, {
    method: "GET",
    path: `/videos/${encodeURIComponent(job.providerJobId)}`,
    allowPollBackoff: true,
  });
  if (polled.kind === "backoff") {
    return { status: "running", pollAfterMs: polled.pollAfterMs, detail: polled.detail };
  }
  const root = asRecord(polled.body);
  const data = Object.keys(asRecord(root.data)).length > 0 && !asString(root.status) ? asRecord(root.data) : root;
  const state = (asString(data.status) ?? "").toLowerCase();
  if (QUEUED_STATES.has(state)) return { status: "queued", pollAfterMs: DEFAULT_VIDEO_POLL_MS };
  if (RUNNING_STATES.has(state)) {
    const rawProgress = asNumber(data.progress);
    const progress = rawProgress !== undefined ? (rawProgress > 1 ? Math.min(1, rawProgress / 100) : Math.max(0, rawProgress)) : undefined;
    return { status: "running", pollAfterMs: DEFAULT_VIDEO_POLL_MS, ...(progress !== undefined ? { progress } : {}) };
  }
  if (CANCELED_STATES.has(state)) return { status: "canceled" };
  if (TERMINAL_FAILED_STATES.has(state)) return terminalFailure(state, data, apiKey);
  if (!COMPLETED_STATES.has(state)) {
    return {
      status: "failed",
      error: adapterError({
        prefix: LXMONE_PREFIX, category: "unknown", reason: "UNKNOWN_STATE",
        message: `lxmone.xyz reported unknown video status: ${redactLxmone(state || "(none)", apiKey)}`,
        retryable: false, providerState: redactLxmone(state || "unknown", apiKey),
      }).detail,
    };
  }
  const directUrl = extractDirectVideoUrl(data);
  if (directUrl && !isAuthenticatedContentRef(directUrl)) {
    const safeUrl = assertSafeHttpsUrl(directUrl, apiKey, "video output");
    return {
      status: "succeeded",
      outputs: [{ kind: "video", url: safeUrl, mimeType: mimeFromUrl(safeUrl, "video/mp4"), downloadPolicy: { enforceSsrf: true } }],
    };
  }
  const downloaded = await downloadVideoContentFallback(ctx, job.providerJobId);
  if (downloaded.kind === "backoff") {
    return { status: "running", pollAfterMs: downloaded.pollAfterMs, detail: downloaded.detail };
  }
  return { status: "succeeded", outputs: [{ kind: "video", bytes: downloaded.bytes, mimeType: downloaded.mimeType }] };
}

async function validateKey(ctx: MediaAdapterContext): Promise<{ ok: boolean; reason?: string }> {
  const apiKey = ctx.apiKey?.trim();
  if (!apiKey) return { ok: false, reason: "lxmone.xyz API key is not configured" };
  try {
    const res = await lxmoneFetchJson(ctx, { method: "GET", path: "/models" });
    const body = res.kind === "ok" ? res.body : null;
    if (!body || typeof body !== "object" || (!Array.isArray(body) && !Array.isArray(asRecord(body).data))) {
      return { ok: false, reason: "Unexpected /v1/models response from lxmone.xyz" };
    }
    return { ok: true };
  } catch (error) {
    const detail = normalizeAdapterError(LXMONE_PREFIX, error);
    return { ok: false, reason: redactLxmone(detail.message, apiKey) };
  }
}

export const adapter: MediaProviderAdapter = {
  id: "lxmone",
  label: "lxmone.xyz",
  route: "aggregator",
  errorPrefix: LXMONE_PREFIX,
  credential: {
    keyVocabulary: "lxmone",
    envVars: ["LXMONE_API_KEY"],
    configKey: "lxmoneApiKey",
    consoleUrl: LXMONE_DOCS_URL,
  },
  inputTransport: "inline",
  listModels: () => LXMONE_SPECS,
  validateKey,
  async submit(ctx, request) {
    const entry = findEntry(request.model);
    const prompt = validateCommon(entry, request);
    return entry.spec.kind === "image"
      ? submitImage(ctx, entry, request, prompt)
      : submitVideo(ctx, entry, request, prompt);
  },
  async poll(ctx, job) {
    if (job.resume?.sync === "1") return takeSyncResult(LXMONE_PREFIX, job);
    return pollVideo(ctx, job);
  },
  normalizeError(error) {
    const detail = normalizeAdapterError(LXMONE_PREFIX, error);
    return { ...detail, message: scrubKeyShapes(detail.message) };
  },
};
