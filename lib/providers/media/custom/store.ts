import { readFile } from "node:fs/promises";
import { updateConfigFileAtomic } from "../../../configFileStore.js";
import type { MediaKind, MediaPrice, MediaTask } from "../contract.js";
import { findCustomByokPreset } from "./presets.js";
import { validateCustomBaseUrl, validateCustomHeaders, type DnsLookupFn } from "./ssrf.js";
import {
  CANONICAL_MODEL_ID_RE,
  CUSTOM_AUTH_HEADERS,
  CUSTOM_PROVIDER_ID_RE,
  CUSTOM_ROUTES,
  CUSTOM_WIRE_MODES,
  CustomByokValidationError,
  ENV_REF_RE,
  MEDIA_KINDS,
  PRICE_UNITS,
  RESERVED_PROVIDER_IDS,
  TASK_KINDS,
  defaultTasksFor,
  type CustomByokAuthHeader,
  type CustomByokModelConfig,
  type CustomByokProviderConfig,
  type CustomByokRoute,
  type CustomByokWireMode,
  type SanitizedCustomByokProvider,
} from "./types.js";

const MAX_PROVIDERS = 64;
const MAX_MODELS_PER_PROVIDER = 100;
const MAX_API_KEY_CHARS = 4096;

export function parseEnvVarRef(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const match = ENV_REF_RE.exec(raw.trim());
  return match ? (match[1] ?? match[2]) : undefined;
}

export function resolvePolymorphicSecret(
  raw: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { value: string | undefined; source: "env" | "config" | "none"; envVar?: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { value: undefined, source: "none" };
  const envVar = parseEnvVarRef(trimmed);
  if (envVar) {
    const resolved = env[envVar]?.trim();
    return {
      value: resolved || undefined,
      source: resolved ? "env" : "none",
      envVar,
    };
  }
  return { value: trimmed, source: "config" };
}

export function maskSecret(raw: string): string {
  if (raw.length <= 8) return "****";
  return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

export function sanitizeCustomByokProvider(
  cfg: CustomByokProviderConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): SanitizedCustomByokProvider {
  const { apiKey, headers, ...rest } = cfg;
  const resolved = resolvePolymorphicSecret(apiKey, env);
  const maskedHeaders = headers
    ? Object.fromEntries(Object.keys(headers).map((k) => [k, "****"]))
    : undefined;
  const envVar = resolved.envVar;
  return {
    ...rest,
    ...(envVar
      ? { apiKey: apiKey!.trim(), apiKeySource: "env" as const, apiKeyEnvVar: envVar, hasApiKey: Boolean(resolved.value) }
      : apiKey?.trim()
        ? { apiKey: maskSecret(apiKey.trim()), apiKeySource: "config" as const, hasApiKey: true }
        : { apiKeySource: "none" as const, hasApiKey: false }),
    ...(maskedHeaders && Object.keys(maskedHeaders).length > 0 ? { headers: maskedHeaders } : {}),
  };
}

async function defaultBuiltinIds(): Promise<ReadonlySet<string>> {
  const { BUILTIN_MEDIA_ADAPTERS } = await import("../adapters.js");
  return new Set(BUILTIN_MEDIA_ADAPTERS.map((a) => a.id));
}

function validateModelEntry(raw: unknown, wireMode: CustomByokWireMode, seen: Set<string>): CustomByokModelConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CustomByokValidationError("INVALID_MODEL", "Each model entry must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!CANONICAL_MODEL_ID_RE.test(id)) {
    throw new CustomByokValidationError("INVALID_MODEL_ID", `Model id "${id}" must match <vendor>/<model>`);
  }
  if (id.startsWith("comfy/")) {
    throw new CustomByokValidationError("RESERVED_MODEL_PREFIX", `Model id "${id}" uses reserved prefix "comfy/"`);
  }
  if (seen.has(id)) {
    throw new CustomByokValidationError("DUPLICATE_MODEL_ID", `Duplicate model id "${id}"`);
  }
  seen.add(id);
  const kind = obj.kind as MediaKind;
  if (!MEDIA_KINDS.has(kind)) {
    throw new CustomByokValidationError("INVALID_MODEL_KIND", `Model "${id}" has invalid kind`);
  }
  const tasks = validateModelTasks(id, kind, wireMode, obj.tasks);
  const upstreamId = typeof obj.upstreamId === "string" && obj.upstreamId.trim() ? obj.upstreamId.trim() : undefined;
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 120) : undefined;
  const { priceUsd, priceUnit } = validateModelPricing(id, kind, obj.priceUsd, obj.priceUnit);
  return {
    id,
    kind,
    tasks,
    ...(upstreamId ? { upstreamId } : {}),
    ...(label ? { label } : {}),
    ...(priceUsd !== undefined ? { priceUsd } : {}),
    ...(priceUnit !== undefined ? { priceUnit } : {}),
  };
}

