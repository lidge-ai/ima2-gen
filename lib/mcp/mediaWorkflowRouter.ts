// Media workflow router (060 WP6): pure decision table. Callable is judged per
// TOOL (live snapshot presence + schema hash match), never per provider.
// 011 judgments: extend/stitch have NO native tool on either pilot provider.
import { config } from "../../config.js";
import { diffSnapshot } from "./snapshotPipeline.js";
import { loadBundledSnapshot, loadEffectiveSnapshot, readLocalSnapshot } from "./snapshotStore.js";

export type MediaOperation =
  | "video.extend"
  | "video.stitch"
  | "video.upscale"
  | "image.upscale"
  | "video.edit"
  | "video.reframe"
  | "video.edit.preview"
  | "video.edit.submit";

export type MediaActionMode = "native" | "fallback" | "unavailable";

export interface LiveToolInfo {
  name: string;
  /** True when the live schemaHash matches the stored snapshot (no drift). */
  schemaMatch: boolean;
}

export interface MediaActionDecision {
  mode: MediaActionMode;
  /** Native tool name (mode=native) or fallback strategy id (mode=fallback). */
  plan: string | null;
  reason: string;
}

const NATIVE_TOOL: Partial<Record<MediaOperation, Record<string, string>>> = {
  "video.upscale": { runway: "upscale_video" },
  "image.upscale": { runway: "upscale_image" },
  "video.edit": { runway: "edit_video" },
  "video.edit.preview": { runway: "edit_video" },
  "video.edit.submit": { runway: "edit_video" },
};

const FALLBACK: Partial<Record<MediaOperation, string>> = {
  "video.extend": "last-frame-i2v",
  "video.stitch": "local-ffmpeg-concat",
};

export function resolveMediaAction(input: {
  operation: MediaOperation;
  provider: string;
  liveTools: LiveToolInfo[];
}): MediaActionDecision {
  const nativeName = NATIVE_TOOL[input.operation]?.[input.provider];
  if (nativeName) {
    const live = input.liveTools.find((t) => t.name === nativeName);
    if (live?.schemaMatch) {
      return { mode: "native", plan: nativeName, reason: `live tool ${nativeName} present with matching schema` };
    }
    if (live && !live.schemaMatch) {
      return { mode: "unavailable", plan: null, reason: `tool ${nativeName} schema drifted — execution locked` };
    }
    // Native tool absent live -> fall through to fallback when one exists.
  }
  const fallback = FALLBACK[input.operation];
  if (fallback) return { mode: "fallback", plan: fallback, reason: `no native tool for ${input.operation} on ${input.provider} (011 판정)` };
  if (nativeName) return { mode: "unavailable", plan: null, reason: `tool ${nativeName} not present in live tools/list (entitlement)` };
  return { mode: "unavailable", plan: null, reason: `no mapping for ${input.operation} on ${input.provider}` };
}

export const NATIVE_ACTION_TOOLS: Readonly<Record<string, ReadonlySet<string>>> = {
  runway: new Set(["generate_multishot_video", "edit_video", "upscale_image", "upscale_video"]),
  higgsfield: new Set([
    "motion_control",
    "reframe",
    "outpaint_image",
    "remove_background",
    "generate_3d",
    "animation_actions",
    "presets_show",
    "show_characters",
    "upscale_image",
    "upscale_video",
  ]),
};

export interface ActionCallableCheck {
  callable: boolean;
  reason?: string;
}

export interface CheckActionCallableOptions {
  snapshotDir?: string;
  packageRoot?: string;
  driftedTools?: Iterable<string>;
}

/** Verifies a native MCP tool is allowlisted, present in the effective snapshot, and not schema-drifted. */
export function checkActionCallable(
  provider: string,
  toolName: string,
  snapshotDirOrOptions?: string | CheckActionCallableOptions,
): ActionCallableCheck {
  const allowed = NATIVE_ACTION_TOOLS[provider];
  if (!allowed || !allowed.has(toolName)) {
    return { callable: false, reason: `tool ${toolName} is not a registered native action for ${provider}` };
  }
  const opts: CheckActionCallableOptions = typeof snapshotDirOrOptions === "string"
    ? { snapshotDir: snapshotDirOrOptions }
    : (snapshotDirOrOptions ?? {});
  const snapshotDir = opts.snapshotDir ?? config.mcp.snapshotDir;
  const packageRoot = opts.packageRoot ?? config.storage.packageRoot;

  if (opts.driftedTools) {
    for (const name of opts.driftedTools) {
      if (name === toolName) {
        return { callable: false, reason: `tool ${toolName} schema drifted — execution locked` };
      }
    }
  }
  const effective = loadEffectiveSnapshot({ snapshotDir, packageRoot, provider });
  if (!effective) {
    return { callable: false, reason: `no MCP snapshot available for ${provider}` };
  }
  if (!effective.tools.some((tool) => tool.name === toolName)) {
    return { callable: false, reason: `tool ${toolName} not present in live tools/list` };
  }
  const local = readLocalSnapshot(snapshotDir, provider);
  const bundled = loadBundledSnapshot(packageRoot, provider);
  if (local && bundled) {
    const diff = diffSnapshot(bundled, local);
    if (diff.drifted.includes(toolName)) {
      return { callable: false, reason: `tool ${toolName} schema drifted — execution locked` };
    }
  }
  return { callable: true };
}
