/**
 * First-class ChatGPT (GPT OAuth) session media adapter (route: "session").
 * Pure over ctx.fetch + ctx.apiKey + ctx.baseUrl: runner.ts opens the live
 * MediaSessionRuntime transport before submit(). Exposes only openai/gpt-image-2
 * without mask inputs (the GPT OAuth edits bridge does not forward masks).
 */
import type { MediaModelSpec, MediaProviderAdapter, MediaProviderError } from "../contract.js";
import { withImageForms, type ImageForm } from "../direct/_l2/imageForm.js";
import { classifyStatus, invalidRequest, normalizeMediaError, MediaHttpError } from "../direct/l3-http.js";
import { adapter as openaiDirect } from "../direct/openai.js";

const PREFIX = "OPENAI_OAUTH";

const BASE_MODEL: MediaModelSpec = {
  id: "openai/gpt-image-2",
  upstreamId: "gpt-image-2",
  vendor: "openai",
  label: "GPT Image 2 (deprecated)",
  kind: "image",
  tasks: ["text-to-image", "image-to-image"],
  params: {
    resolutions: ["1024x1024", "1536x1024", "1024x1536"],
    maxReferenceImages: 15,
  },
  pricing: [],
  docsUrl: "https://developers.openai.com/api/docs/models/gpt-image-2",
};

const MODELS: readonly MediaModelSpec[] = withImageForms([BASE_MODEL], {
  "openai/gpt-image-2": {
    task: "image-to-image",
    images: 1,
    references: 15,
    accepts: ["prompt", "resolution", "count"],
    requires: ["prompt"],
  } satisfies ImageForm,
});

function rebrandError(error: MediaProviderError): MediaProviderError {
  if (error.code.startsWith(PREFIX + "_")) return error;
  const suffix = error.code.startsWith("OPENAI_") ? error.code.slice("OPENAI_".length) : error.code;
  return { ...error, code: PREFIX + "_" + suffix };
}

export const adapter: MediaProviderAdapter = {
  id: "openai-oauth",
  label: "ChatGPT (GPT OAuth)",
  route: "session",
  errorPrefix: PREFIX,
  inputTransport: "inline",
  credential: {
    keyVocabulary: "openai-oauth",
    sessionProvider: "openai-oauth",
    envVars: [],
    configKey: "openaiOauth",
    consoleUrl: "https://chatgpt.com",
  },
  listModels: () => MODELS,
  validateKey: (ctx) => openaiDirect.validateKey(ctx),
  async submit(ctx, request) {
    if (request.model !== BASE_MODEL.id) {
      throw invalidRequest("Unknown model: " + request.model, "UNKNOWN_MODEL");
    }
    if (request.inputs.some((input) => input.role === "mask") || request.maskConvention !== undefined) {
      throw invalidRequest("Mask edits are not supported on ChatGPT (GPT OAuth)", "UNSUPPORTED_INPUT");
    }
    return openaiDirect.submit(ctx, request);
  },
  async poll(ctx, job) {
    const state = await openaiDirect.poll(ctx, job);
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
    return rebrandError(openaiDirect.normalizeError(error));
  },
};