function validateModelTasks(id: string, kind: MediaKind, wireMode: CustomByokWireMode, rawTasks: unknown): MediaTask[] {
  if (rawTasks === undefined) return defaultTasksFor(kind, wireMode);
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new CustomByokValidationError("INVALID_MODEL_TASKS", `Model "${id}" tasks must be a non-empty array`);
  }
  const out: MediaTask[] = [];
  for (const t of rawTasks) {
    if (typeof t !== "string" || !(t in TASK_KINDS)) {
      throw new CustomByokValidationError("INVALID_MODEL_TASKS", `Model "${id}" has unknown task "${String(t)}"`);
    }
    const task = t as MediaTask;
    if (!TASK_KINDS[task].includes(kind)) {
      throw new CustomByokValidationError("INVALID_MODEL_TASKS", `Task "${task}" is incompatible with kind "${kind}"`);
    }
    if (!out.includes(task)) out.push(task);
  }
  return out;
}

function validateModelPricing(
  id: string,
  kind: MediaKind,
  rawUsd: unknown,
  rawUnit: unknown,
): { priceUsd?: number; priceUnit?: MediaPrice["unit"] } {
  let priceUsd: number | undefined;
  let priceUnit: MediaPrice["unit"] | undefined;
  if (rawUsd !== undefined && rawUsd !== null) {
    if (typeof rawUsd !== "number" || !Number.isFinite(rawUsd) || rawUsd < 0) {
      throw new CustomByokValidationError("INVALID_MODEL_PRICE", `Model "${id}" priceUsd must be a non-negative number`);
    }
    priceUsd = rawUsd;
  }
  if (rawUnit !== undefined && rawUnit !== null) {
    if (typeof rawUnit !== "string" || !PRICE_UNITS.has(rawUnit as MediaPrice["unit"])) {
      throw new CustomByokValidationError("INVALID_MODEL_PRICE", `Model "${id}" has invalid priceUnit`);
    }
    if (kind === "image" && rawUnit === "second") {
      throw new CustomByokValidationError("INVALID_MODEL_PRICE", `Image model "${id}" cannot use priceUnit "second"`);
    }
    priceUnit = rawUnit as MediaPrice["unit"];
  }
  return { ...(priceUsd !== undefined ? { priceUsd } : {}), ...(priceUnit !== undefined ? { priceUnit } : {}) };
}

export interface ValidateProviderOptions {
  existingId?: string | undefined;
  existingProvider?: CustomByokProviderConfig | undefined;
  builtinIds?: ReadonlySet<string> | undefined;
  dnsLookup?: DnsLookupFn | undefined;
}

