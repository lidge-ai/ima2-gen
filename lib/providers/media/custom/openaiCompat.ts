import type {
  MediaAdapterContext,
  MediaJobRef,
  MediaJobState,
  MediaModelSpec,
  MediaOutput,
  MediaProviderAdapter,
  MediaSubmitRequest,
} from "../contract.js";
import {
  MediaHttpError,
  findModel,
  fromBase64,
  httpJson,
  httpRaw,
  invalidRequest,
  normalizeMediaError,
  parkSyncResult,
  protocolError,
  redact,
  scrubKeyShapes,
  takeSyncResult,
  toBase64,
} from "../direct/l3-http.js";
import { findCustomByokPreset } from "./presets.js";
import { createNoRedirectFetch, validateCustomBaseUrl, validateCustomOutputUrl, type DnsLookupFn } from "./ssrf.js";
import { parseEnvVarRef, resolvePolymorphicSecret } from "./store.js";
import {
  CustomByokValidationError,
  defaultPriceUnitFor,
  defaultTasksFor,
  type CustomByokModelConfig,
  type CustomByokProviderConfig,
  type CustomByokTestResult,
} from "./types.js";

const MAX_PROBE_BYTES = 2 * 1024 * 1024;
const MAX_PROBE_MODELS = 500;
const FALLBACK_DOCS_URL = "https://platform.openai.com/docs/api-reference";

export interface CustomAdapterOptions {
  dnsLookup?: DnsLookupFn | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

const pascalCase = (id: string) =>
  id.split("-").filter(Boolean).map((p) => p[0]!.toUpperCase() + p.slice(1)).join("");

const errorPrefixFor = (id: string) => "CUSTOM_" + id.toUpperCase().replace(/-/g, "_");

function safeHttpsUrl(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.origin : fallback;
  } catch {
    return fallback;
  }
}

function buildModelSpecs(cfg: CustomByokProviderConfig): MediaModelSpec[] {
  const docsUrl = findCustomByokPreset(cfg.preset)?.docsUrl ?? FALLBACK_DOCS_URL;
  return cfg.models.map((m: CustomByokModelConfig): MediaModelSpec => {
    const tasks = m.tasks && m.tasks.length > 0 ? [...m.tasks] : defaultTasksFor(m.kind, cfg.wireMode);
    return {
      id: m.id,
      upstreamId: m.upstreamId || m.id,
      vendor: m.id.split("/")[0] || cfg.id,
      label: m.label || m.upstreamId || m.id,
      kind: m.kind,
      tasks,
      params: tasks.includes("image-to-image") ? { maxReferenceImages: 4 } : {},
      pricing: m.priceUsd !== undefined
        ? [{ unit: m.priceUnit ?? defaultPriceUnitFor(m.kind), usd: m.priceUsd, source: docsUrl, checkedAt: "2026-11-29" }]
        : [],
      docsUrl,
    };
  });
}

function resolveRuntimeSecrets(
  cfg: CustomByokProviderConfig,
  ctxApiKey: string,
  env?: Readonly<Record<string, string | undefined>>,
): { apiKey: string; secrets: string[] } {
  const apiKey = ctxApiKey.trim() || resolvePolymorphicSecret(cfg.apiKey, env).value || "";
  return { apiKey, secrets: [apiKey, ...Object.values(cfg.headers ?? {})].filter(Boolean) };
}

function buildHeaders(cfg: CustomByokProviderConfig, apiKey: string): Record<string, string> {
  if (!apiKey && !cfg.keyOptional) {
    throw new MediaHttpError({ message: `No API key configured for ${cfg.label}`, reason: "AUTH", category: "auth", retryable: false, status: 401 });
  }
  const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
  if (apiKey) {
    if (cfg.authHeader === "x-api-key") headers["x-api-key"] = apiKey;
    else headers["Authorization"] = "Bearer " + apiKey;
  }
  return headers;
}

