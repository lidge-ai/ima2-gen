import { checkActionCallable } from "../../../mcp/mediaWorkflowRouter.js";
import { listProviders } from "../../../mcp/providerRegistry.js";
import type { MediaInputRole, MediaMcpConnectionManager } from "../contract.js";

export type MediaActionProvider = "runway" | "higgsfield";
export type MediaActionOutputKind = "image" | "video" | "3d" | "dynamic" | "none";

export interface MediaActionSpec {
  readonly id: string;
  readonly provider: MediaActionProvider;
  readonly adapter: "runway-mcp" | "higgsfield-mcp";
  readonly toolName: string;
  readonly label: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly billed: boolean;
  readonly outputKind: MediaActionOutputKind;
  readonly inputRoles: readonly MediaInputRole[];
  readonly paramsSchema: Readonly<Record<string, unknown>>;
}

export interface MediaActionDeps {
  generatedDir: string;
  inputsDir: string;
  mcpConnectionManager?: MediaMcpConnectionManager;
  snapshotDir?: string;
  packageRoot?: string;
  fetch?: typeof fetch;
  assertTarget?: (url: URL) => Promise<void>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxWaitMs?: number;
  maxInputBytes?: number;
  maxDownloadBytes?: number;
  thumbnails?: boolean;
}

export interface MediaActionBody {
  action: string;
  inputs: readonly { role: MediaInputRole; ref?: string; filename?: string; url?: string; dataUrl?: string; mimeType?: string }[];
  params: Readonly<Record<string, unknown>>;
  requestId?: string;
  sessionId?: string | null;
  clientNodeId?: string | null;
}

export interface SavedActionOutput {
  kind: "image" | "video" | "3d";
  mediaType: "image" | "video" | "3d";
  filename: string;
  url: string;
  mimeType: string;
  bytes: number;
}

export interface MediaActionCatalogEntry {
  id: string;
  provider: MediaActionProvider;
  adapter: "runway-mcp" | "higgsfield-mcp";
  toolName: string;
  label: string;
  description: string;
  readOnly: boolean;
  billed: boolean;
  inputRoles: readonly MediaInputRole[];
  paramsSchema: Readonly<Record<string, unknown>>;
  available: boolean;
  state: string;
  reason?: string;
}

const KEYFRAME_MODELS = ["nano-banana-pro", "gpt-image-2", "gen-4"] as const;
const OUTPAINT_RATIOS = ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;

