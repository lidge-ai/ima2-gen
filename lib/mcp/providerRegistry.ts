// Static provider registry (030 WP3) + validated custom MCP providers.
// Builtin resolveProviderEndpoint stays a strict compiled allowlist; custom
// providers are opt-in user entries validated through resolveProviderDescriptor.
import type { McpProviderInfo } from "./types.js";
import { higgsfieldAdapter } from "./adapters/higgsfield.js";
import { runwayAdapter } from "./adapters/runway.js";
import { validateCustomBaseUrl, type DnsLookupFn } from "../providers/media/custom/ssrf.js";
import { maskSecret, resolvePolymorphicSecret } from "../providers/media/custom/store.js";
import {
  CANONICAL_MODEL_ID_RE,
  CustomByokValidationError,
  MEDIA_KINDS,
  PRICE_UNITS,
  RESERVED_PROVIDER_IDS,
  TASK_KINDS,
} from "../providers/media/custom/types.js";
import type { MediaKind, MediaPrice, MediaTask } from "../providers/media/contract.js";

export type McpCatalogAccess = "static" | "connected";
export type CustomMcpHttpAuthMode = "oauth" | "bearer" | "none";

export interface CustomMcpToolsConfig {
  generateImage?: string;
  generateVideo?: string;
  generateAudio?: string;
  poll?: string;
  jobIdField?: string;
  statusField?: string;
  outputField?: string;
  statusValues?: Partial<Record<"queued" | "running" | "succeeded" | "failed" | "canceled", readonly string[]>>;
  argMapping?: Partial<Record<"model" | "prompt" | "negativePrompt" | "aspectRatio" | "resolution" | "durationSec" | "seed" | "count" | "inputUrl" | "jobId", string>>;
}

export interface CustomMcpModelConfig {
  id: string;
  upstreamId?: string;
  label?: string;
  kind: MediaKind;
  tasks?: readonly MediaTask[];
  priceUsd?: number;
  priceUnit?: MediaPrice["unit"];
}

export interface CustomMcpProviderConfig {
  id: string;
  label?: string;
  transport: "http" | "stdio";
  endpoint?: string;
  authMode?: CustomMcpHttpAuthMode;
  bearerToken?: string;
  allowPrivateNetwork?: boolean;
  command?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  tools: CustomMcpToolsConfig;
  models: CustomMcpModelConfig[];
}

export interface SanitizedCustomMcpProvider extends Omit<CustomMcpProviderConfig, "bearerToken" | "env"> {
  bearerToken?: string;
  hasBearerToken?: boolean;
  env?: Record<string, string>;
}

export interface McpProviderDescriptor extends McpProviderInfo {
  executable: boolean;
  lockReason?: string;
  catalogAccess: McpCatalogAccess;
  defaults: { image?: string; video?: string };
  custom?: boolean;
  label?: string;
  transport?: "http" | "stdio";
  authMode?: CustomMcpHttpAuthMode;
  customConfig?: CustomMcpProviderConfig;
}

const REGISTRY: Record<string, Omit<McpProviderDescriptor, "id" | "enabled">> = {
  runway: {
    endpoint: "https://mcp.runwayml.com/mcp",
    executable: runwayAdapter.executable,
    catalogAccess: "static",
    defaults: { image: "nano-banana-pro", video: "seedance-2" },
  },
  higgsfield: {
    endpoint: "https://mcp.higgsfield.ai/mcp",
    executable: higgsfieldAdapter.executable,
    catalogAccess: "connected",
    defaults: { image: "soul_2", video: "cinematic_studio_3_0" },
  },
};

export const BUILTIN_MCP_PROVIDER_IDS: ReadonlySet<string> = new Set(Object.keys(REGISTRY));
export const CUSTOM_MCP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const AUTH_MODES: ReadonlySet<CustomMcpHttpAuthMode> = new Set(["oauth", "bearer", "none"]);
const MAX_BEARER_TOKEN_CHARS = 4096;
const STATUS_KEYS = ["queued", "running", "succeeded", "failed", "canceled"] as const;
const ARG_KEYS = ["model", "prompt", "negativePrompt", "aspectRatio", "resolution", "durationSec", "seed", "count", "inputUrl", "jobId"] as const;