function guessMimeFromUrl(rawUrl: string, kind: "image" | "video" | "audio"): string {
  const p = new URL(rawUrl).pathname.toLowerCase();
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".mp4")) return "video/mp4";
  if (p.endsWith(".webm")) return "video/webm";
  if (p.endsWith(".wav")) return "audio/wav";
  if (p.endsWith(".ogg")) return "audio/ogg";
  return kind === "video" ? "video/mp4" : kind === "audio" ? "audio/mpeg" : "image/png";
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = Number(res.headers.get("content-length"));
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) throw new Error("Response exceeded maximum allowed size");
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Response exceeded maximum allowed size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : [];
  const ids: string[] = [];
  for (const item of list) {
    if (ids.length >= MAX_PROBE_MODELS) break;
    if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
      const id = (item as { id: string }).id.trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}

export async function testCustomByokProvider(
  cfg: CustomByokProviderConfig,
  options: {
    fetch?: typeof fetch | undefined;
    dnsLookup?: DnsLookupFn | undefined;
    env?: Readonly<Record<string, string | undefined>> | undefined;
    apiKey?: string | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<CustomByokTestResult> {
  const started = Date.now();
  const { apiKey, secrets } = resolveRuntimeSecrets(cfg, options.apiKey ?? "", options.env);
  const safeReason = (msg: string) => scrubKeyShapes(redact(msg, secrets));
  try {
    const base = await validateCustomBaseUrl(cfg.baseUrl, { allowPrivateNetwork: cfg.allowPrivateNetwork, dnsLookup: options.dnsLookup });
    const headers = buildHeaders(cfg, apiKey);
    const res = await (options.fetch ?? globalThis.fetch)(base + "/models", {
      method: "GET",
      headers,
      redirect: "manual",
      signal: options.signal ?? AbortSignal.timeout(10_000),
    });
    const latencyMs = Date.now() - started;
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, status: res.status, latencyMs, models: [], reason: "Redirect blocked for security" };
    }
    const text = await readBoundedText(res, MAX_PROBE_BYTES);
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, models: [], reason: safeReason(text.slice(0, 300) || `HTTP ${res.status}`) };
    }
    let parsed: unknown;
    try {
      parsed = text.trim() ? JSON.parse(text) : {};
    } catch {
      return { ok: false, status: res.status, latencyMs, models: [], reason: "Upstream returned non-JSON response" };
    }
    return { ok: true, status: res.status, latencyMs, models: extractModelIds(parsed) };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, models: [], reason: safeReason(error instanceof Error ? error.message : String(error ?? "Probe failed")) };
  }
}

function downloadPolicyFor(cfg: CustomByokProviderConfig): NonNullable<MediaOutput["downloadPolicy"]> {
  return { enforceSsrf: true, ...(cfg.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}) };
}

async function parseImageDataItem(item: unknown, cfg: CustomByokProviderConfig, dnsLookup?: DnsLookupFn): Promise<MediaOutput | null> {
  if (!item || typeof item !== "object") return null;
  const obj = item as Record<string, unknown>;
  if (typeof obj.b64_json === "string" && obj.b64_json.trim()) {
    return { kind: "image", bytes: fromBase64(obj.b64_json.trim()), mimeType: "image/png" };
  }
  if (typeof obj.url === "string" && obj.url.trim()) {
    const safeUrl = await validateCustomOutputUrl(obj.url.trim(), { allowPrivateNetwork: cfg.allowPrivateNetwork, dnsLookup });
    return { kind: "image", url: safeUrl, mimeType: guessMimeFromUrl(safeUrl, "image"), downloadPolicy: downloadPolicyFor(cfg) };
  }
  return null;
}

async function parseDataOrRemoteImage(rawUrl: string, cfg: CustomByokProviderConfig, dnsLookup?: DnsLookupFn): Promise<MediaOutput> {
  const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(rawUrl.trim());
  if (dataMatch) {
    return { kind: "image", bytes: fromBase64(dataMatch[2]!.replace(/\s+/g, "")), mimeType: dataMatch[1]!.toLowerCase() };
  }
  const safeUrl = await validateCustomOutputUrl(rawUrl.trim(), { allowPrivateNetwork: cfg.allowPrivateNetwork, dnsLookup });
  return { kind: "image", url: safeUrl, mimeType: guessMimeFromUrl(safeUrl, "image"), downloadPolicy: downloadPolicyFor(cfg) };
}