export const MEDIA_ACTION_SPECS: readonly MediaActionSpec[] = [
  {
    id: "runway.multishot",
    provider: "runway",
    adapter: "runway-mcp",
    toolName: "generate_multishot_video",
    label: "Runway Multishot Video",
    description: "Generate a 3-5 shot connected narrative video from a story prompt or per-shot prompts.",
    readOnly: false,
    billed: true,
    outputKind: "video",
    inputRoles: ["first-frame"],
    paramsSchema: {
      type: "object",
      properties: {
        storyPrompt: { type: "string", description: "Story description for auto-planned shots." },
        prompt: { type: "string", description: "Alias for storyPrompt." },
        shots: { type: "array", items: { type: "string" }, minItems: 3, maxItems: 5, description: "3-5 custom per-shot prompts." },
        duration: { type: "number", enum: [5, 10, 15], description: "Total duration in seconds." },
        aspectRatio: { type: "string", enum: ["16:9", "1:1", "9:16"] },
        resolution: { type: "string", enum: ["720p", "1080p"] },
        sound: { type: "boolean" },
      },
    },
  },
  {
    id: "runway.edit-video-preview",
    provider: "runway",
    adapter: "runway-mcp",
    toolName: "edit_video",
    label: "Runway Edit Video (Preview)",
    description: "Stage 1: extract and edit a single keyframe from a source video for visual approval.",
    readOnly: false,
    billed: true,
    outputKind: "image",
    inputRoles: ["source-video"],
    paramsSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Targeted edit instruction." },
        keyframeTimestampSeconds: { type: "number", minimum: 0 },
        keyframeModel: { type: "string", enum: [...KEYFRAME_MODELS] },
      },
    },
  },
  {
    id: "runway.edit-video-submit",
    provider: "runway",
    adapter: "runway-mcp",
    toolName: "edit_video",
    label: "Runway Edit Video (Submit)",
    description: "Stage 2: submit a Runway Aleph 2.0 video edit using an approved keyframe image.",
    readOnly: false,
    billed: true,
    outputKind: "video",
    inputRoles: ["source-video", "reference-image"],
    paramsSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Targeted edit instruction." },
        keyframeImageUrl: { type: "string", description: "Approved keyframe image HTTPS URL (or supply reference-image input)." },
        keyframeTimestampSeconds: { type: "number", minimum: 0 },
        extraMotionPrompt: { type: "string" },
      },
    },
  },
  {
    id: "runway.edit-video",
    provider: "runway",
    adapter: "runway-mcp",
    toolName: "edit_video",
    label: "Runway Edit Video",
    description: "One-step Runway Aleph 2.0 video edit with skipPreview enabled.",
    readOnly: false,
    billed: true,
    outputKind: "video",
    inputRoles: ["source-video"],
    paramsSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Targeted edit instruction." },
        keyframeTimestampSeconds: { type: "number", minimum: 0 },
        keyframeModel: { type: "string", enum: [...KEYFRAME_MODELS] },
        extraMotionPrompt: { type: "string" },
        textOnly: { type: "boolean" },
      },
    },
  },
  {
    id: "higgsfield.motion-control",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "motion_control",
    label: "Higgsfield Motion Control",
    description: "Animate a character image using motion and camera movement from a driving video.",
    readOnly: false,
    billed: true,
    outputKind: "video",
    inputRoles: ["source-image", "source-video"],
    paramsSchema: {
      type: "object",
      properties: {
        resolution: { type: "string", enum: ["720p", "1080p"], default: "720p" },
        scene_control: { type: "string", enum: ["image", "video"], default: "image" },
      },
    },
  },
  {
    id: "higgsfield.reframe",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "reframe",
    label: "Higgsfield Reframe Video",
    description: "Expand or reframe an existing video to a target aspect ratio.",
    readOnly: false,
    billed: true,
    outputKind: "video",
    inputRoles: ["source-video", "first-frame", "reference-image"],
    paramsSchema: {
      type: "object",
      required: ["aspect_ratio"],
      properties: {
        aspect_ratio: { type: "string", enum: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"] },
        duration_seconds: { type: "number", exclusiveMinimum: 0, maximum: 60 },
        resolution: { type: "string", enum: ["480p", "720p", "1080p"] },
      },
    },
  },
  {
    id: "higgsfield.outpaint-image",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "outpaint_image",
    label: "Higgsfield Outpaint Image",
    description: "Expand or uncrop an image beyond its original frame.",
    readOnly: false,
    billed: true,
    outputKind: "image",
    inputRoles: ["source-image"],
    paramsSchema: {
      type: "object",
      properties: {
        aspect_ratio: { type: "string", enum: [...OUTPAINT_RATIOS], default: "21:9" },
        width: { type: "integer", minimum: 1 },
        height: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    id: "higgsfield.remove-background",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "remove_background",
    label: "Higgsfield Remove Background",
    description: "Remove the background from an image or video.",
    readOnly: false,
    billed: true,
    outputKind: "dynamic",
    inputRoles: ["source-image", "source-video"],
    paramsSchema: {
      type: "object",
      properties: {
        media_type: { type: "string", enum: ["image", "video"] },
      },
    },
  },
  {
    id: "higgsfield.generate-3d",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "generate_3d",
    label: "Higgsfield Generate 3D",
    description: "Generate a 3D GLB mesh from one or more source images, or rig an existing 3D mesh.",
    readOnly: false,
    billed: true,
    outputKind: "3d",
    inputRoles: ["source-image", "reference-image"],
    paramsSchema: {
      type: "object",
      properties: {
        model: { type: "string", default: "image_to_3d" },
        prompt: { type: "string" },
        count: { type: "integer", minimum: 1, maximum: 4 },
        model_url: { type: "string" },
        enable_animation: { type: "boolean" },
        animation_action_id: { type: "string" },
        enable_pbr: { type: "boolean" },
        enable_rigging: { type: "boolean" },
        texture: { type: "boolean" },
      },
    },
  },
  {
    id: "higgsfield.animation-actions",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "animation_actions",
    label: "Higgsfield 3D Animation Actions",
    description: "Search or browse the 3D rig animation library (read-only).",
    readOnly: true,
    billed: false,
    outputKind: "none",
    inputRoles: [],
    paramsSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        group: { type: "string" },
        category: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        after: { type: "string" },
      },
    },
  },
  {
    id: "higgsfield.presets",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "presets_show",
    label: "Higgsfield Presets",
    description: "List available Higgsfield image-to-video presets (read-only).",
    readOnly: true,
    billed: false,
    outputKind: "none",
    inputRoles: [],
    paramsSchema: { type: "object", properties: {} },
  },
  {
    id: "higgsfield.characters",
    provider: "higgsfield",
    adapter: "higgsfield-mcp",
    toolName: "show_characters",
    label: "Higgsfield Soul Characters",
    description: "List or inspect trained Higgsfield Soul characters (read-only).",
    readOnly: true,
    billed: false,
    outputKind: "none",
    inputRoles: [],
    paramsSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "status"], default: "list" },
        type: { type: "string", enum: ["soul", "soul_2", "soul_cinematic"] },
        soul_id: { type: "string" },
        status: { type: "string", enum: ["ready", "training", "failed"] },
        cursor: { type: "number" },
        size: { type: "integer", minimum: 1, maximum: 100 },
      },
    },
  },
];

