import type { RuntimeContext } from "../../runtimeContext.js";
import { familyAdapter } from "./family.js";
import type { ProviderAdapterV1 } from "./types.js";

export function createGrokApiAdapter(ctx: RuntimeContext): ProviderAdapterV1 {
  return familyAdapter("grok-api", () => {
    return ctx.xaiApiKey
        ? { ok: true }
        : { ok: false, reason: "xAI API key missing" };
  });
}
