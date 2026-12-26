import type { RuntimeContext } from "../../runtimeContext.js";
import { familyAdapter } from "./family.js";
import type { ProviderAdapterV1 } from "./types.js";

export function createApiAdapter(ctx: RuntimeContext): ProviderAdapterV1 {
  return familyAdapter("api", () => {
    return ctx.apiKey
        ? { ok: true }
        : { ok: false, reason: "OpenAI API key missing" };
  });
}
