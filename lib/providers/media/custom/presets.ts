import type { CustomByokPreset } from "./types.js";

export const CUSTOM_BYOK_PRESETS: readonly CustomByokPreset[] = [
  {
    id: "together",
    label: "Together AI",
    baseUrl: "https://api.together.xyz/v1",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
    defaultEnvVar: "TOGETHER_API_KEY",
    docsUrl: "https://docs.together.ai/reference/images-post",
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
    defaultEnvVar: "FIREWORKS_API_KEY",
    docsUrl: "https://docs.fireworks.ai/api-reference/post-images-generations",
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
    defaultEnvVar: "SILICONFLOW_API_KEY",
    docsUrl: "https://docs.siliconflow.cn/en/api-reference/images/images-generations",
  },
  {
    id: "deepinfra",
    label: "DeepInfra",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
    defaultEnvVar: "DEEPINFRA_API_KEY",
    docsUrl: "https://deepinfra.com/docs/openai_api",
  },
  {
    id: "litellm",
    label: "LiteLLM Proxy",
    baseUrl: "http://127.0.0.1:4000/v1",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
    allowPrivateNetwork: true,
    docsUrl: "https://docs.litellm.ai/docs/image_generation",
  },
  {
    id: "oneapi",
    label: "One API / New API",
    baseUrl: "http://127.0.0.1:3000/v1",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
    allowPrivateNetwork: true,
    docsUrl: "https://github.com/songquanpeng/one-api",
  },
  {
    id: "local-openai",
    label: "Local OpenAI-Compatible",
    baseUrl: "http://127.0.0.1:8000/v1",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
    allowPrivateNetwork: true,
    keyOptional: true,
  },
  {
    id: "custom",
    label: "Custom OpenAI-Compatible",
    baseUrl: "",
    wireMode: "openai-images",
    route: "aggregator",
    authHeader: "bearer",
  },
];

export function findCustomByokPreset(id: string | undefined): CustomByokPreset | undefined {
  if (!id) return undefined;
  return CUSTOM_BYOK_PRESETS.find((preset) => preset.id === id);
}