export function isValidCustomMcpId(id: string): boolean {
  return CUSTOM_MCP_ID_RE.test(id) && !BUILTIN_MCP_PROVIDER_IDS.has(id) && !RESERVED_PROVIDER_IDS.has(id);
}

function customToDescriptor(cfg: CustomMcpProviderConfig): McpProviderDescriptor {
  return {
    id: cfg.id,
    endpoint: cfg.transport === "http" ? (cfg.endpoint ?? "") : `stdio://${cfg.command ?? ""}`,
    enabled: true,
    executable: true,
    catalogAccess: "static",
    defaults: {},
    custom: true,
    label: cfg.label ?? cfg.id,
    transport: cfg.transport,
    ...(cfg.transport === "http" ? { authMode: cfg.authMode ?? "none" } : {}),
    customConfig: cfg,
  };
}

export function listProviders(enabledIds: string[], customProviders?: readonly CustomMcpProviderConfig[]): McpProviderDescriptor[] {
  const builtins: McpProviderDescriptor[] = Object.entries(REGISTRY).map(([id, entry]) => ({
    id, ...entry, defaults: { ...entry.defaults }, enabled: enabledIds.includes(id), transport: "http", authMode: "oauth",
  }));
  if (!customProviders || customProviders.length === 0) return builtins;
  const seen = new Set(builtins.map((b) => b.id));
  const extras: McpProviderDescriptor[] = [];
  for (const cfg of customProviders) {
    if (!isValidCustomMcpId(cfg.id) || seen.has(cfg.id)) continue;
    seen.add(cfg.id);
    extras.push(customToDescriptor(cfg));
  }
  return [...builtins, ...extras];
}

/** Returns the HTTPS endpoint for an enabled compiled-allowlist provider, or throws a typed error. */
export function resolveProviderEndpoint(id: string, enabledIds: string[]): string {
  const entry = REGISTRY[id];
  if (!entry) throw new Error(`MCP_PROVIDER_UNKNOWN:${id}`);
  if (!enabledIds.includes(id)) throw new Error(`MCP_PROVIDER_DISABLED:${id}`);
  const url = new URL(entry.endpoint);
  if (url.protocol !== "https:") throw new Error(`MCP_PROVIDER_INSECURE:${id}`);
  return entry.endpoint;
}

/** Resolves a builtin or explicitly configured custom MCP provider descriptor. */
export function resolveProviderDescriptor(
  id: string,
  enabledIds: string[],
  customProviders?: readonly CustomMcpProviderConfig[],
): McpProviderDescriptor {
  if (REGISTRY[id]) {
    resolveProviderEndpoint(id, enabledIds);
    return listProviders(enabledIds).find((entry) => entry.id === id)!;
  }
  const custom = customProviders?.find((entry) => entry.id === id && isValidCustomMcpId(entry.id));
  if (!custom) throw new Error(`MCP_PROVIDER_UNKNOWN:${id}`);
  if (custom.transport === "http") {
    if (!custom.endpoint) throw new Error(`MCP_PROVIDER_INVALID:${id}`);
    const parsed = new URL(custom.endpoint);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && custom.allowPrivateNetwork === true)) {
      throw new Error(`MCP_PROVIDER_INSECURE:${id}`);
    }
  } else if (custom.transport !== "stdio" || !custom.command?.trim()) {
    throw new Error(`MCP_PROVIDER_INVALID:${id}`);
  }
  return customToDescriptor(custom);
}

function cleanStringRecord(raw: unknown, field: string): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new CustomByokValidationError("INVALID_MCP_CONFIG", `${field} must be an object`);
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || /[\0\r\n=]/.test(key) || RESERVED_PROVIDER_IDS.has(key)) throw new CustomByokValidationError("INVALID_MCP_CONFIG", `Invalid ${field} key: ${key}`);
    if (typeof val !== "string" || /[\0]/.test(val)) throw new CustomByokValidationError("INVALID_MCP_CONFIG", `Invalid ${field} value for ${key}`);
    out[key] = val;
  }
  return out;
}

