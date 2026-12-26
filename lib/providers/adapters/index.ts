import { createAgyAdapter } from "../../../packages/provider-agy/index.js";
import { createOAuthAdapter } from "./oauth.js";
import { createGrokAdapter } from "./grok.js";
import { familyAdapter } from "./family.js";
import type { RuntimeContext } from "../../runtimeContext.js";
import type { CoreProviderId } from "../registry.js";
import { createApiAdapter } from "./api.js";
import { createGrokApiAdapter } from "./grok-api.js";
import { createGeminiApiAdapter } from "./gemini-api.js";
import { createAtlasCloudAdapter } from "./atlascloud.js";
import { createComfyAdapter } from "./comfy.js";
import { createMinimaxAdapter } from "./minimax.js";
import { createNaiAdapter } from "./nai.js";
import type { ProviderAdapterV1 } from "./types.js";

type AdapterFactory = (ctx: RuntimeContext) => ProviderAdapterV1;

const ADAPTER_FACTORIES: Record<CoreProviderId, AdapterFactory> = {
  oauth: createOAuthAdapter,
  grok: createGrokAdapter,
  agy: () => createAgyAdapter(familyAdapter),
  api: createApiAdapter,
  "grok-api": createGrokApiAdapter,
  "gemini-api": createGeminiApiAdapter,
  minimax: createMinimaxAdapter,
  atlascloud: createAtlasCloudAdapter,
  comfy: createComfyAdapter,
  nai: createNaiAdapter,
};

export function getProviderAdapter(ctx: RuntimeContext, laneId: CoreProviderId): ProviderAdapterV1 {
  return ADAPTER_FACTORIES[laneId](ctx);
}

/** Every registered adapter, so the contract suite covers new ones automatically. */
export function listProviderAdapters(ctx: RuntimeContext): ProviderAdapterV1[] {
  return Object.values(ADAPTER_FACTORIES)
    .map((factory) => factory(ctx));
}

export type { AuthResult, ProviderAdapterV1, ProviderError } from "./types.js";
