/**
 * First-class Grok (xAI OAuth) session media adapter (route: "session").
 * Pure over ctx.fetch + ctx.apiKey: runner.ts opens the live MediaSessionRuntime
 * (with 401 refresh+replay) before submit(). Serves both xAI video models (via
 * direct/xai.ts) and xAI image models (via direct/xai-image.ts).
 */
import type { MediaModelSpec, MediaProviderAdapter, MediaProviderError } from "../contract.js";
import { classifyStatus, MediaHttpError, normalizeMediaError } from "../direct/l3-http.js";
import { adapter as xaiVideo } from "../direct/xai.js";
import { isXaiImageModel, pollXaiImage, submitXaiImage, XAI_IMAGE_MODELS } from "../direct/xai-image.js";

const PREFIX = "XAI_OAUTH";

const VIDEO_MODELS: readonly MediaModelSpec[] = xaiVideo.listModels().map((spec) => ({
  ...spec,
  pricing: [],
}));

const MODELS: readonly MediaModelSpec[] = [...VIDEO_MODELS, ...XAI_IMAGE_MODELS];

function rebrandError(error: MediaProviderError): MediaProviderError {
  if (error.code.startsWith(PREFIX + "_")) return error;
  const suffix = error.code.startsWith("XAI_") ? error.code.slice("XAI_".length) : error.code;
  return { ...error, code: PREFIX + "_" + suffix };
}

export const adapter: MediaProviderAdapter = {
  id: "xai-oauth",
  label: "Grok (xAI OAuth)",
  route: "session",
  errorPrefix: PREFIX,
  inputTransport: "inline",
  credential: {
    keyVocabulary: "xai-oauth",
    sessionProvider: "xai-oauth",
    envVars: [],
    configKey: "xaiOauth",
    consoleUrl: "https://grok.com",
  },
  listModels: () => MODELS,
  validateKey: (ctx) => xaiVideo.validateKey(ctx),
  async submit(ctx, request) {
    if (isXaiImageModel(request.model)) return submitXaiImage(ctx, request, PREFIX);
    return xaiVideo.submit(ctx, request);
  },
  async poll(ctx, job) {
    if (job.resume?.sync === "1") return pollXaiImage(job, PREFIX);
    const state = await xaiVideo.poll(ctx, job);
    return state.status === "failed" ? { status: "failed", error: rebrandError(state.error) } : state;
  },
  normalizeError(error) {
    if (error instanceof Error && !(error instanceof MediaHttpError)) {
      const status = (error as { status?: unknown }).status;
      if (typeof status === "number") {
        const base = classifyStatus(status);
        return normalizeMediaError(PREFIX, new MediaHttpError({ ...base, status, message: error.message }));
      }
    }
    return normalizeMediaError(PREFIX, error);
  },
};