function parseToolsConfig(raw: unknown): CustomMcpToolsConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CustomByokValidationError("INVALID_MCP_TOOLS", "tools must be an object");
  const obj = raw as Record<string, unknown>;
  const optStr = (k: string): string | undefined => {
    const v = obj[k];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string" || !v.trim()) throw new CustomByokValidationError("INVALID_MCP_TOOLS", `tools.${k} must be a non-empty string`);
    return v.trim();
  };
  const generateImage = optStr("generateImage");
  const generateVideo = optStr("generateVideo");
  const generateAudio = optStr("generateAudio");
  if (!generateImage && !generateVideo && !generateAudio) throw new CustomByokValidationError("INVALID_MCP_TOOLS", "At least one generate tool must be configured");
  const poll = optStr("poll");
  const jobIdField = optStr("jobIdField");
  const statusField = optStr("statusField");
  const outputField = optStr("outputField");
  const statusValues = parseStatusValues(obj.statusValues);
  const argMapping = parseArgMapping(obj.argMapping);
  return {
    ...(generateImage ? { generateImage } : {}),
    ...(generateVideo ? { generateVideo } : {}),
    ...(generateAudio ? { generateAudio } : {}),
    ...(poll ? { poll } : {}),
    ...(jobIdField ? { jobIdField } : {}),
    ...(statusField ? { statusField } : {}),
    ...(outputField ? { outputField } : {}),
    ...(statusValues ? { statusValues } : {}),
    ...(argMapping ? { argMapping } : {}),
  };
}

function parseStatusValues(raw: unknown): CustomMcpToolsConfig["statusValues"] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new CustomByokValidationError("INVALID_MCP_TOOLS", "tools.statusValues must be an object");
  const obj = raw as Record<string, unknown>;
  const out: NonNullable<CustomMcpToolsConfig["statusValues"]> = {};
  for (const key of STATUS_KEYS) {
    if (obj[key] === undefined) continue;
    if (!Array.isArray(obj[key]) || !(obj[key] as unknown[]).every((v) => typeof v === "string" && v.trim())) {
      throw new CustomByokValidationError("INVALID_MCP_TOOLS", `tools.statusValues.${key} must be string[]`);
    }
    out[key] = (obj[key] as string[]).map((v) => v.trim());
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseArgMapping(raw: unknown): CustomMcpToolsConfig["argMapping"] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new CustomByokValidationError("INVALID_MCP_TOOLS", "tools.argMapping must be an object");
  const obj = raw as Record<string, unknown>;
  const out: NonNullable<CustomMcpToolsConfig["argMapping"]> = {};
  for (const key of ARG_KEYS) {
    const v = obj[key];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || !v.trim()) throw new CustomByokValidationError("INVALID_MCP_TOOLS", `tools.argMapping.${key} must be a non-empty string`);
    out[key] = v.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseMcpModelTasks(id: string, kind: MediaKind, raw: unknown): MediaTask[] {
  if (raw === undefined) return kind === "image" ? ["text-to-image"] : kind === "audio" ? ["text-to-audio"] : ["text-to-video"];
  if (!Array.isArray(raw) || raw.length === 0) throw new CustomByokValidationError("INVALID_MCP_MODELS", `tasks for "${id}" must be non-empty`);
  const out: MediaTask[] = [];
  for (const t of raw) {
    if (typeof t !== "string" || !(t in TASK_KINDS) || !TASK_KINDS[t as MediaTask].includes(kind)) {
      throw new CustomByokValidationError("INVALID_MCP_MODELS", `Invalid task "${String(t)}" for "${id}"`);
    }
    if (!out.includes(t as MediaTask)) out.push(t as MediaTask);
  }
  return out;
}

function parseCustomMcpModels(raw: unknown): CustomMcpModelConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new CustomByokValidationError("INVALID_MCP_MODELS", "models must be a non-empty array");
  const seen = new Set<string>();
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new CustomByokValidationError("INVALID_MCP_MODELS", "Each model must be an object");
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!CANONICAL_MODEL_ID_RE.test(id) || id.startsWith("comfy/") || seen.has(id)) {
      throw new CustomByokValidationError("INVALID_MCP_MODELS", `Invalid or duplicate model id: "${id}"`);
    }
    seen.add(id);
    const kind = obj.kind as MediaKind;
    if (!MEDIA_KINDS.has(kind)) throw new CustomByokValidationError("INVALID_MCP_MODELS", `Invalid kind for model "${id}"`);
    const tasks = parseMcpModelTasks(id, kind, obj.tasks);
    const upstreamId = typeof obj.upstreamId === "string" && obj.upstreamId.trim() ? obj.upstreamId.trim() : undefined;
    const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 120) : undefined;
    const priceUsd = typeof obj.priceUsd === "number" && Number.isFinite(obj.priceUsd) && obj.priceUsd >= 0 ? obj.priceUsd : undefined;
    const priceUnit = typeof obj.priceUnit === "string" && PRICE_UNITS.has(obj.priceUnit as MediaPrice["unit"]) ? (obj.priceUnit as MediaPrice["unit"]) : undefined;
    return { id, kind, tasks, ...(upstreamId ? { upstreamId } : {}), ...(label ? { label } : {}), ...(priceUsd !== undefined ? { priceUsd } : {}), ...(priceUnit ? { priceUnit } : {}) };
  });
}

