import { getProvider } from "../registry.js";
import type { ProviderAdapterV1, ProviderError } from "./types.js";
import { isOpenaiRequest, prepareOpenaiExecution } from "./openaiExecution.js";
import { isGrokRequest, prepareGrokExecution } from "./grokExecution.js";
import { isGoogleRequest, prepareGoogleExecution } from "./googleExecution.js";

type FamilyLane = "api" | "oauth" | "grok" | "grok-api" | "agy" | "gemini-api";
const retryable = new Set([408, 425, 429, 500, 502, 503, 504]);

function normalize(error: unknown, prefix: string | null, label: string): ProviderError {
  const fields = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const status = typeof fields.status === "number" ? fields.status : fields.statusCode;
  const raw = typeof fields.code === "string" ? fields.code : "UNKNOWN";
  return {
    code: prefix && !raw.startsWith(prefix) ? prefix + raw : raw,
    message: error instanceof Error ? error.message : typeof error === "string" ? error : label + " request failed",
    ...(typeof status === "number" ? { status } : {}),
    retryable: typeof status === "number" && retryable.has(status),
  };
}

export function familyAdapter(
  laneId: FamilyLane, validateAuth: ProviderAdapterV1["validateAuth"],
): ProviderAdapterV1 {
  const manifest = getProvider(laneId);
  const label = { openai: "OpenAI", xai: "xAI", google: "Gemini API" }[manifest.vendor as "openai" | "xai" | "google"];
  return {
    laneId, validateAuth,
    listModels: () => manifest.models,
    normalizeError: error => normalize(error, manifest.errorPrefix, label),
    async prepareImageExecution(ctx, request, progress) {
      if (request.provider !== laneId) throw new Error("Adapter and request lane differ");
      if (isOpenaiRequest(request)) return prepareOpenaiExecution(ctx, request, progress);
      if (isGrokRequest(request)) return prepareGrokExecution(ctx, request, progress);
      if (isGoogleRequest(request)) return prepareGoogleExecution(ctx, request, progress);
      throw new Error("Unknown execution family");
    },
  };
}
