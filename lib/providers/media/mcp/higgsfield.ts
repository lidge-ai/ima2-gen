import { higgsfieldAdapter } from "../../../mcp/adapters/higgsfield.js";
import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import type { McpModelEntry, McpPresetValue } from "../../../mcp/modelCapabilities.js";
import { getProviderModels } from "../../../mcp/modelsCatalog.js";
import type { MediaJobRequest, ToolCallPlan } from "../../../mcp/providerAdapter.js";
import type {
  MediaAdapterContext, MediaInput, MediaJobRef, MediaJobState, MediaModelSpec, MediaOptionSpec, MediaProviderAdapter,
  MediaSubmitRequest, MediaTask,
} from "../contract.js";
import {
  coerceVendorOptions, McpAdapterError, normalizeMcpMediaError, rejectDisallowedTaskFields, requireConnectedMcp,
  toMcpPollState, validateMcpSession, type AssertPublicTarget, type NumericOptionRule,
} from "./shared.js";
import {
  higgsfieldMediaTypeFor, importHiggsfieldUrl, parseHiggsfieldMediaRef, uploadHiggsfieldInput,
  type ParsedHiggsfieldMediaRef,
} from "./uploads.js";

const DOCS_URL = "https://higgsfield.ai";
const USE_UNLIM_OPTION: MediaOptionSpec = { name: "use_unlim", type: "boolean" };
const SOUL_ID_OPTION: MediaOptionSpec = { name: "soul_id", type: "text" };
const RANGE = (min: number, max: number) => Array.from({ length: max - min + 1 }, (_, i) => min + i);
const TOPAZ_RATIOS = ["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
const TOPAZ_RESOLUTIONS = new Set(["1080p", "2160p"]);
const BYTEDANCE_VIDEO_RESOLUTIONS = new Set(["1080p", "2k", "4k"]);

const HIGGSFIELD_NUMERIC_RULES: Readonly<Record<string, NumericOptionRule>> = {
  budget: { integer: true, min: 10, max: 500 },
  cfg_scale: { min: 0, max: 1 },
  width: { integer: true, min: 1 },
  height: { integer: true, min: 1 },
  fps: { integer: true, allowed: [24, 30, 60] },
};

const CINEMA_3_GENRES = ["auto", "action", "horror", "comedy", "noir", "drama", "epic"] as const;
const CINEMA_V2_OPTIONS: readonly MediaOptionSpec[] = [
  USE_UNLIM_OPTION,
  { name: "genre", type: "enum", values: ["auto", "action", "horror", "comedy", "western", "suspense", "intimate", "spectacle"] },
  { name: "mode", type: "enum", values: ["pro", "std"] },
  { name: "speedramp", type: "enum", values: ["auto", "custom", "linear", "slowmo", "speedup", "impact"] },
  { name: "multi_shots", type: "boolean" },
  { name: "multi_shot_mode", type: "enum", values: ["auto", "custom"] },
  { name: "cfg_scale", type: "text" },
  { name: "preset_id", type: "text" },
];
const UPSCALE_IMAGE_OPTIONS: readonly MediaOptionSpec[] = [
  { name: "provider", type: "enum", values: ["bytedance"] },
  { name: "width", type: "text" },
  { name: "height", type: "text" },
];
const UPSCALE_VIDEO_OPTIONS: readonly MediaOptionSpec[] = [
  { name: "provider", type: "enum", values: ["topaz", "bytedance"] },
  { name: "width", type: "text" },
  { name: "height", type: "text" },
  { name: "fps", type: "enum", values: ["24", "30", "60"] },
  { name: "preset", type: "enum", values: ["common", "aigc", "short_series", "ugc", "old_film"] },
];

export const HIGGSFIELD_MCP_SPECS: readonly MediaModelSpec[] = [
  {
    id: "google/nano-banana-2", upstreamId: "nano_banana_2", vendor: "google", label: "Nano Banana 2", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { resolutions: ["1k", "2k", "4k"], aspectRatios: ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"], maxReferenceImages: 4, seed: true, options: [USE_UNLIM_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "google/nano-banana-pro", upstreamId: "nano_banana_pro", vendor: "google", label: "Nano Banana Pro", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { resolutions: ["1k", "2k", "4k"], aspectRatios: ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"], maxReferenceImages: 4, seed: true, options: [USE_UNLIM_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "openai/gpt-image-2", upstreamId: "gpt_image_2", vendor: "openai", label: "GPT Image 2", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { resolutions: ["1k", "2k", "4k"], qualities: ["low", "medium", "high"], aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"], maxReferenceImages: 4, seed: true, options: [USE_UNLIM_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/soul-2", upstreamId: "soul_2", vendor: "higgsfield", label: "Higgsfield Soul 2.0", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { qualities: ["1.5k", "2k"], aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"], maxReferenceImages: 1, seed: true, options: [USE_UNLIM_OPTION, SOUL_ID_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/soul-cinematic", upstreamId: "soul_cinematic", vendor: "higgsfield", label: "Soul Cinema", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { qualities: ["1.5k", "2k"], aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"], maxReferenceImages: 1, seed: true, options: [USE_UNLIM_OPTION, SOUL_ID_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/soul-cast", upstreamId: "soul_cast", vendor: "higgsfield", label: "Soul Cast", kind: "image",
    tasks: ["text-to-image"],
    params: { aspectRatios: ["16:9"], seed: true, options: [USE_UNLIM_OPTION, { name: "budget", type: "text" }] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/soul-location", upstreamId: "soul_location", vendor: "higgsfield", label: "Soul Location", kind: "image",
    tasks: ["text-to-image"],
    params: { aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9", "9:21"], seed: true, options: [USE_UNLIM_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/cinematic-studio-2-5", upstreamId: "cinematic_studio_2_5", vendor: "higgsfield", label: "Cinema Studio Image 2.5", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { resolutions: ["1k", "2k", "4k"], aspectRatios: ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "16:9", "9:16", "21:9"], maxReferenceImages: 4, seed: true, options: [USE_UNLIM_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/marketing-studio-image", upstreamId: "marketing_studio_image", vendor: "higgsfield", label: "Marketing Studio Image", kind: "image",
    tasks: ["text-to-image", "image-to-image"],
    params: { resolutions: ["1k", "2k", "4k"], aspectRatios: ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"], maxReferenceImages: 4, seed: true, options: [USE_UNLIM_OPTION] },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/cinematic-studio-3-0", upstreamId: "cinematic_studio_3_0", vendor: "higgsfield", label: "Cinema Studio Video 3.0", kind: "video",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    params: {
      durationsSec: RANGE(4, 15), resolutions: ["480p", "720p", "1080p", "4k"], aspectRatios: ["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      maxReferenceImages: 4, nativeAudio: true, seed: true,
      options: [USE_UNLIM_OPTION, { name: "genre", type: "enum", values: [...CINEMA_3_GENRES] }],
    },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/cinematic-studio-video", upstreamId: "cinematic_studio_video", vendor: "higgsfield", label: "Cinema Studio Video", kind: "video",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    params: {
      durationsSec: [5, 10], aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16"], maxReferenceImages: 4, nativeAudio: true, seed: true,
      options: [USE_UNLIM_OPTION, { name: "slow_motion", type: "boolean" }],
    },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/cinematic-studio-video-v2", upstreamId: "cinematic_studio_video_v2", vendor: "higgsfield", label: "Cinema Studio Video v2", kind: "video",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    params: {
      durationsSec: RANGE(3, 12), aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16"], maxReferenceImages: 4, nativeAudio: true, seed: true,
      options: CINEMA_V2_OPTIONS,
    },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/marketing-studio-video", upstreamId: "marketing_studio_video", vendor: "higgsfield", label: "Marketing Studio Video", kind: "video",
    tasks: ["text-to-video", "image-to-video", "reference-to-video"],
    params: {
      durationsSec: [...RANGE(4, 12), 15], resolutions: ["480p", "720p", "1080p"], aspectRatios: ["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      maxReferenceImages: 4, nativeAudio: true, seed: true,
      options: [USE_UNLIM_OPTION, { name: "mode", type: "text" }, { name: "width", type: "text" }, { name: "height", type: "text" }],
    },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/preset", upstreamId: "higgsfield_preset", vendor: "higgsfield", label: "Higgsfield Preset", kind: "video",
    tasks: ["image-to-video"],
    params: {
      aspectRatios: ["16:9", "9:16", "1:1"], seed: true,
      inputs: [{ role: "source-image", min: 1, max: 1 }],
      options: [USE_UNLIM_OPTION, { name: "preset_id", type: "text", required: true }],
    },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/upscale-image", upstreamId: "upscale_image", vendor: "higgsfield", label: "Higgsfield Image Upscaler", kind: "image",
    tasks: ["image-upscale"],
    params: {
      resolutions: ["2k", "4k"],
      inputs: [{ role: "source-image", min: 1, max: 1 }],
      taskFields: { "image-upscale": { accepts: ["resolution"], resolutions: ["2k", "4k"] } },
      options: UPSCALE_IMAGE_OPTIONS,
    },
    pricing: [], docsUrl: DOCS_URL,
  },
  {
    id: "higgsfield/upscale-video", upstreamId: "upscale_video", vendor: "higgsfield", label: "Higgsfield Video Upscaler", kind: "video",
    tasks: ["video-upscale"],
    params: {
      resolutions: ["1080p", "2160p", "2k", "4k"],
      aspectRatios: [...TOPAZ_RATIOS],
      inputs: [{ role: "source-video", min: 1, max: 1 }],
      taskFields: { "video-upscale": { accepts: ["resolution", "aspectRatio"], resolutions: ["1080p", "2160p"], aspectRatios: [...TOPAZ_RATIOS] } },
      options: UPSCALE_VIDEO_OPTIONS,
    },
    pricing: [], docsUrl: DOCS_URL,
  },
];

const SPEC_BY_ID = new Map(HIGGSFIELD_MCP_SPECS.map((spec) => [spec.id, spec]));
const KNOWN_UPSTREAM = new Set(HIGGSFIELD_MCP_SPECS.map((spec) => spec.upstreamId));

function slugifyId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "");
}

function stringOptions(entry: McpModelEntry, name: string): string[] | undefined {
  const param = entry.capabilities.parameters.find((p) => p.name === name);
  const values = param?.options?.filter((v): v is string => typeof v === "string");
  return values && values.length > 0 ? values : undefined;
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
  const resolutions = stringOptions(entry, "resolution");
  const qualities = stringOptions(entry, "quality");
  const durationsSec = kind === "video" ? durationValues(entry) : undefined;
  return {
    id: `higgsfield/${slug}`, upstreamId: entry.id, vendor: "higgsfield", label: entry.label, kind, tasks,
    params: {
      ...(durationsSec ? { durationsSec } : {}),
      ...(resolutions ? { resolutions } : {}),
      ...(qualities ? { qualities } : {}),
      ...(entry.capabilities.aspectRatios.length > 0 ? { aspectRatios: entry.capabilities.aspectRatios } : {}),
      ...(roles.includes("image_references") ? { maxReferenceImages: 4 } : {}),
      ...(roles.includes("video_references") ? { maxReferenceVideos: 1 } : {}),
      options: [USE_UNLIM_OPTION],
    },
    pricing: [], docsUrl: DOCS_URL,
  };
}

async function resolveHiggsfieldMediaRef(
  ctx: MediaAdapterContext,
  input: MediaInput,
  assertTarget: AssertPublicTarget,
): Promise<ParsedHiggsfieldMediaRef> {
  if (!input.url) {
    throw new McpAdapterError("INPUT_URL_MISSING", `Input (${input.role}) must be uploaded before submit`, { category: "invalid-request", status: 400 });
  }
  const uploaded = parseHiggsfieldMediaRef(input.url);
  if (uploaded) return uploaded;
  if (/^https:\/\//i.test(input.url)) {
    const mediaId = await importHiggsfieldUrl(ctx, input.url, higgsfieldMediaTypeFor(input.mimeType), assertTarget);
    return { mediaId };
  }
  throw new McpAdapterError("INPUT_URL_INVALID", `Unsupported Higgsfield input URL scheme for ${input.role}`, { category: "invalid-request", status: 400 });
}

async function mapHiggsfieldInputs(
  ctx: MediaAdapterContext,
  spec: MediaModelSpec,
  request: MediaSubmitRequest,
  assertTarget: AssertPublicTarget,
): Promise<Pick<MediaJobRequest, "startFrameUrl" | "endFrameUrl" | "referenceImages" | "referenceVideoUrl">> {
  if (spec.upstreamId === "higgsfield_preset") {
    if (request.inputs.length !== 1 || request.inputs[0]!.role !== "source-image") {
      throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", "higgsfield/preset requires exactly one source-image input", { category: "invalid-request", status: 400 });
    }
    const { mediaId } = await resolveHiggsfieldMediaRef(ctx, request.inputs[0]!, assertTarget);
    return { referenceImages: [{ url: mediaId }] };
  }
  let startFrameUrl: string | undefined;
  let endFrameUrl: string | undefined;
  let referenceVideoUrl: string | undefined;
  const referenceImages: Array<{ url: string }> = [];
  for (const input of request.inputs) {
    const { mediaId } = await resolveHiggsfieldMediaRef(ctx, input, assertTarget);
    if (spec.kind === "image") {
      if (input.role === "source-image" || input.role === "reference-image") referenceImages.push({ url: mediaId });
      else throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", `Unsupported image input role: ${input.role}`, { category: "invalid-request", status: 400 });
      continue;
    }
    if (input.role === "first-frame") startFrameUrl = mediaId;
    else if (input.role === "last-frame") endFrameUrl = mediaId;
    else if (input.role === "source-image" && request.task === "image-to-video" && !startFrameUrl) startFrameUrl = mediaId;
    else if (input.role === "reference-image" || input.role === "source-image") referenceImages.push({ url: mediaId });
    else if (input.role === "source-video" || input.role === "reference-video") referenceVideoUrl = mediaId;
    else throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", `Unsupported video input role: ${input.role}`, { category: "invalid-request", status: 400 });
  }
  return {
    ...(startFrameUrl ? { startFrameUrl } : {}),
    ...(endFrameUrl ? { endFrameUrl } : {}),
    ...(referenceImages.length > 0 ? { referenceImages } : {}),
    ...(referenceVideoUrl ? { referenceVideoUrl } : {}),
  };
}

function buildParameters(spec: MediaModelSpec, request: MediaSubmitRequest): Record<string, McpPresetValue> {
  const vendor = coerceVendorOptions(request.vendorOptions, spec.params.options ?? [], HIGGSFIELD_NUMERIC_RULES, request.task);
  const parameters: Record<string, McpPresetValue> = { ...vendor };
  if (request.durationSec !== undefined) parameters.duration = request.durationSec;
  if (request.resolution !== undefined) parameters.resolution = request.resolution;
  if (request.quality !== undefined) parameters.quality = request.quality;
  if (request.count !== undefined) parameters.count = request.count;
  if (request.seed !== undefined) parameters.seed = request.seed;
  if (request.audio !== undefined) {
    if (spec.upstreamId === "cinematic_studio_video") parameters.sound = request.audio;
    else if (spec.upstreamId === "cinematic_studio_video_v2") parameters.sound = request.audio ? "on" : "off";
    else parameters.generate_audio = request.audio;
  }
  return parameters;
}

async function buildUpscaleImagePlan(
  ctx: MediaAdapterContext, spec: MediaModelSpec, request: MediaSubmitRequest, assertTarget: AssertPublicTarget,
): Promise<ToolCallPlan> {
  rejectDisallowedTaskFields(request, spec.params.taskFields?.[request.task]?.accepts ?? []);
  const opts = coerceVendorOptions(request.vendorOptions, spec.params.options ?? [], HIGGSFIELD_NUMERIC_RULES, request.task);
  if (request.inputs.length !== 1 || request.inputs[0]!.role !== "source-image") {
    throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", "higgsfield/upscale-image requires exactly one source-image input", { category: "invalid-request", status: 400 });
  }
  const ref = await resolveHiggsfieldMediaRef(ctx, request.inputs[0]!, assertTarget);
  const width = (opts.width as number | undefined) ?? ref.width;
  const height = (opts.height as number | undefined) ?? ref.height;
  if (!width || !height) {
    throw new McpAdapterError("INVALID_REQUEST", "higgsfield/upscale-image requires source image width and height", { category: "invalid-request", status: 400 });
  }
  return {
    toolName: "upscale_image",
    args: { params: { provider: (opts.provider as string | undefined) ?? "bytedance", image_id: ref.mediaId, width, height, ...(request.resolution ? { resolution: request.resolution } : {}) } },
  };
}

function buildTopazUpscaleVideoPlan(mediaId: string, request: MediaSubmitRequest, opts: Record<string, McpPresetValue>): ToolCallPlan {
  if (opts.width !== undefined || opts.height !== undefined || opts.fps !== undefined || opts.preset !== undefined) {
    throw new McpAdapterError("INVALID_OPTION", "topaz video upscale does not accept width, height, fps, or preset", { category: "invalid-request", status: 400 });
  }
  if (request.resolution && !TOPAZ_RESOLUTIONS.has(request.resolution)) {
    throw new McpAdapterError("INVALID_REQUEST", `topaz video upscale resolution must be 1080p or 2160p (got ${request.resolution})`, { category: "invalid-request", status: 400 });
  }
  return {
    toolName: "upscale_video",
    args: {
      params: {
        provider: "topaz", video_id: mediaId,
        ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
        ...(request.resolution ? { resolution: request.resolution } : {}),
      },
    },
  };
}

function buildBytedanceUpscaleVideoPlan(ref: ParsedHiggsfieldMediaRef, request: MediaSubmitRequest, opts: Record<string, McpPresetValue>): ToolCallPlan {
  if (request.aspectRatio) {
    throw new McpAdapterError("INVALID_REQUEST", "bytedance video upscale does not accept aspectRatio", { category: "invalid-request", status: 400 });
  }
  if (request.resolution && !BYTEDANCE_VIDEO_RESOLUTIONS.has(request.resolution)) {
    throw new McpAdapterError("INVALID_REQUEST", `bytedance video upscale resolution must be 1080p, 2k, or 4k (got ${request.resolution})`, { category: "invalid-request", status: 400 });
  }
  const width = (opts.width as number | undefined) ?? ref.width;
  const height = (opts.height as number | undefined) ?? ref.height;
  if (!width || !height) {
    throw new McpAdapterError("INVALID_REQUEST", "bytedance video upscale requires source video width and height", { category: "invalid-request", status: 400 });
  }
  return {
    toolName: "upscale_video",
    args: {
      params: {
        provider: "bytedance", video_id: ref.mediaId, width, height,
        ...(opts.fps !== undefined ? { fps: opts.fps } : {}),
        ...(request.resolution ? { resolution: request.resolution } : {}),
        ...(opts.preset !== undefined ? { preset: opts.preset } : {}),
      },
    },
  };
}

async function buildUpscaleVideoPlan(
  ctx: MediaAdapterContext, spec: MediaModelSpec, request: MediaSubmitRequest, assertTarget: AssertPublicTarget,
): Promise<ToolCallPlan> {
  rejectDisallowedTaskFields(request, spec.params.taskFields?.[request.task]?.accepts ?? []);
  const opts = coerceVendorOptions(request.vendorOptions, spec.params.options ?? [], HIGGSFIELD_NUMERIC_RULES, request.task);
  if (request.inputs.length !== 1 || request.inputs[0]!.role !== "source-video") {
    throw new McpAdapterError("INPUT_ROLE_UNSUPPORTED", "higgsfield/upscale-video requires exactly one source-video input", { category: "invalid-request", status: 400 });
  }
  const ref = await resolveHiggsfieldMediaRef(ctx, request.inputs[0]!, assertTarget);
  return ((opts.provider as string | undefined) ?? "topaz") === "topaz"
    ? buildTopazUpscaleVideoPlan(ref.mediaId, request, opts)
    : buildBytedanceUpscaleVideoPlan(ref, request, opts);
}

export interface HiggsfieldMcpAdapterOptions {
  assertTarget?: AssertPublicTarget;
}

export function createHiggsfieldMcpAdapter(options: HiggsfieldMcpAdapterOptions = {}): MediaProviderAdapter {
  const assertTarget = options.assertTarget ?? assertPublicHttps;
  const discoveredSpecs = new Map<string, MediaModelSpec>();

  return {
    id: "higgsfield-mcp",
    label: "Higgsfield (MCP)",
    route: "mcp",
    errorPrefix: "HIGGSFIELD_MCP",
    credential: {
      keyVocabulary: "higgsfield-mcp",
      mcpProvider: "higgsfield",
      envVars: [],
      configKey: "higgsfieldMcp",
      consoleUrl: "https://higgsfield.ai",
    },
    inputTransport: "upload",
    listModels: () => HIGGSFIELD_MCP_SPECS,
    async discoverModels(ctx: MediaAdapterContext): Promise<readonly MediaModelSpec[]> {
      if (!validateMcpSession(ctx, "higgsfield").ok || !ctx.mcpConnectionManager) return [...HIGGSFIELD_MCP_SPECS];
      const manager = ctx.mcpConnectionManager;
      const live = await getProviderModels("higgsfield", manager.callTool.bind(manager), ctx.signal ? { signal: ctx.signal } : {});
      discoveredSpecs.clear();
      const extra: MediaModelSpec[] = [];
      for (const [kind, entries] of [["image", live.image], ["video", live.video]] as const) {
        for (const entry of entries) {
          if (KNOWN_UPSTREAM.has(entry.id)) continue;
          const spec = entryToMediaSpec(entry, kind);
          if (spec && !discoveredSpecs.has(spec.id)) {
            discoveredSpecs.set(spec.id, spec);
            extra.push(spec);
          }
        }
      }
      return [...HIGGSFIELD_MCP_SPECS, ...extra];
    },
    async validateKey(ctx: MediaAdapterContext): Promise<{ ok: boolean; reason?: string }> {
      return validateMcpSession(ctx, "higgsfield");
    },
    uploadInput(ctx: MediaAdapterContext, input: MediaInput): Promise<{ url: string }> {
      return uploadHiggsfieldInput(ctx, input, assertTarget);
    },
    async submit(ctx: MediaAdapterContext, request: MediaSubmitRequest): Promise<MediaJobRef> {
      const spec = SPEC_BY_ID.get(request.model) ?? discoveredSpecs.get(request.model);
      if (!spec) {
        throw new McpAdapterError("MODEL_UNKNOWN", `Unknown Higgsfield MCP model: ${request.model}`, { category: "invalid-request", status: 400 });
      }
      let plan: ToolCallPlan;
      if (spec.id === "higgsfield/upscale-image") {
        plan = await buildUpscaleImagePlan(ctx, spec, request, assertTarget);
      } else if (spec.id === "higgsfield/upscale-video") {
        plan = await buildUpscaleVideoPlan(ctx, spec, request, assertTarget);
      } else {
        const parameters = buildParameters(spec, request);
        requireConnectedMcp(ctx, "higgsfield", "HIGGSFIELD_MCP");
        const mappedInputs = await mapHiggsfieldInputs(ctx, spec, request, assertTarget);
        const jobReq: MediaJobRequest = {
          kind: spec.kind as "image" | "video",
          prompt: request.prompt ?? "",
          model: spec.upstreamId,
          ...(request.aspectRatio ? { ratio: request.aspectRatio } : {}),
          ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
          ...mappedInputs,
        };
        plan = higgsfieldAdapter.buildGenerateCall(jobReq);
      }
      const manager = requireConnectedMcp(ctx, "higgsfield", "HIGGSFIELD_MCP");
      const raw = await manager.callTool("higgsfield", plan.toolName, plan.args, ctx.signal ? { signal: ctx.signal } : {});
      const taskId = higgsfieldAdapter.parseTaskId(raw);
      if (!taskId) {
        throw new McpAdapterError("TASK_ID_MISSING", "Higgsfield MCP did not return a task id", { category: "upstream", status: 502 });
      }
      return { providerJobId: taskId, pollAfterMs: 3_000, resume: { kind: spec.kind } };
    },
    async poll(ctx: MediaAdapterContext, job: MediaJobRef): Promise<MediaJobState> {
      const manager = requireConnectedMcp(ctx, "higgsfield", "HIGGSFIELD_MCP");
      const raw = await manager.callTool(
        "higgsfield", "job_status", { jobId: job.providerJobId, sync: false }, ctx.signal ? { signal: ctx.signal } : {},
      );
      const kind = job.resume?.kind === "image" ? "image" : job.resume?.kind === "audio" ? "audio" : "video";
      return toMcpPollState(higgsfieldAdapter.parsePoll(raw), kind, "HIGGSFIELD_MCP", assertTarget);
    },
    normalizeError(error: unknown) {
      return normalizeMcpMediaError(error, "HIGGSFIELD_MCP");
    },
  };
}

export const adapter: MediaProviderAdapter = createHiggsfieldMcpAdapter();