function validateBearerToken(raw: unknown, existing: string | undefined): string | undefined {
  if (raw === undefined) return existing;
  if (raw === null || raw === "") return undefined;
  if (typeof raw !== "string") {
    throw new CustomByokValidationError("INVALID_MCP_TOKEN", "bearerToken must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_BEARER_TOKEN_CHARS || /[\r\n\0]/.test(trimmed)) {
    throw new CustomByokValidationError("INVALID_MCP_TOKEN", "bearerToken is invalid or too large");
  }
  return trimmed;
}

export async function validateCustomMcpProviderInput(
  raw: unknown,
  options: { existingId?: string | undefined; existingProvider?: CustomMcpProviderConfig | undefined; dnsLookup?: DnsLookupFn | undefined } = {},
): Promise<CustomMcpProviderConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CustomByokValidationError("INVALID_MCP_CONFIG", "Custom MCP provider payload must be an object");
  const obj = raw as Record<string, unknown>;
  const id = options.existingId ?? (typeof obj.id === "string" ? obj.id.trim() : "");
  if (!id || !CUSTOM_MCP_ID_RE.test(id)) throw new CustomByokValidationError("INVALID_MCP_ID", "Provider id must match /^[a-z0-9][a-z0-9-]{0,63}$/");
  if (BUILTIN_MCP_PROVIDER_IDS.has(id) || RESERVED_PROVIDER_IDS.has(id)) {
    throw new CustomByokValidationError("MCP_ID_COLLISION", `Provider id "${id}" is reserved or collides with a built-in provider`, 409);
  }
  const transport = obj.transport;
  if (transport !== "http" && transport !== "stdio") throw new CustomByokValidationError("INVALID_MCP_TRANSPORT", "transport must be \"http\" or \"stdio\"");
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 100) : id;
  const tools = parseToolsConfig(obj.tools);
  const models = parseCustomMcpModels(obj.models);
  if (transport === "http") {
    const allowPrivateNetwork = obj.allowPrivateNetwork === true;
    const endpoint = await validateCustomBaseUrl(String(obj.endpoint ?? ""), { allowPrivateNetwork, dnsLookup: options.dnsLookup });
    const authMode = (obj.authMode ?? "none") as CustomMcpHttpAuthMode;
    if (!AUTH_MODES.has(authMode)) throw new CustomByokValidationError("INVALID_MCP_AUTH", "authMode must be oauth, bearer, or none");
    const bearerToken = validateBearerToken(obj.bearerToken, options.existingProvider?.bearerToken);
    return { id, label, transport: "http", endpoint, authMode, ...(bearerToken ? { bearerToken } : {}), ...(allowPrivateNetwork ? { allowPrivateNetwork: true } : {}), tools, models };
  }
  const command = typeof obj.command === "string" ? obj.command.trim() : "";
  if (!command || /[\0\r\n]/.test(command)) throw new CustomByokValidationError("INVALID_MCP_COMMAND", "stdio transport requires a valid command");
  const args = obj.args === undefined
    ? []
    : Array.isArray(obj.args) && obj.args.every((a) => typeof a === "string" && !/[\0]/.test(a))
      ? (obj.args as string[])
      : (() => { throw new CustomByokValidationError("INVALID_MCP_ARGS", "args must be a string array"); })();
  const env = obj.env === undefined && options.existingProvider?.env ? { ...options.existingProvider.env } : cleanStringRecord(obj.env, "env");
  return { id, label, transport: "stdio", command, ...(args.length > 0 ? { args } : {}), ...(Object.keys(env).length > 0 ? { env } : {}), tools, models };
}