function collectChatImageRefs(payload: unknown): string[] {
  const choices = payload && typeof payload === "object" ? (payload as { choices?: unknown }).choices : undefined;
  if (!Array.isArray(choices)) return [];
  const refs: string[] = [];
  for (const choice of choices) {
    const msg = (choice as { message?: Record<string, unknown> })?.message;
    if (!msg) continue;
    if (Array.isArray(msg.images)) {
      for (const img of msg.images) {
        const url = (img as { image_url?: { url?: unknown }; url?: unknown })?.image_url?.url ?? (img as { url?: unknown })?.url;
        if (typeof url === "string" && url.trim()) refs.push(url.trim());
      }
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        const p = part as { type?: unknown; image_url?: { url?: unknown } };
        if (p?.type === "image_url" && typeof p.image_url?.url === "string" && p.image_url.url.trim()) refs.push(p.image_url.url.trim());
      }
    } else if (typeof msg.content === "string") {
      const dataMatches = msg.content.match(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi) ?? [];
      refs.push(...dataMatches);
      if (dataMatches.length === 0) {
        refs.push(...[...msg.content.matchAll(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/g)].map((m) => m[1]!));
      }
    }
  }
  return refs;
}

async function submitImages(
  ctx: MediaAdapterContext, cfg: CustomByokProviderConfig, spec: MediaModelSpec,
  request: MediaSubmitRequest, base: string, headers: Record<string, string>, prefix: string, dnsLookup?: DnsLookupFn,
): Promise<MediaJobRef> {
  const prompt = request.prompt?.trim();
  if (!prompt) throw invalidRequest("prompt is required");
  const isEdit = request.task === "image-to-image" || request.inputs.length > 0;
  let data: { data?: unknown[] };
  if (isEdit) {
    const form = new FormData();
    form.append("model", spec.upstreamId);
    form.append("prompt", prompt);
    if (request.resolution) form.append("size", request.resolution);
    if (request.count !== undefined) form.append("n", String(request.count));
    for (const input of request.inputs) {
      if (!input.bytes?.length) throw invalidRequest("image-to-image requires inline image bytes");
      form.append(input.role === "mask" ? "mask" : "image", new Blob([new Uint8Array(input.bytes)], { type: input.mimeType }), `${input.role}.png`);
    }
    data = await httpJson(ctx, cfg.label, base + "/images/edits", { method: "POST", headers, body: form });
  } else {
    const json: Record<string, unknown> = { model: spec.upstreamId, prompt };
    if (request.resolution) json.size = request.resolution;
    if (request.count !== undefined) json.n = request.count;
    data = await httpJson(ctx, cfg.label, base + "/images/generations", { method: "POST", headers, json });
  }
  const outputs: MediaOutput[] = [];
  for (const item of Array.isArray(data.data) ? data.data : []) {
    const parsed = await parseImageDataItem(item, cfg, dnsLookup);
    if (parsed) outputs.push(parsed);
  }
  if (outputs.length === 0) throw protocolError(`${cfg.label} returned no image outputs`);
  return parkSyncResult(prefix, { status: "succeeded", outputs });
}

async function submitChatImage(
  ctx: MediaAdapterContext, cfg: CustomByokProviderConfig, spec: MediaModelSpec,
  request: MediaSubmitRequest, base: string, headers: Record<string, string>, prefix: string, dnsLookup?: DnsLookupFn,
): Promise<MediaJobRef> {
  const prompt = request.prompt?.trim();
  if (!prompt) throw invalidRequest("prompt is required");
  const content: unknown = request.inputs.length > 0
    ? [{ type: "text", text: prompt }, ...request.inputs.map((i) => ({ type: "image_url", image_url: { url: i.bytes ? `data:${i.mimeType};base64,${toBase64(i.bytes)}` : i.url ?? "" } }))]
    : prompt;
  const payload = await httpJson(ctx, cfg.label, base + "/chat/completions", {
    method: "POST",
    headers,
    json: { model: spec.upstreamId, modalities: ["image", "text"], messages: [{ role: "user", content }] },
  });
  const refs = collectChatImageRefs(payload);
  if (refs.length === 0) throw protocolError(`${cfg.label} chat response contained no image`);
  const outputs: MediaOutput[] = [];
  for (const ref of refs) outputs.push(await parseDataOrRemoteImage(ref, cfg, dnsLookup));
  return parkSyncResult(prefix, { status: "succeeded", outputs });
}

