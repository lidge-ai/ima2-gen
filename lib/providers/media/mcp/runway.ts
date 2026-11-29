import { config } from "../../../../config.js";
import {
  buildRunwayActionCall,
  registerDiscoveredRunwayModels,
  resolveRunwayCatalogFromTools,
  runwayAdapter,
  type UpscaleImageParams,
} from "../../../mcp/adapters/runway.js";
import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import type { McpModelEntry, McpPresetValue } from "../../../mcp/modelCapabilities.js";
import type { MediaJobRequest, ToolCallPlan } from "../../../mcp/providerAdapter.js";
import { loadEffectiveSnapshot } from "../../../mcp/snapshotStore.js";
import type {
  MediaAdapterContext, MediaInput, MediaJobRef, MediaJobState, MediaModelSpec, MediaOptionSpec,
  MediaProviderAdapter, MediaSubmitRequest, MediaTask,
} from "../contract.js";
import {
  coerceVendorOptions, McpAdapterError, normalizeMcpMediaError, rejectDisallowedTaskFields,
  requireConnectedMcp, toMcpPollState, validateMcpSession, validateOutputUrl,
  type AssertPublicTarget, type NumericOptionRule,
} from "./shared.js";
import { uploadRunwayInput } from "./uploads.js";

const DOCS_URL = "https://docs.dev.runwayml.com";
const RANGE = (min: number, max: number) => Array.from({ length: max - min + 1 }, (_, i) => min + i);
const UPSCALE_IMAGE_OPTIONS: readonly MediaOptionSpec[] = [
  { name: "scaleFactor", type: "enum", values: ["2", "4", "8", "16"] },
  { name: "flavor", type: "enum", values: ["sublime", "photo", "photo_denoiser"] },
  { name: "sharpen", type: "text" },
  { name: "smartGrain", type: "text" },
  { name: "ultraDetail", type: "text" },
];
const UPSCALE_IMAGE_NUMERIC: Readonly<Record<string, NumericOptionRule>> = {
  scaleFactor: { integer: true, allowed: [2, 4, 8, 16] },
  sharpen: { min: 0, max: 100 },
  smartGrain: { min: 0, max: 100 },
  ultraDetail: { min: 0, max: 100 },
};

export const RUNWAY_MCP_SPECS: readonly MediaModelSpec[] = [
  {
    id: "google/nano-banana-pro", upstreamId: "nano-banana-pro", vendor: "google", label: "Nano Banana Pro", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { aspectRatios: ["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"], maxReferenceImages: 3 },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "openai/gpt-image-2", upstreamId: "gpt-image-2", vendor: "openai", label: "GPT Image 2", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { aspectRatios: ["21:9", "16:9", "3:2", "4:3", "5:4", "1:1", "4:5", "3:4", "2:3", "9:16"], maxReferenceImages: 3 },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "runway/gen-4", upstreamId: "gen-4", vendor: "runway", label: "Gen-4 Image", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"], maxReferenceImages: 3 },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "bytedance/seedance-2", upstreamId: "seedance-2", vendor: "bytedance", label: "Seedance 2", kind: "video",
    tasks: ["text-to-video", "image-to-video", "reference-to-video", "video-to-video"],
    params: { durationsSec: RANGE(4, 15), resolutions: ["480p", "720p", "1080p"], aspectRatios: ["16:9", "9:16", "1:1"], maxReferenceImages: 3, maxReferenceVideos: 1, nativeAudio: true },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "kling/kling-3-omni", upstreamId: "kling-o3-pro", vendor: "kling", label: "Kling O3 Pro", kind: "video",
    tasks: ["text-to-video", "image-to-video", "reference-to-video", "video-to-video"],
    params: { durationsSec: [5, 10, 15], aspectRatios: ["16:9", "9:16", "1:1"], maxReferenceImages: 3, maxReferenceVideos: 1, nativeAudio: true },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "kling/kling-3", upstreamId: "kling-3-pro", vendor: "kling", label: "Kling 3 Pro", kind: "video",
    tasks: ["text-to-video", "image-to-video"],
    params: { durationsSec: [5, 10, 15], aspectRatios: ["16:9", "9:16", "1:1"], nativeAudio: true },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "runway/gen-4.5", upstreamId: "gen-4.5", vendor: "runway", label: "Gen-4.5", kind: "video",
    tasks: ["text-to-video", "image-to-video"],
    params: { durationsSec: RANGE(2, 10), aspectRatios: ["16:9", "9:16", "1:1"], nativeAudio: true },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "google/veo-3.1", upstreamId: "veo-3.1", vendor: "google", label: "Veo 3.1", kind: "video",
    tasks: ["text-to-video", "image-to-video"],
    params: { durationsSec: [4, 6, 8], resolutions: ["720p", "1080p"], aspectRatios: ["16:9", "9:16", "1:1"], nativeAudio: true },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "runway/gen-4-turbo", upstreamId: "gen-4-turbo", vendor: "runway", label: "Gen-4 Turbo", kind: "video",
    tasks: ["image-to-video"],
    params: { durationsSec: [5, 10], aspectRatios: ["16:9", "9:16", "1:1"] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "runway/upscale-image", upstreamId: "upscale_image", vendor: "runway", label: "Runway Image Upscaler", kind: "image",
    tasks: ["image-upscale"],
    params: {
      inputs: [{ role: "source-image", min: 1, max: 1 }],
      taskFields: { "image-upscale": { accepts: [] } },
      options: UPSCALE_IMAGE_OPTIONS,
    },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "runway/upscale-video", upstreamId: "upscale_video", vendor: "runway", label: "Runway Video Upscaler", kind: "video",
    tasks: ["video-upscale"],
    params: {
      inputs: [{ role: "source-video", min: 1, max: 1 }],
      taskFields: { "video-upscale": { accepts: [] } },
    },
    pricing: [], docsUrl: DOCS_URL,
  },
];

const SPEC_BY_ID = new Map(RUNWAY_MCP_SPECS.map((spec) => [spec.id, spec]));
const KNOWN_UPSTREAM = new Set(RUNWAY_MCP_SPECS.map((spec) => spec.upstreamId));

function slugifyId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "");
}

