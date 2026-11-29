/**
 * Reusable xAI Grok Imagine image generation and edit helpers over api.x.ai.
 * Pure over ctx.fetch + ctx.apiKey so session adapters (xai-oauth) and tests
 * share one wire implementation without implicit credential or network I/O.
 */
import type {
  MediaAdapterContext, MediaInput, MediaJobRef, MediaJobState, MediaModelSpec, MediaOutput, MediaSubmitRequest,
} from "../contract.js";
import { withImageForms, type ImageForm } from "./_l2/imageForm.js";
import {
  MediaHttpError, assertAllowed, findModel, fromBase64, httpJson, invalidRequest, parkSyncResult,
  protocolError, readVendorOptions, redact, takeSyncResult, toBase64,
} from "./l3-http.js";

const DOCS = "https://docs.x.ai/developers/model-capabilities/images/generation";
const ASPECT_RATIOS = [
  "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2",
  "19.5:9", "9:19.5", "20:9", "9:20", "21:9", "5:2",
] as const;
const MAX_REFERENCES = 4;

const BASE_MODELS: readonly MediaModelSpec[] = [
  {
    id: "xai/grok-image-2",
    upstreamId: "grok-imagine-image-2.0",
    vendor: "xai",
    label: "Grok Imagine 2.0",
    kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: {
      resolutions: ["1k", "1.5k", "2k"],
      aspectRatios: ASPECT_RATIOS,
      qualities: ["low", "medium", "auto"],
      maxReferenceImages: MAX_REFERENCES,
    },
    pricing: [],
    docsUrl: DOCS,
  },
  {
    id: "xai/grok-image",
    upstreamId: "grok-imagine-image",
    vendor: "xai",
    label: "Grok Imagine",
    kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: {
      resolutions: ["1k", "2k"],
      aspectRatios: ASPECT_RATIOS,
      maxReferenceImages: MAX_REFERENCES,
    },
    pricing: [],
    docsUrl: DOCS,
  },
];

export const XAI_IMAGE_MODELS: readonly MediaModelSpec[] = withImageForms(BASE_MODELS, {
  "xai/grok-image-2": {
    task: "image-to-image",
    images: 1,
    references: MAX_REFERENCES,
    accepts: ["prompt", "resolution", "aspectRatio", "count", "quality"],
    requires: ["prompt"],
  } satisfies ImageForm,
  "xai/grok-image": {
    task: "image-to-image",
    images: 1,
    references: MAX_REFERENCES,
    accepts: ["prompt", "resolution", "aspectRatio", "count"],
    requires: ["prompt"],
  } satisfies ImageForm,
});

const MODEL_IDS = new Set(XAI_IMAGE_MODELS.map((m) => m.id));

export function isXaiImageModel(modelId: string): boolean {
  return MODEL_IDS.has(modelId);
}

const base = (ctx: MediaAdapterContext) => (ctx.baseUrl ?? "https://api.x.ai").replace(/\/$/, "");

