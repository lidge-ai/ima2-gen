import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import type { CustomMcpProviderConfig } from "../../../mcp/providerRegistry.js";
import type {
  MediaJobState,
  MediaKind,
  MediaModelSpec,
  MediaOutput,
  MediaProviderAdapter,
  MediaSubmitRequest,
  MediaTask,
} from "../contract.js";
import { parkSyncResult, takeSyncResult } from "../direct/l3-http.js";
import { defaultPriceUnitFor } from "../custom/types.js";
import {
  McpAdapterError,
  guessOutputMime,
  normalizeMcpMediaError,
  rejectUnknownVendorOptions,
  requireConnectedMcp,
  validateMcpSession,
  validateOutputUrl,
  type AssertPublicTarget,
} from "./shared.js";

const DEFAULT_DOCS_URL = "https://modelcontextprotocol.io";
const FORBIDDEN_PATH_PARTS = new Set(["__proto__", "constructor", "prototype"]);

const DEFAULT_STATUS_VALUES = {
  queued: ["queued", "pending", "submitted", "waiting"],
  running: ["running", "in_progress", "processing", "started"],
  succeeded: ["succeeded", "completed", "done", "success", "ready"],
  failed: ["failed", "error", "errored"],
  canceled: ["canceled", "cancelled", "aborted"],
} as const;

export interface CustomMcpAdapterOptions {
  assertTarget?: AssertPublicTarget | undefined;
}

function pascalCase(id: string): string {
  return id
    .split("-")
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

function errorPrefixFor(id: string): string {
  return "MCP_" + id.toUpperCase().replace(/-/g, "_");
}

function consoleUrlFor(cfg: CustomMcpProviderConfig): string {
  if (cfg.transport === "http" && cfg.endpoint) {
    try {
      const parsed = new URL(cfg.endpoint);
      if (parsed.protocol === "https:") return parsed.origin;
    } catch {
      return DEFAULT_DOCS_URL;
    }
  }
  return DEFAULT_DOCS_URL;
}

function buildModelSpecs(cfg: CustomMcpProviderConfig): MediaModelSpec[] {
  const docsUrl = consoleUrlFor(cfg);
  return cfg.models.map((m): MediaModelSpec => {
    const tasks: MediaTask[] = m.tasks && m.tasks.length > 0
      ? [...m.tasks]
      : m.kind === "image" ? ["text-to-image"] : m.kind === "audio" ? ["text-to-audio"] : ["text-to-video"];
    const vendor = m.id.split("/")[0] || cfg.id;
    const params: MediaModelSpec["params"] = {
      negativePrompt: true,
      seed: true,
      ...(m.kind === "image" || m.kind === "video" ? { maxReferenceImages: 1 } : {}),
    };
    return {
      id: m.id,
      upstreamId: m.upstreamId || m.id,
      vendor,
      label: m.label || m.upstreamId || m.id,
      kind: m.kind,
      tasks,
      params,
      pricing: m.priceUsd !== undefined
        ? [{ unit: m.priceUnit ?? defaultPriceUnitFor(m.kind), usd: m.priceUsd, source: docsUrl, checkedAt: "2026-11-29" }]
        : [],
      docsUrl,
    };
  });
}

export function extractDotPath(obj: unknown, path: string): unknown {
  if (!path) return undefined;
  const parts = path.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (FORBIDDEN_PATH_PARTS.has(part) || cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

function extractPayloadRoot(raw: Record<string, unknown>): unknown {
  if (raw.structuredContent && typeof raw.structuredContent === "object") {
    return raw.structuredContent;
  }
  const content = raw.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const text = (part as { type?: unknown; text?: unknown })?.text;
      if (typeof text !== "string" || !text.trim()) continue;
      try {
        return JSON.parse(text);
      } catch {
        continue;
      }
    }
  }
  return raw;
}

function collectUrls(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
      else if (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string") {
        const u = (item as { url: string }).url.trim();
        if (u) out.push(u);
      }
    }
    return out;
  }
  if (value && typeof value === "object" && typeof (value as { url?: unknown }).url === "string") {
    const u = (value as { url: string }).url.trim();
    return u ? [u] : [];
  }
  return [];
}

function extractUrlsFromPayload(payload: unknown, outputField?: string): string[] {
  const candidates = outputField
    ? [outputField]
    : ["url", "outputUrl", "output_url", "outputs", "data", "result.url"];
  for (const path of candidates) {
    const urls = collectUrls(extractDotPath(payload, path));
    if (urls.length > 0) return urls;
  }
  return [];
}

