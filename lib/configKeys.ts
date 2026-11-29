export const AUTH_CONFIG_KEYS = new Set(["provider", "apiKey"]);

export const WRITABLE_CONFIG_KEYS = new Set([
  "promptBuilder.backend",
  "promptBuilder.model",
  "imageModels.default",
  "imageModels.reasoningEffort",
  "apiProvider.defaultImageModel",
  "apiProvider.defaultReasoningEffort",
  "log.level",
  "features.cardNews",
  "features.preserveOutsideMask",
  "cardNewsPlanner.enabled",
  "cardNewsPlanner.model",
  "cardNewsPlanner.timeoutMs",
  "cardNewsPlanner.deterministicFallback",
  "agentPlanner.enabled",
  "agentPlanner.timeoutMs",
  "grokProvider.plannerModel",
  "grokProvider.plannerTimeoutMs",
  "grokProvider.defaultImageModel",
  "comfy.defaultUrl",
  "comfy.uploadTimeoutMs",
  "comfy.maxUploadBytes",
  "comfy.healthTimeoutMs",
  "comfy.pollIntervalMs",
  "comfy.generationTimeoutMs",
  "comfy.maxDownloadBytes",
  "comfy.liveProgress",
  "storage.generatedDir",
  "storage.generatedDirName",
  "server.port",
  "server.host",
  "server.publicOrigins",
  "server.bodyLimit",
  "oauth.proxyPort",
  "oauth.proxyEditsBody",
  "oauth.statusTimeoutMs",
  "oauth.restartDelayMs",
  "limits.maxRefCount",
  "limits.maxGeneratedImages",
  "limits.maxParallel",
  "history.defaultPageSize",
  "history.maxPageCap",
  "media.routingPolicy",
]);

export const KEY_TO_ENV: Record<string, string> = {
  "promptBuilder.backend": "IMA2_PROMPT_BUILDER_BACKEND",
  "promptBuilder.model": "IMA2_PROMPT_BUILDER_MODEL",
  "imageModels.default": "IMA2_IMAGE_MODEL_DEFAULT",
  "imageModels.reasoningEffort": "IMA2_REASONING_EFFORT",
  "apiProvider.defaultImageModel": "IMA2_API_IMAGE_MODEL_DEFAULT",
  "apiProvider.defaultReasoningEffort": "IMA2_API_REASONING_EFFORT",
  "log.level": "IMA2_LOG_LEVEL",
  "features.cardNews": "IMA2_CARD_NEWS",
  "features.preserveOutsideMask": "IMA2_PRESERVE_OUTSIDE_MASK",
  "server.port": "IMA2_PORT",
  "server.host": "IMA2_HOST",
  "server.publicOrigins": "IMA2_PUBLIC_ORIGINS",
  "server.bodyLimit": "IMA2_BODY_LIMIT",
  "oauth.proxyPort": "IMA2_OAUTH_PROXY_PORT",
  "oauth.proxyEditsBody": "IMA2_OAUTH_PROXY_EDITS_BODY",
  "storage.generatedDir": "IMA2_GENERATED_DIR",
  "cardNewsPlanner.enabled": "IMA2_CARD_NEWS_PLANNER",
  "cardNewsPlanner.model": "IMA2_CARD_NEWS_PLANNER_MODEL",
  "cardNewsPlanner.timeoutMs": "IMA2_CARD_NEWS_PLANNER_TIMEOUT_MS",
  "agentPlanner.enabled": "IMA2_AGENT_PLANNER_ENABLED",
  "agentPlanner.timeoutMs": "IMA2_AGENT_PLANNER_TIMEOUT_MS",
  "grokProvider.plannerModel": "IMA2_GROK_PLANNER_MODEL",
  "grokProvider.plannerTimeoutMs": "IMA2_GROK_PLANNER_TIMEOUT_MS",
  "grokProvider.defaultImageModel": "IMA2_GROK_IMAGE_MODEL_DEFAULT",
  "limits.maxGeneratedImages": "IMA2_MAX_GENERATED_IMAGES",
  "limits.maxParallel": "IMA2_MAX_PARALLEL",
  "limits.maxRefCount": "IMA2_MAX_REF_COUNT",
  "history.defaultPageSize": "IMA2_HISTORY_PAGE_SIZE",
  "media.routingPolicy": "IMA2_MEDIA_ROUTING_POLICY",
};

const REDACT_PATTERN = /token|secret|apikey|password/i;
const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\.)customMediaProviders\.[^.]+\.headers\..+$/i,
  /(?:^|\.)mcp\.customProviders\.[^.]+\.env\..+$/i,
];
const ALWAYS_REDACT = new Set(["provider", "apiKey", "oauth.token", "oauth.refreshToken", "vertexServiceAccountJson"]);

export function isSensitiveConfigKey(key: string): boolean {
  return ALWAYS_REDACT.has(key)
    || REDACT_PATTERN.test(key)
    || SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(key));
}