function durationValues(entry: McpModelEntry): number[] | undefined {
  const param = entry.capabilities.parameters.find((p) => p.name === "duration");
  if (!param) return undefined;
  const nums = param.options?.filter((v): v is number => typeof v === "number");
  if (nums && nums.length > 0) return nums;
  if (typeof param.min === "number" && typeof param.max === "number" && param.max >= param.min && param.max - param.min <= 60) {
    return RANGE(Math.ceil(param.min), Math.floor(param.max));
  }
  return undefined;
}

function stringOptions(entry: McpModelEntry, name: string): string[] | undefined {
  const param = entry.capabilities.parameters.find((p) => p.name === name);
  const values = param?.options?.filter((v): v is string => typeof v === "string");
  return values && values.length > 0 ? values : undefined;
}

function entryToMediaSpec(entry: McpModelEntry, kind: "image" | "video"): MediaModelSpec | null {
  const slug = slugifyId(entry.id);
  if (!slug) return null;
  const roles = entry.capabilities.inputRoles;
  const tasks: MediaTask[] = kind === "image"
    ? (roles.includes("image_references") ? ["text-to-image", "image-to-image"] : ["text-to-image"])
    : [
      "text-to-video",
      ...(roles.includes("start_image") ? ["image-to-video" as const] : []),
      ...(roles.includes("image_references") ? ["reference-to-video" as const] : []),
      ...(roles.includes("video_references") ? ["video-to-video" as const] : []),
    ];
  const durationsSec = kind === "video" ? durationValues(entry) : undefined;
  const resolutions = stringOptions(entry, "resolution");
  const nativeAudio = entry.capabilities.parameters.some((p) => p.name === "generateAudio");
  return {
    id: `runway/${slug}`, upstreamId: entry.id, vendor: "runway", label: entry.label, kind, tasks,
    params: {
      ...(durationsSec ? { durationsSec } : {}),
      ...(resolutions ? { resolutions } : {}),
      ...(entry.capabilities.aspectRatios.length > 0 ? { aspectRatios: entry.capabilities.aspectRatios } : {}),
      ...(roles.includes("image_references") ? { maxReferenceImages: 3 } : {}),
      ...(roles.includes("video_references") ? { maxReferenceVideos: 1 } : {}),
      ...(nativeAudio ? { nativeAudio: true } : {}),
    },
    pricing: [], docsUrl: DOCS_URL,
  };
}

function syncDiscoveredRunwaySpecs(
  snapshotDir: string,
  packageRoot: string,
  discoveredSpecs: Map<string, MediaModelSpec>,
): MediaModelSpec[] {
  const snapshot = loadEffectiveSnapshot({ snapshotDir, packageRoot, provider: "runway" });
  const catalog = resolveRunwayCatalogFromTools(snapshot?.tools);
  registerDiscoveredRunwayModels(catalog);
  discoveredSpecs.clear();
  const extra: MediaModelSpec[] = [];
  for (const [kind, entries] of [["image", catalog.image], ["video", catalog.video]] as const) {
    for (const entry of entries) {
      if (KNOWN_UPSTREAM.has(entry.id)) continue;
      const spec = entryToMediaSpec(entry, kind);
      if (spec && !discoveredSpecs.has(spec.id)) {
        discoveredSpecs.set(spec.id, spec);
        extra.push(spec);
      }
    }
  }
  return extra;
}