export async function validateCustomByokProviderInput(
  raw: unknown,
  options: ValidateProviderOptions = {},
): Promise<CustomByokProviderConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CustomByokValidationError("INVALID_PAYLOAD", "Provider payload must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const presetId = typeof obj.preset === "string" && obj.preset.trim() ? obj.preset.trim() : undefined;
  const preset = findCustomByokPreset(presetId);
  if (presetId && !preset) {
    throw new CustomByokValidationError("UNKNOWN_PRESET", `Unknown preset: ${presetId}`);
  }
  const id = options.existingId ?? (typeof obj.id === "string" ? obj.id.trim() : "");
  validateProviderId(id, options.builtinIds ?? (await defaultBuiltinIds()));
  const label = typeof obj.label === "string" && obj.label.trim()
    ? obj.label.trim()
    : (preset?.label ?? "");
  if (!label || label.length > 100) {
    throw new CustomByokValidationError("INVALID_LABEL", "Provider label is required (1-100 chars)");
  }
  const wireMode = (obj.wireMode ?? preset?.wireMode ?? "openai-images") as CustomByokWireMode;
  if (!CUSTOM_WIRE_MODES.has(wireMode)) {
    throw new CustomByokValidationError("INVALID_WIRE_MODE", `Unsupported wireMode: ${String(wireMode)}`);
  }
  const route = (obj.route ?? preset?.route ?? "aggregator") as CustomByokRoute;
  if (!CUSTOM_ROUTES.has(route)) {
    throw new CustomByokValidationError("INVALID_ROUTE", `Unsupported route: ${String(route)}`);
  }
  const authHeader = (obj.authHeader ?? preset?.authHeader ?? "bearer") as CustomByokAuthHeader;
  if (!CUSTOM_AUTH_HEADERS.has(authHeader)) {
    throw new CustomByokValidationError("INVALID_AUTH_HEADER", `Unsupported authHeader: ${String(authHeader)}`);
  }
  const allowPrivateNetwork = typeof obj.allowPrivateNetwork === "boolean"
    ? obj.allowPrivateNetwork
    : (preset?.allowPrivateNetwork ?? false);
  const keyOptional = typeof obj.keyOptional === "boolean"
    ? obj.keyOptional
    : (preset?.keyOptional ?? false);
  const rawBaseUrl = typeof obj.baseUrl === "string" && obj.baseUrl.trim()
    ? obj.baseUrl.trim()
    : (preset?.baseUrl ?? "");
  const baseUrl = await validateCustomBaseUrl(rawBaseUrl, { allowPrivateNetwork, dnsLookup: options.dnsLookup });
  const apiKey = resolveUpdatedApiKey(obj.apiKey, options.existingProvider?.apiKey);
  const headers = obj.headers === undefined && options.existingProvider?.headers
    ? { ...options.existingProvider.headers }
    : validateCustomHeaders(obj.headers);
  const models = validateModelsList(obj.models, wireMode);
  return {
    id,
    label,
    ...(presetId ? { preset: presetId } : {}),
    wireMode,
    route,
    baseUrl,
    ...(apiKey !== undefined ? { apiKey } : {}),
    authHeader,
    ...(keyOptional ? { keyOptional: true } : {}),
    ...(allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    models,
  };
}

function validateProviderId(id: string, builtinIds: ReadonlySet<string>): void {
  if (!id || id.length > 64 || !CUSTOM_PROVIDER_ID_RE.test(id)) {
    throw new CustomByokValidationError("INVALID_PROVIDER_ID", "Provider id must be lowercase kebab-case (1-64 chars)");
  }
  if (RESERVED_PROVIDER_IDS.has(id)) {
    throw new CustomByokValidationError("RESERVED_PROVIDER_ID", `Provider id "${id}" is reserved`);
  }
  if (builtinIds.has(id)) {
    throw new CustomByokValidationError("PROVIDER_ID_COLLISION", `Provider id "${id}" collides with a built-in provider`, 409);
  }
}

export function resolveUpdatedApiKey(rawKey: unknown, existingKey: string | undefined): string | undefined {
  if (rawKey === undefined) return existingKey;
  if (rawKey === null || rawKey === "") return undefined;
  if (typeof rawKey !== "string") {
    throw new CustomByokValidationError("INVALID_API_KEY", "apiKey must be a string");
  }
  const trimmed = rawKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_API_KEY_CHARS || /[\r\n\0]/.test(trimmed)) {
    throw new CustomByokValidationError("INVALID_API_KEY", "apiKey is invalid or too large");
  }
  return trimmed;
}

function validateModelsList(rawModels: unknown, wireMode: CustomByokWireMode): CustomByokModelConfig[] {
  if (!Array.isArray(rawModels) || rawModels.length === 0 || rawModels.length > MAX_MODELS_PER_PROVIDER) {
    throw new CustomByokValidationError("INVALID_MODELS", `models must contain 1 to ${MAX_MODELS_PER_PROVIDER} entries`);
  }
  const seen = new Set<string>();
  return rawModels.map((entry) => validateModelEntry(entry, wireMode, seen));
}