function inputUrl(input: MediaInput): string {
  if (input.bytes) return "data:" + input.mimeType + ";base64," + toBase64(input.bytes);
  if (input.url && (/^https:\/\//i.test(input.url) || input.url.startsWith("data:"))) return input.url;
  throw invalidRequest(input.role + " must be bytes, an https URL or a data: URL", "INPUT_NOT_URL");
}

function validateImageRequest(request: MediaSubmitRequest): MediaModelSpec {
  const model = findModel(XAI_IMAGE_MODELS, request.model);
  if (!model.tasks.includes(request.task)) throw invalidRequest(model.id + " does not support " + request.task, "UNSUPPORTED_TASK");
  if (!request.prompt?.trim()) throw invalidRequest("A prompt is required", "MISSING_PROMPT");
  assertAllowed("resolution", request.resolution, model.params.resolutions);
  assertAllowed("aspectRatio", request.aspectRatio, model.params.aspectRatios);
  if (request.quality !== undefined) {
    if (!model.params.qualities) throw invalidRequest("quality is not supported by " + model.id, "UNSUPPORTED_PARAM");
    assertAllowed("quality", request.quality, model.params.qualities);
  }
  if (request.count !== undefined && (!Number.isInteger(request.count) || request.count < 1 || request.count > 10)) {
    throw invalidRequest("count must be between 1 and 10", "UNSUPPORTED_PARAM");
  }
  if (
    request.negativePrompt !== undefined
    || request.seed !== undefined
    || request.audio !== undefined
    || request.durationSec !== undefined
    || request.maskConvention !== undefined
  ) {
    throw invalidRequest("Unsupported parameter for xAI image", "UNSUPPORTED_PARAM");
  }
  readVendorOptions(request, []);
  return model;
}

function buildPayload(request: MediaSubmitRequest, model: MediaModelSpec): { path: string; body: Record<string, unknown> } {
  const body: Record<string, unknown> = {
    model: model.upstreamId,
    prompt: request.prompt,
    n: request.count ?? 1,
    response_format: "url",
  };
  if (request.resolution !== undefined) body.resolution = request.resolution;
  if (request.aspectRatio !== undefined) body.aspect_ratio = request.aspectRatio;
  if (request.quality !== undefined) body.quality = request.quality;
  if (request.task === "text-to-image") {
    if (request.inputs.length > 0) throw invalidRequest("text-to-image takes no image inputs", "UNEXPECTED_INPUT");
    return { path: "/v1/images/generations", body };
  }
  const sources = request.inputs.filter((input) => input.role === "source-image");
  const refs = request.inputs.filter((input) => input.role === "reference-image");
  if (sources.length !== 1 || refs.length > MAX_REFERENCES || sources.length + refs.length !== request.inputs.length) {
    throw invalidRequest("image-to-image needs one source-image and up to " + MAX_REFERENCES + " reference-image inputs", "INVALID_INPUTS");
  }
  const images = [...sources, ...refs].map((input) => ({ type: "image_url", url: inputUrl(input) }));
  if (images.length === 1) body.image = images[0];
  else body.images = images;
  return { path: "/v1/images/edits", body };
}

interface XaiImageItem { url?: unknown; b64_json?: unknown; mime_type?: unknown }

function parseOutputs(ctx: MediaAdapterContext, data: { data?: unknown }): MediaOutput[] {
  const items = Array.isArray(data.data) ? (data.data as XaiImageItem[]) : [];
  if (items.length === 0) throw protocolError("xAI returned no image outputs");
  return items.map((item) => {
    const mimeType = typeof item.mime_type === "string" && item.mime_type ? item.mime_type : "image/png";
    if (typeof item.b64_json === "string" && item.b64_json) {
      return { kind: "image" as const, bytes: fromBase64(item.b64_json), mimeType };
    }
    if (typeof item.url === "string" && item.url) {
      if (ctx.apiKey && item.url.includes(ctx.apiKey)) throw protocolError("xAI image result contained a credential");
      return { kind: "image" as const, url: item.url, mimeType };
    }
    throw protocolError("xAI returned invalid image output");
  });
}

export async function submitXaiImage(
  ctx: MediaAdapterContext,
  request: MediaSubmitRequest,
  prefix = "XAI",
): Promise<MediaJobRef> {
  let planned: { path: string; body: Record<string, unknown> };
  try {
    planned = buildPayload(request, validateImageRequest(request));
  } catch (error) {
    if (!(error instanceof MediaHttpError)) throw error;
    throw new MediaHttpError({ message: redact(error.message, [ctx.apiKey]), reason: error.reason, category: error.category, retryable: false });
  }
  const response = await httpJson<{ data?: unknown }>(ctx, "xAI", base(ctx) + planned.path, {
    method: "POST",
    headers: { Authorization: "Bearer " + ctx.apiKey },
    json: planned.body,
  });
  return parkSyncResult(prefix, { status: "succeeded", outputs: parseOutputs(ctx, response) });
}

export function pollXaiImage(job: MediaJobRef, prefix = "XAI"): MediaJobState {
  return takeSyncResult(prefix, job);
}