async function resolveInputUrl(input: MediaInput, assertTarget: AssertPublicTarget): Promise<string> {
  if (!input.url) {
    throw new McpAdapterError("INPUT_URL_MISSING", `Input (${input.role}) must be uploaded to a URL before submit`, { category: "invalid-request", status: 400 });
  }
  return validateOutputUrl(input.url, assertTarget);
}

async function mapRunwayInputs(
  spec: MediaModelSpec,
  request: MediaSubmitRequest,
  assertTarget: AssertPublicTarget,
): Promise<Pick<MediaJobRequest, "startFrameUrl" | "endFrameUrl" | "referenceImages" | "referenceVideoUrl">> {
  let startFrameUrl: string | undefined;
  let endFrameUrl: string | undefined;
  let referenceVideoUrl: string | undefined;
  const referenceImages: Array<{ url: string }> = [];
  for (const input of request.inputs) {
    const url = await resolveInputUrl(input, assertTarget);
    if (spec.kind === "image") {
      if (input.role === "source-image" || input.role === "reference-image") referenceImages.push({ url });
      else throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", `Unsupported image input role: ${input.role}`, { category: "invalid-request", status: 400 });
      continue;
    }
    if (input.role === "first-frame") startFrameUrl = url;
    else if (input.role === "last-frame") endFrameUrl = url;
    else if (input.role === "source-image" && request.task === "image-to-video" && !startFrameUrl) startFrameUrl = url;
    else if (input.role === "reference-image" || input.role === "source-image") referenceImages.push({ url });
    else if (input.role === "source-video" || input.role === "reference-video") referenceVideoUrl = url;
    else throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", `Unsupported video input role: ${input.role}`, { category: "invalid-request", status: 400 });
  }
  return {
    ...(startFrameUrl ? { startFrameUrl } : {}),
    ...(endFrameUrl ? { endFrameUrl } : {}),
    ...(referenceImages.length > 0 ? { referenceImages } : {}),
    ...(referenceVideoUrl ? { referenceVideoUrl } : {}),
  };
}

function buildParameters(request: MediaSubmitRequest): Record<string, McpPresetValue> {
  const parameters: Record<string, McpPresetValue> = {};
  if (request.durationSec !== undefined) parameters.duration = request.durationSec;
  if (request.resolution !== undefined) parameters.resolution = request.resolution;
  if (request.audio !== undefined) parameters.generateAudio = request.audio;
  return parameters;
}

async function buildRunwayUpscalePlan(
  spec: MediaModelSpec,
  request: MediaSubmitRequest,
  assertTarget: AssertPublicTarget,
): Promise<ToolCallPlan> {
  const isImage = spec.id === "runway/upscale-image";
  const expectedRole = isImage ? "source-image" : "source-video";
  rejectDisallowedTaskFields(request, spec.params.taskFields?.[request.task]?.accepts ?? []);
  const opts = coerceVendorOptions(
    request.vendorOptions,
    spec.params.options ?? [],
    isImage ? UPSCALE_IMAGE_NUMERIC : {},
    request.task,
  );
  if (request.inputs.length !== 1 || request.inputs[0]!.role !== expectedRole) {
    throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", `${spec.id} requires exactly one ${expectedRole} input`, { category: "invalid-request", status: 400 });
  }
  const url = await resolveInputUrl(request.inputs[0]!, assertTarget);
  if (!isImage) return buildRunwayActionCall("upscale-video", { url });
  const upscale: UpscaleImageParams = {
    ...(opts.scaleFactor !== undefined ? { scaleFactor: opts.scaleFactor as 2 | 4 | 8 | 16 } : {}),
    ...(opts.flavor !== undefined ? { flavor: opts.flavor as "sublime" | "photo" | "photo_denoiser" } : {}),
    ...(opts.sharpen !== undefined ? { sharpen: opts.sharpen as number } : {}),
    ...(opts.smartGrain !== undefined ? { smartGrain: opts.smartGrain as number } : {}),
    ...(opts.ultraDetail !== undefined ? { ultraDetail: opts.ultraDetail as number } : {}),
  };
  return buildRunwayActionCall("upscale-image", { url, upscale });
}