export function readCustomByokProviders(fileConfig: Readonly<Record<string, unknown>>): CustomByokProviderConfig[] {
  const raw = fileConfig.customMediaProviders;
  if (!Array.isArray(raw)) return [];
  const out: CustomByokProviderConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseStoredProvider(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

function parseStoredProvider(raw: unknown): CustomByokProviderConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const label = typeof obj.label === "string" ? obj.label.trim() : "";
  const baseUrl = typeof obj.baseUrl === "string" ? obj.baseUrl.trim() : "";
  const wireMode = obj.wireMode as CustomByokWireMode;
  const route = obj.route as CustomByokRoute;
  if (!CUSTOM_PROVIDER_ID_RE.test(id) || RESERVED_PROVIDER_IDS.has(id) || !label || !baseUrl) return null;
  if (!CUSTOM_WIRE_MODES.has(wireMode) || !CUSTOM_ROUTES.has(route)) return null;
  if (!Array.isArray(obj.models) || obj.models.length === 0) return null;
  try {
    const headers = obj.headers !== undefined ? validateCustomHeaders(obj.headers) : {};
    const models = validateModelsList(obj.models, wireMode);
    const authHeader = CUSTOM_AUTH_HEADERS.has(obj.authHeader as CustomByokAuthHeader)
      ? (obj.authHeader as CustomByokAuthHeader)
      : "bearer";
    const apiKey = typeof obj.apiKey === "string" && obj.apiKey.trim() ? obj.apiKey.trim() : undefined;
    const preset = typeof obj.preset === "string" && obj.preset.trim() ? obj.preset.trim() : undefined;
    return {
      id,
      label,
      ...(preset ? { preset } : {}),
      wireMode,
      route,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      authHeader,
      ...(obj.keyOptional === true ? { keyOptional: true } : {}),
      ...(obj.allowPrivateNetwork === true ? { allowPrivateNetwork: true } : {}),
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      models,
    };
  } catch {
    return null;
  }
}

async function readConfigSafe(configFile: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(configFile, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function listCustomByokProviders(configFile: string): Promise<CustomByokProviderConfig[]> {
  return readCustomByokProviders(await readConfigSafe(configFile));
}

export async function createCustomByokProvider(
  configFile: string,
  raw: unknown,
  options: Omit<ValidateProviderOptions, "existingId" | "existingProvider"> = {},
): Promise<CustomByokProviderConfig> {
  // Async validation & DNS checks MUST complete BEFORE entering updateConfigFileAtomic.
  const validated = await validateCustomByokProviderInput(raw, options);
  await updateConfigFileAtomic(configFile, (existing) => {
    const list = readCustomByokProviders(existing);
    if (list.some((p) => p.id === validated.id)) {
      throw new CustomByokValidationError("CUSTOM_PROVIDER_EXISTS", `Custom provider "${validated.id}" already exists`, 409);
    }
    if (list.length >= MAX_PROVIDERS) {
      throw new CustomByokValidationError("CUSTOM_PROVIDER_LIMIT", `Maximum of ${MAX_PROVIDERS} custom providers reached`, 400);
    }
    existing.customMediaProviders = [...list, validated];
  });
  return validated;
}

export async function updateCustomByokProvider(
  configFile: string,
  id: string,
  raw: unknown,
  options: Omit<ValidateProviderOptions, "existingId" | "existingProvider"> = {},
): Promise<CustomByokProviderConfig> {
  const currentList = await listCustomByokProviders(configFile);
  const existingProvider = currentList.find((p) => p.id === id);
  if (!existingProvider) {
    throw new CustomByokValidationError("CUSTOM_PROVIDER_NOT_FOUND", `Custom provider "${id}" not found`, 404);
  }
  // Async validation & DNS checks MUST complete BEFORE entering updateConfigFileAtomic.
  const validated = await validateCustomByokProviderInput(raw, { ...options, existingId: id, existingProvider });
  await updateConfigFileAtomic(configFile, (existing) => {
    const list = readCustomByokProviders(existing);
    const idx = list.findIndex((p) => p.id === id);
    if (idx === -1) {
      throw new CustomByokValidationError("CUSTOM_PROVIDER_NOT_FOUND", `Custom provider "${id}" not found`, 404);
    }
    const next = [...list];
    next[idx] = validated;
    existing.customMediaProviders = next;
  });
  return validated;
}

export async function deleteCustomByokProvider(configFile: string, id: string): Promise<void> {
  await updateConfigFileAtomic(configFile, (existing) => {
    const list = readCustomByokProviders(existing);
    const next = list.filter((p) => p.id !== id);
    if (next.length === list.length) {
      throw new CustomByokValidationError("CUSTOM_PROVIDER_NOT_FOUND", `Custom provider "${id}" not found`, 404);
    }
    existing.customMediaProviders = next;
  });
}