function extractJobId(payload: unknown, jobIdField?: string): string | undefined {
  const candidates = jobIdField ? [jobIdField] : ["id", "jobId", "job_id", "taskId", "task_id"];
  for (const path of candidates) {
    const val = extractDotPath(payload, path);
    if (typeof val === "string" && val.trim()) return val.trim();
    if (typeof val === "number" && Number.isFinite(val)) return String(val);
  }
  return undefined;
}

function toolForKind(cfg: CustomMcpProviderConfig, kind: MediaKind): string {
  const name = kind === "image"
    ? cfg.tools.generateImage
    : kind === "video"
      ? cfg.tools.generateVideo
      : cfg.tools.generateAudio;
  if (!name) {
    throw new McpAdapterError("TOOL_UNCONFIGURED", `No MCP generate tool configured for ${kind}`, {
      category: "invalid-request",
      status: 400,
    });
  }
  return name;
}

function buildToolArgs(cfg: CustomMcpProviderConfig, spec: MediaModelSpec, request: MediaSubmitRequest): Record<string, unknown> {
  const map = cfg.tools.argMapping ?? {};
  const args: Record<string, unknown> = {};
  args[map.model ?? "model"] = spec.upstreamId;
  if (request.prompt !== undefined) args[map.prompt ?? "prompt"] = request.prompt;
  if (request.negativePrompt !== undefined) args[map.negativePrompt ?? "negative_prompt"] = request.negativePrompt;
  if (request.aspectRatio !== undefined) args[map.aspectRatio ?? "aspect_ratio"] = request.aspectRatio;
  if (request.resolution !== undefined) args[map.resolution ?? "resolution"] = request.resolution;
  if (request.durationSec !== undefined) args[map.durationSec ?? "duration"] = request.durationSec;
  if (request.seed !== undefined) args[map.seed ?? "seed"] = request.seed;
  if (request.count !== undefined) args[map.count ?? "count"] = request.count;
  const firstInputUrl = request.inputs.find((i) => i.url)?.url;
  if (firstInputUrl) args[map.inputUrl ?? "input_url"] = firstInputUrl;
  return args;
}

function classifyPollStatus(
  rawStatus: string,
  custom?: CustomMcpProviderConfig["tools"]["statusValues"],
): "queued" | "running" | "succeeded" | "failed" | "canceled" | "unknown" {
  const lower = rawStatus.trim().toLowerCase();
  const match = (list: readonly string[]) => list.some((v) => v.toLowerCase() === lower);
  if (match(custom?.succeeded ?? DEFAULT_STATUS_VALUES.succeeded)) return "succeeded";
  if (match(custom?.failed ?? DEFAULT_STATUS_VALUES.failed)) return "failed";
  if (match(custom?.canceled ?? DEFAULT_STATUS_VALUES.canceled)) return "canceled";
  if (match(custom?.queued ?? DEFAULT_STATUS_VALUES.queued)) return "queued";
  if (match(custom?.running ?? DEFAULT_STATUS_VALUES.running)) return "running";
  return "unknown";
}

async function buildValidatedOutputs(
  urls: readonly string[],
  kind: MediaKind,
  assertTarget: AssertPublicTarget,
  allowPrivateNetwork?: boolean,
): Promise<MediaOutput[]> {
  const outputs: MediaOutput[] = [];
  const downloadPolicy = { enforceSsrf: true, ...(allowPrivateNetwork ? { allowPrivateNetwork: true } : {}) };
  for (const rawUrl of urls) {
    const safeUrl = await validateOutputUrl(rawUrl, assertTarget);
    outputs.push({ kind, url: safeUrl, mimeType: guessOutputMime(safeUrl, kind), downloadPolicy });
  }
  return outputs;
}