async function submitAudio(
  ctx: MediaAdapterContext, cfg: CustomByokProviderConfig, spec: MediaModelSpec,
  request: MediaSubmitRequest, base: string, headers: Record<string, string>, prefix: string,
): Promise<MediaJobRef> {
  const input = request.prompt?.trim();
  if (!input) throw invalidRequest("prompt is required for audio speech");
  const voice = typeof request.vendorOptions?.voice === "string" && request.vendorOptions.voice.trim() ? request.vendorOptions.voice.trim() : "alloy";
  const format = typeof request.vendorOptions?.response_format === "string" ? request.vendorOptions.response_format.trim() : undefined;
  const res = await httpRaw(ctx, cfg.label, base + "/audio/speech", {
    method: "POST",
    headers,
    json: { model: spec.upstreamId, input, voice, ...(format ? { response_format: format } : {}) },
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0) throw protocolError(`${cfg.label} returned empty audio response`);
  const mimeType = (res.headers.get("content-type") ?? "audio/mpeg").split(";")[0]!.trim() || "audio/mpeg";
  return parkSyncResult(prefix, { status: "succeeded", outputs: [{ kind: "audio", bytes, mimeType }] });
}

async function submitVideo(
  ctx: MediaAdapterContext, cfg: CustomByokProviderConfig, spec: MediaModelSpec,
  request: MediaSubmitRequest, base: string, headers: Record<string, string>,
): Promise<MediaJobRef> {
  const prompt = request.prompt?.trim();
  if (!prompt) throw invalidRequest("prompt is required for video generation");
  const json: Record<string, unknown> = { model: spec.upstreamId, prompt };
  if (request.durationSec !== undefined) json.seconds = request.durationSec;
  if (request.resolution) json.size = request.resolution;
  if (request.aspectRatio) json.aspect_ratio = request.aspectRatio;
  const data = await httpJson<Record<string, unknown>>(ctx, cfg.label, base + "/videos", { method: "POST", headers, json });
  const id = typeof data.id === "string" ? data.id : typeof data.job_id === "string" ? data.job_id : typeof data.task_id === "string" ? data.task_id : "";
  if (!id) throw protocolError(`${cfg.label} video submit did not return a job id`);
  return { providerJobId: id, pollAfterMs: 3_000, resume: { kind: "video" } };
}

function extractVideoOutputUrl(data: Record<string, unknown>): string | undefined {
  if (typeof data.url === "string" && data.url) return data.url;
  if (typeof data.video_url === "string" && data.video_url) return data.video_url;
  const output = data.output as Record<string, unknown> | undefined;
  if (output && typeof output.url === "string" && output.url) return output.url;
  const list = Array.isArray(data.outputs) ? data.outputs : Array.isArray(data.data) ? data.data : [];
  for (const entry of list) {
    if (typeof entry === "string" && entry) return entry;
    if (entry && typeof entry === "object" && typeof (entry as { url?: unknown }).url === "string") return (entry as { url: string }).url;
  }
  return undefined;
}

async function pollVideo(
  ctx: MediaAdapterContext, cfg: CustomByokProviderConfig, job: MediaJobRef, base: string,
  headers: Record<string, string>, prefix: string, secrets: readonly string[], dnsLookup?: DnsLookupFn,
): Promise<MediaJobState> {
  const data = await httpJson<Record<string, unknown>>(ctx, cfg.label, base + "/videos/" + encodeURIComponent(job.providerJobId), { method: "GET", headers });
  const status = typeof data.status === "string" ? data.status.toLowerCase() : "";
  if (status === "queued" || status === "pending" || status === "submitted") return { status: "queued", pollAfterMs: 3_000 };
  if (status === "in_progress" || status === "running" || status === "processing") return { status: "running", pollAfterMs: 3_000 };
  if (status === "canceled" || status === "cancelled") return { status: "canceled" };
  if (status === "failed" || status === "error") {
    const errMsg = typeof (data.error as { message?: unknown })?.message === "string"
      ? (data.error as { message: string }).message
      : typeof data.error === "string" ? data.error : `${cfg.label} video job failed`;
    return { status: "failed", error: normalizeMediaError(prefix, new MediaHttpError({ message: errMsg, reason: "UPSTREAM_FAILED", category: "upstream", retryable: false }), secrets) };
  }
  const url = extractVideoOutputUrl(data);
  if (!url) throw protocolError(`${cfg.label} video job completed without an output URL`);
  const safeUrl = await validateCustomOutputUrl(url, { allowPrivateNetwork: cfg.allowPrivateNetwork, dnsLookup });
  return { status: "succeeded", outputs: [{ kind: "video", url: safeUrl, mimeType: guessMimeFromUrl(safeUrl, "video"), downloadPolicy: downloadPolicyFor(cfg) }] };
}

export function createOpenAICompatibleAdapter(cfg: CustomByokProviderConfig, options: CustomAdapterOptions = {}): MediaProviderAdapter {
  const prefix = errorPrefixFor(cfg.id);
  const specs = buildModelSpecs(cfg);
  const envVar = parseEnvVarRef(cfg.apiKey);
  const staticSecrets = [resolvePolymorphicSecret(cfg.apiKey, options.env).value ?? "", ...Object.values(cfg.headers ?? {})].filter(Boolean);

  return {
    id: cfg.id,
    label: cfg.label,
    route: cfg.route,
    errorPrefix: prefix,
    inputTransport: "inline",
    credential: {
      keyVocabulary: cfg.id,
      envVars: envVar ? [envVar] : [],
      configKey: "customProvider" + pascalCase(cfg.id),
      consoleUrl: safeHttpsUrl(cfg.baseUrl, "https://platform.openai.com/api-keys"),
      ...(cfg.keyOptional ? { keyless: true as const } : {}),
    },
    listModels: () => specs,
    async validateKey(ctx) {
      const res = await testCustomByokProvider(cfg, { fetch: ctx.fetch, dnsLookup: options.dnsLookup, env: options.env, apiKey: ctx.apiKey, signal: ctx.signal });
      return res.ok ? { ok: true } : { ok: false, reason: res.reason ?? "Validation failed" };
    },
    async submit(ctx, request) {
      const spec = findModel(specs, request.model);
      if (!spec.tasks.includes(request.task)) throw invalidRequest(`${spec.id} does not support task ${request.task}`);
      const base = await validateCustomBaseUrl(ctx.baseUrl ?? cfg.baseUrl, { allowPrivateNetwork: cfg.allowPrivateNetwork, dnsLookup: options.dnsLookup });
      const { apiKey } = resolveRuntimeSecrets(cfg, ctx.apiKey, options.env);
      const headers = buildHeaders(cfg, apiKey);
      const runCtx: MediaAdapterContext = { ...ctx, apiKey, fetch: createNoRedirectFetch(ctx.fetch) };
      if (cfg.wireMode === "openai-images") return submitImages(runCtx, cfg, spec, request, base, headers, prefix, options.dnsLookup);
      if (cfg.wireMode === "openai-chat-image") return submitChatImage(runCtx, cfg, spec, request, base, headers, prefix, options.dnsLookup);
      if (cfg.wireMode === "openai-audio") return submitAudio(runCtx, cfg, spec, request, base, headers, prefix);
      return submitVideo(runCtx, cfg, spec, request, base, headers);
    },
    async poll(ctx, job) {
      if (job.resume?.sync === "1") return takeSyncResult(prefix, job);
      const base = await validateCustomBaseUrl(ctx.baseUrl ?? cfg.baseUrl, { allowPrivateNetwork: cfg.allowPrivateNetwork, dnsLookup: options.dnsLookup });
      const { apiKey, secrets } = resolveRuntimeSecrets(cfg, ctx.apiKey, options.env);
      const headers = buildHeaders(cfg, apiKey);
      const runCtx: MediaAdapterContext = { ...ctx, apiKey, fetch: createNoRedirectFetch(ctx.fetch) };
      return pollVideo(runCtx, cfg, job, base, headers, prefix, secrets, options.dnsLookup);
    },
    normalizeError(error) {
      if (error instanceof CustomByokValidationError) {
        return {
          code: prefix + "_" + error.code,
          message: scrubKeyShapes(redact(error.message, staticSecrets)),
          status: error.status,
          retryable: false,
          category: error.status >= 500 ? "upstream" : "invalid-request",
        };
      }
      return normalizeMediaError(prefix, error, staticSecrets);
    },
  };
}