export function readCustomMcpProvidersFromConfig(fileConfig: Readonly<Record<string, unknown>>): CustomMcpProviderConfig[] {
  const mcp = fileConfig.mcp;
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) return [];
  const rawList = (mcp as Record<string, unknown>).customProviders;
  if (!Array.isArray(rawList)) return [];
  const out: CustomMcpProviderConfig[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const parsed = parseStoredCustomMcp(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

function parseStoredCustomMcp(raw: unknown): CustomMcpProviderConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!isValidCustomMcpId(id) || (obj.transport !== "http" && obj.transport !== "stdio")) return null;
  try {
    const tools = parseToolsConfig(obj.tools);
    const models = parseCustomMcpModels(obj.models);
    const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : id;
    if (obj.transport === "http") {
      const endpoint = typeof obj.endpoint === "string" ? obj.endpoint.trim() : "";
      if (!endpoint) return null;
      const authMode = AUTH_MODES.has(obj.authMode as CustomMcpHttpAuthMode) ? (obj.authMode as CustomMcpHttpAuthMode) : "none";
      const bearerToken = obj.bearerToken !== undefined ? validateBearerToken(obj.bearerToken, undefined) : undefined;
      return { id, label, transport: "http", endpoint, authMode, ...(bearerToken ? { bearerToken } : {}), ...(obj.allowPrivateNetwork === true ? { allowPrivateNetwork: true } : {}), tools, models };
    }
    const command = typeof obj.command === "string" ? obj.command.trim() : "";
    if (!command) return null;
    const args = Array.isArray(obj.args) && obj.args.every((a) => typeof a === "string") ? (obj.args as string[]) : [];
    const env = obj.env !== undefined ? cleanStringRecord(obj.env, "env") : {};
    return { id, label, transport: "stdio", command, ...(args.length > 0 ? { args } : {}), ...(Object.keys(env).length > 0 ? { env } : {}), tools, models };
  } catch {
    return null;
  }
}

export function sanitizeCustomMcpProvider(
  cfg: CustomMcpProviderConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SanitizedCustomMcpProvider {
  const { bearerToken, env: rawEnv, ...rest } = cfg;
  const resolved = resolvePolymorphicSecret(bearerToken, env);
  const maskedToken = resolved.envVar ? bearerToken!.trim() : bearerToken?.trim() ? maskSecret(bearerToken.trim()) : undefined;
  const maskedEnv = rawEnv
    ? Object.fromEntries(Object.entries(rawEnv).map(([k, v]) => [k, resolvePolymorphicSecret(v, env).envVar ? v.trim() : "****"]))
    : undefined;
  return {
    ...rest,
    ...(maskedToken ? { bearerToken: maskedToken, hasBearerToken: Boolean(resolved.value || !resolved.envVar) } : {}),
    ...(maskedEnv && Object.keys(maskedEnv).length > 0 ? { env: maskedEnv } : {}),
  };
}