export function createCustomMcpMediaAdapter(
  cfg: CustomMcpProviderConfig,
  options: CustomMcpAdapterOptions = {},
): MediaProviderAdapter {
  const prefix = errorPrefixFor(cfg.id);
  const specs = buildModelSpecs(cfg);
  const assertTarget = options.assertTarget ?? assertPublicHttps;
  const descriptorOpt = { descriptor: { executable: true } };

  return {
    id: cfg.id,
    label: cfg.label || cfg.id,
    route: "mcp",
    errorPrefix: prefix,
    inputTransport: "url",
    credential: {
      keyVocabulary: cfg.id,
      envVars: [],
      configKey: "customMcp" + pascalCase(cfg.id),
      consoleUrl: consoleUrlFor(cfg),
      mcpProvider: cfg.id,
    },
    listModels: () => specs,
    async validateKey(ctx) {
      return validateMcpSession(ctx, cfg.id, descriptorOpt);
    },
    async submit(ctx, request) {
      const spec = specs.find((m) => m.id === request.model);
      if (!spec) {
        throw new McpAdapterError("UNKNOWN_MODEL", `Unknown model: ${request.model}`, { category: "invalid-request", status: 400 });
      }
      if (!spec.tasks.includes(request.task)) {
        throw new McpAdapterError("UNSUPPORTED_TASK", `${spec.id} does not support ${request.task}`, { category: "invalid-request", status: 400 });
      }
      rejectUnknownVendorOptions(request.vendorOptions, new Set());
      const manager = requireConnectedMcp(ctx, cfg.id, prefix, descriptorOpt);
      const toolName = toolForKind(cfg, spec.kind);
      const args = buildToolArgs(cfg, spec, request);
      const raw = await manager.callTool(cfg.id, toolName, args, { signal: ctx.signal });
      const payload = extractPayloadRoot(raw);

      if (cfg.tools.poll) {
        const jobId = extractJobId(payload, cfg.tools.jobIdField);
        if (jobId) return { providerJobId: jobId, pollAfterMs: 3_000, resume: { kind: spec.kind } };
      }

      const urls = extractUrlsFromPayload(payload, cfg.tools.outputField);
      if (urls.length > 0) {
        const outputs = await buildValidatedOutputs(urls, spec.kind, assertTarget, cfg.allowPrivateNetwork);
        return parkSyncResult(prefix, { status: "succeeded", outputs });
      }
      throw new McpAdapterError("BAD_RESPONSE", `MCP tool ${toolName} returned neither a job id nor output URL`, {
        category: "upstream",
        status: 502,
      });
    },
    async poll(ctx, job): Promise<MediaJobState> {
      if (job.resume?.sync === "1") return takeSyncResult(prefix, job);
      if (!cfg.tools.poll) {
        throw new McpAdapterError("POLL_UNCONFIGURED", `No poll tool configured for ${cfg.id}`, {
          category: "invalid-request",
          status: 400,
        });
      }
      const manager = requireConnectedMcp(ctx, cfg.id, prefix, descriptorOpt);
      const jobIdKey = cfg.tools.argMapping?.jobId ?? "id";
      const raw = await manager.callTool(cfg.id, cfg.tools.poll, { [jobIdKey]: job.providerJobId }, { signal: ctx.signal });
      const payload = extractPayloadRoot(raw);
      const statusRaw = extractDotPath(payload, cfg.tools.statusField ?? "status");
      const classified = typeof statusRaw === "string"
        ? classifyPollStatus(statusRaw, cfg.tools.statusValues)
        : "unknown";
      const kind = (job.resume?.kind as MediaKind | undefined) ?? specs[0]?.kind ?? "image";

      if (classified === "queued") return { status: "queued", pollAfterMs: 3_000 };
      if (classified === "running") return { status: "running", pollAfterMs: 3_000 };
      if (classified === "canceled") return { status: "canceled" };
      if (classified === "failed") {
        const detail = extractDotPath(payload, "error") ?? extractDotPath(payload, "message");
        const msg = typeof detail === "string" && detail ? detail : "Custom MCP job failed";
        return { status: "failed", error: normalizeMcpMediaError(new Error(msg), prefix) };
      }
      if (classified === "succeeded") {
        const urls = extractUrlsFromPayload(payload, cfg.tools.outputField);
        if (urls.length === 0) {
          return {
            status: "failed",
            error: { code: prefix + "_NO_OUTPUT", message: "Custom MCP job succeeded without output URL", retryable: false, category: "upstream" },
          };
        }
        const outputs = await buildValidatedOutputs(urls, kind, assertTarget, cfg.allowPrivateNetwork);
        return { status: "succeeded", outputs };
      }
      return { status: "running", pollAfterMs: 3_000 };
    },
    normalizeError(error) {
      return normalizeMcpMediaError(error, prefix);
    },
  };
}