export interface RunwayMcpAdapterOptions {
  assertTarget?: AssertPublicTarget;
  snapshotDir?: string;
  packageRoot?: string;
}

export function createRunwayMcpAdapter(options: RunwayMcpAdapterOptions = {}): MediaProviderAdapter {
  const assertTarget = options.assertTarget ?? assertPublicHttps;
  const snapshotDir = options.snapshotDir ?? config.mcp.snapshotDir;
  const packageRoot = options.packageRoot ?? config.storage.packageRoot;
  const discoveredSpecs = new Map<string, MediaModelSpec>();

  return {
    id: "runway-mcp",
    label: "Runway (MCP)",
    route: "mcp",
    errorPrefix: "RUNWAY_MCP",
    credential: {
      keyVocabulary: "runway-mcp",
      mcpProvider: "runway",
      envVars: [],
      configKey: "runwayMcp",
      consoleUrl: "https://app.runwayml.com",
    },
    inputTransport: "upload",
    listModels: () => RUNWAY_MCP_SPECS,
    async discoverModels(): Promise<readonly MediaModelSpec[]> {
      return [...RUNWAY_MCP_SPECS, ...syncDiscoveredRunwaySpecs(snapshotDir, packageRoot, discoveredSpecs)];
    },
    async validateKey(ctx: MediaAdapterContext): Promise<{ ok: boolean; reason?: string }> {
      return validateMcpSession(ctx, "runway");
    },
    uploadInput(ctx: MediaAdapterContext, input: MediaInput): Promise<{ url: string }> {
      return uploadRunwayInput(ctx, input, assertTarget);
    },
    async submit(ctx: MediaAdapterContext, request: MediaSubmitRequest): Promise<MediaJobRef> {
      const spec = SPEC_BY_ID.get(request.model) ?? discoveredSpecs.get(request.model);
      if (!spec) {
        throw new McpAdapterError("MODEL_UNKNOWN", `Unknown Runway MCP model: ${request.model}`, { category: "invalid-request", status: 400 });
      }
      let plan: ToolCallPlan;
      if (spec.id === "runway/upscale-image" || spec.id === "runway/upscale-video") {
        plan = await buildRunwayUpscalePlan(spec, request, assertTarget);
      } else {
        coerceVendorOptions(request.vendorOptions, spec.params.options ?? [], {}, request.task);
        const mappedInputs = await mapRunwayInputs(spec, request, assertTarget);
        const parameters = buildParameters(request);
        const jobReq: MediaJobRequest = {
          kind: spec.kind as "image" | "video",
          prompt: request.prompt ?? "",
          model: spec.upstreamId,
          ...(request.aspectRatio ? { ratio: request.aspectRatio } : {}),
          ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
          ...mappedInputs,
        };
        plan = runwayAdapter.buildGenerateCall(jobReq);
        if (spec.kind === "image" && request.count !== undefined) {
          if (!Number.isInteger(request.count) || request.count < 1 || request.count > 4) {
            throw new McpAdapterError("INVALID_COUNT", "Runway MCP image count must be 1..4", { category: "invalid-request", status: 400 });
          }
          plan.args.count = request.count;
        }
      }
      const manager = requireConnectedMcp(ctx, "runway", "RUNWAY_MCP");
      const raw = await manager.callTool("runway", plan.toolName, plan.args, ctx.signal ? { signal: ctx.signal } : {});
      const taskId = runwayAdapter.parseTaskId(raw);
      if (!taskId) {
        throw new McpAdapterError("TASK_ID_MISSING", "Runway MCP did not return a task id", { category: "upstream", status: 502 });
      }
      return { providerJobId: taskId, pollAfterMs: 3_000, resume: { kind: spec.kind } };
    },
    async poll(ctx: MediaAdapterContext, job: MediaJobRef): Promise<MediaJobState> {
      const manager = requireConnectedMcp(ctx, "runway", "RUNWAY_MCP");
      const plan = runwayAdapter.buildPollCall(job.providerJobId);
      const raw = await manager.callTool("runway", plan.toolName, plan.args, ctx.signal ? { signal: ctx.signal } : {});
      const kind = job.resume?.kind === "image" ? "image" : "video";
      return toMcpPollState(runwayAdapter.parsePoll(raw), kind, "RUNWAY_MCP", assertTarget);
    },
    normalizeError(error: unknown) {
      return normalizeMcpMediaError(error, "RUNWAY_MCP");
    },
  };
}

export const adapter: MediaProviderAdapter = createRunwayMcpAdapter();