const SPEC_BY_ID = new Map(MEDIA_ACTION_SPECS.map((spec) => [spec.id, spec]));

export function getMediaActionSpec(id: string): MediaActionSpec | undefined {
  return SPEC_BY_ID.get(id);
}

export function listMediaActionEntries(options: {
  mcpConnectionManager?: MediaMcpConnectionManager;
  snapshotDir?: string;
  packageRoot?: string;
}): MediaActionCatalogEntry[] {
  const providers = new Map(listProviders(["runway", "higgsfield"]).map((p) => [p.id, p]));
  return MEDIA_ACTION_SPECS.map((spec) => {
    const status = readProviderStatus(options.mcpConnectionManager, spec.provider);
    const descriptor = providers.get(spec.provider);
    let available = true;
    let reason: string | undefined;
    if (!descriptor || !descriptor.executable) {
      available = false;
      reason = descriptor?.lockReason ?? `${spec.provider} MCP execution is locked`;
    } else {
      const check = checkActionCallable(spec.provider, spec.toolName, {
        ...(options.snapshotDir ? { snapshotDir: options.snapshotDir } : {}),
        ...(options.packageRoot ? { packageRoot: options.packageRoot } : {}),
        ...(status.drifted ? { driftedTools: status.drifted } : {}),
      });
      if (!check.callable) {
        available = false;
        reason = check.reason;
      } else if (status.state !== "connected") {
        available = false;
        reason = `${spec.provider} MCP session is ${status.state}`;
      }
    }
    return {
      id: spec.id,
      provider: spec.provider,
      adapter: spec.adapter,
      toolName: spec.toolName,
      label: spec.label,
      description: spec.description,
      readOnly: spec.readOnly,
      billed: spec.billed,
      inputRoles: spec.inputRoles,
      paramsSchema: spec.paramsSchema,
      available,
      state: status.state,
      ...(reason ? { reason } : {}),
    };
  });
}

function readProviderStatus(
  manager: MediaMcpConnectionManager | undefined,
  provider: string,
): { state: string; drifted?: readonly string[] } {
  if (!manager) return { state: "disconnected" };
  try {
    const info = manager.status(provider);
    return {
      state: info.state,
      ...(info.snapshotDiff?.drifted ? { drifted: info.snapshotDiff.drifted } : {}),
    };
  } catch {
    return { state: "disconnected" };
  }
}
