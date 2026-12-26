import type { RuntimeContext } from "../../runtimeContext.js";
import { familyAdapter } from "./family.js";
import type { ProviderAdapterV1 } from "./types.js";

export function createGeminiApiAdapter(ctx: RuntimeContext): ProviderAdapterV1 {
  return familyAdapter("gemini-api", () => {
    return ctx.geminiApiKey || ctx.vertexServiceAccountJson
        ? { ok: true }
        : { ok: false, reason: "Gemini API key or Vertex service account missing" };
  });
}
