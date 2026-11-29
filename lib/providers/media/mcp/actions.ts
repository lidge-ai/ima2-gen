import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { buildMultishotCall, buildRunwayActionCall, runwayAdapter } from "../../../mcp/adapters/runway.js";
import { higgsfieldAdapter } from "../../../mcp/adapters/higgsfield.js";
import { assertPublicHttps } from "../../../mcp/downloadMediaResult.js";
import { executeEditVideoPreview } from "../../../mcp/editVideoPreview.js";
import { checkActionCallable } from "../../../mcp/mediaWorkflowRouter.js";
import type { MediaTaskPoll, ToolCallPlan } from "../../../mcp/providerAdapter.js";
import { publish } from "../../../eventBus.js";
import { makeGenerationCanceledError } from "../../../generationCancel.js";
import { invalidateHistoryIndex } from "../../../historyIndex.js";
import { finishJob, isJobCanceled, isStartJobFailure, registerJobAbortController, setJobPhase, startJob } from "../../../inflight.js";
import { logEvent } from "../../../logger.js";
import { publishJobEvent } from "../../../ssePublish.js";
import { persistVideoArtifact } from "../../../videoArtifactPersistence.js";
import type { MediaAdapterContext, MediaInput, MediaMcpConnectionManager } from "../contract.js";
import { MediaJobError, mediaJobErrorFromProvider } from "../errors.js";
import { resolveMediaInputRef } from "../inputs.js";
import { baseMime, extFromMime, mimeFromName, sniffMime } from "../mime.js";
import { saveOutput } from "../runnerOutputs.js";
import { DEFAULT_MAX_DOWNLOAD_BYTES, DEFAULT_MAX_INPUT_BYTES, type MediaRunnerDeps } from "../runnerTypes.js";
import {
  getMediaActionSpec, type MediaActionBody, type MediaActionDeps, type MediaActionSpec, type SavedActionOutput,
} from "./actionSpecs.js";
import { guessOutputMime, McpAdapterError, normalizeMcpMediaError, requireConnectedMcp, validateOutputUrl, type AssertPublicTarget } from "./shared.js";
import { higgsfieldMediaTypeFor, importHiggsfieldUrl, parseHiggsfieldMediaRef, uploadHiggsfieldInput, uploadRunwayInput, type ParsedHiggsfieldMediaRef } from "./uploads.js";

export type { MediaActionBody, MediaActionDeps, SavedActionOutput } from "./actionSpecs.js";

const DEFAULT_RATIONALE = "ima2 local studio: user-initiated native MCP media action.";
const REFRAME_RATIOS = new Set(["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"]);
const BLOCKED_3D_KEYS = new Set(["get_cost", "confirm_billing_purchase", "cancel_trial_auto_renewal", "confirm_trial_cancel"]);

export interface PreparedMediaAction {
  spec: MediaActionSpec;
  manager: MediaMcpConnectionManager;
  inputs: readonly MediaInput[];
  params: Readonly<Record<string, unknown>>;
  outputKind: "image" | "video" | "3d" | "none";
}

const badParams = (msg: string) => new MediaJobError("MEDIA_ACTION_INVALID_PARAMS", msg, { status: 400, category: "invalid-request" });
const optStr = (p: Readonly<Record<string, unknown>>, k: string) => (typeof p[k] === "string" && p[k].trim().length > 0 ? p[k].trim() : undefined);
const optNum = (p: Readonly<Record<string, unknown>>, k: string) => (typeof p[k] === "number" && Number.isFinite(p[k]) ? p[k] : undefined);
const optBool = (p: Readonly<Record<string, unknown>>, k: string) => (typeof p[k] === "boolean" ? p[k] : undefined);
const errorPrefixFor = (provider: "runway" | "higgsfield") => (provider === "runway" ? "RUNWAY_MCP" : "HIGGSFIELD_MCP");

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(makeGenerationCanceledError()); }, { once: true });
  });
}

function validateRunwayAction(id: string, inputs: readonly MediaInput[], params: Readonly<Record<string, unknown>>): "image" | "video" {
  const count = (role: string) => inputs.filter((i) => i.role === role).length;
  if (id === "runway.multishot") {
    const prompt = optStr(params, "storyPrompt") ?? optStr(params, "prompt");
    const shots = Array.isArray(params.shots) ? params.shots.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
    if (!prompt && shots.length === 0) throw badParams("runway.multishot requires storyPrompt/prompt or 3-5 shots");
    if (shots.length > 0 && (shots.length < 3 || shots.length > 5)) throw badParams("runway.multishot shots must have 3-5 entries");
    return "video";
  }
  if (count("source-video") !== 1) throw badParams(`${id} requires one source-video input`);
  if (!optStr(params, "prompt")) throw badParams(`${id} requires params.prompt`);
  if (id === "runway.edit-video-submit" && !optStr(params, "keyframeImageUrl") && count("reference-image") + count("first-frame") === 0) {
    throw badParams("runway.edit-video-submit requires params.keyframeImageUrl or a reference-image input");
  }
  return id === "runway.edit-video-preview" ? "image" : "video";
}

function validateHiggsfieldAction(id: string, inputs: readonly MediaInput[], params: Readonly<Record<string, unknown>>): "image" | "video" | "3d" | "none" {
  const count = (role: string) => inputs.filter((i) => i.role === role).length;
  if (id === "higgsfield.motion-control") {
    if (count("source-image") !== 1 || count("source-video") !== 1) throw badParams("higgsfield.motion-control requires one source-image and one source-video");
    return "video";
  }
  if (id === "higgsfield.reframe") {
    if (count("source-video") !== 1) throw badParams("higgsfield.reframe requires one source-video input");
    const ratio = optStr(params, "aspect_ratio");
    if (!ratio || !REFRAME_RATIOS.has(ratio)) throw badParams("higgsfield.reframe requires params.aspect_ratio");
    return "video";
  }
  if (id === "higgsfield.outpaint-image") {
    if (count("source-image") !== 1) throw badParams("higgsfield.outpaint-image requires one source-image input");
    if ((params.width !== undefined) !== (params.height !== undefined)) throw badParams("higgsfield.outpaint-image requires width and height together");
    return "image";
  }
  if (id === "higgsfield.remove-background") {
    if (inputs.length !== 1 || (inputs[0]!.role !== "source-image" && inputs[0]!.role !== "source-video")) {
      throw badParams("higgsfield.remove-background requires one source-image or source-video input");
    }
    return inputs[0]!.role === "source-video" ? "video" : "image";
  }
  if (id === "higgsfield.generate-3d") {
    const model = optStr(params, "model") ?? "image_to_3d";
    if (model === "3d_rigging" && !optStr(params, "model_url")) throw badParams("higgsfield.generate-3d (3d_rigging) requires params.model_url");
    if (model !== "3d_rigging" && (inputs.length < 1 || inputs.length > 4)) throw badParams("higgsfield.generate-3d requires 1-4 image inputs");
    return "3d";
  }
  if (id === "higgsfield.characters") {
    const action = optStr(params, "action");
    if (action && action !== "list" && action !== "status") throw badParams("higgsfield.characters is read-only (action must be list or status)");
    if (params.name !== undefined || params.images !== undefined || params.medias !== undefined) {
      throw badParams("higgsfield.characters is read-only and does not allow training parameters");
    }
  }
  return "none";
}

export async function prepareMediaAction(deps: MediaActionDeps, body: MediaActionBody): Promise<PreparedMediaAction> {
  const spec = getMediaActionSpec(body.action);
  if (!spec) throw new MediaJobError("MEDIA_ACTION_UNKNOWN", `Unknown media action: ${body.action}`, { status: 404, category: "not-found" });
  const statusDrifted = (() => { try { return deps.mcpConnectionManager?.status(spec.provider).snapshotDiff?.drifted; } catch { return undefined; } })();
  const callable = checkActionCallable(spec.provider, spec.toolName, {
    ...(deps.snapshotDir ? { snapshotDir: deps.snapshotDir } : {}),
    ...(deps.packageRoot ? { packageRoot: deps.packageRoot } : {}),
    ...(statusDrifted ? { driftedTools: statusDrifted } : {}),
  });
  if (!callable.callable) {
    throw new MediaJobError("MEDIA_ACTION_UNAVAILABLE", callable.reason ?? `${spec.id} is unavailable`, { status: 409, category: "invalid-request" });
  }
  const actx: MediaAdapterContext = {
    apiKey: "", fetch: deps.fetch ?? globalThis.fetch,
    ...(deps.mcpConnectionManager ? { mcpConnectionManager: deps.mcpConnectionManager } : {}),
  };
  let manager: MediaMcpConnectionManager;
  try {
    manager = requireConnectedMcp(actx, spec.provider, errorPrefixFor(spec.provider));
  } catch (error) {
    throw mediaJobErrorFromProvider(normalizeMcpMediaError(error, errorPrefixFor(spec.provider)));
  }
  const dirs = { generatedDir: deps.generatedDir, inputsDir: deps.inputsDir, maxBytes: deps.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES };
  const inputs = await Promise.all(body.inputs.map((ref) => resolveMediaInputRef(ref, dirs)));
  const outputKind = spec.provider === "runway"
    ? validateRunwayAction(spec.id, inputs, body.params)
    : validateHiggsfieldAction(spec.id, inputs, body.params);
  return { spec, manager, inputs, params: body.params, outputKind };
}

export async function executeSyncMediaAction(prepared: PreparedMediaAction): Promise<Record<string, unknown>> {
  const { spec, params } = prepared;
  const args: Record<string, unknown> = spec.id === "higgsfield.presets"
    ? {}
    : spec.id === "higgsfield.animation-actions"
      ? {
        ...(optStr(params, "query") ? { query: optStr(params, "query") } : {}),
        ...(optStr(params, "group") ? { group: optStr(params, "group") } : {}),
        ...(optStr(params, "category") ? { category: optStr(params, "category") } : {}),
        ...(optNum(params, "limit") !== undefined ? { limit: optNum(params, "limit") } : {}),
        ...(optStr(params, "after") ? { after: optStr(params, "after") } : {}),
      }
      : {
        action: optStr(params, "action") === "status" ? "status" : "list",
        ...(optStr(params, "type") ? { type: optStr(params, "type") } : {}),
        ...(optStr(params, "soul_id") ? { soul_id: optStr(params, "soul_id") } : {}),
        ...(optStr(params, "status") ? { status: optStr(params, "status") } : {}),
        ...(optNum(params, "cursor") !== undefined ? { cursor: optNum(params, "cursor") } : {}),
        ...(optNum(params, "size") !== undefined ? { size: optNum(params, "size") } : {}),
      };
  try {
    const raw = await prepared.manager.callTool(spec.provider, spec.toolName, args, { timeoutMs: 30_000 });
    return { ok: true, sync: true, action: spec.id, adapter: spec.adapter, data: (raw.structuredContent as unknown) ?? raw };
  } catch (error) {
    throw mediaJobErrorFromProvider(normalizeMcpMediaError(error, errorPrefixFor(spec.provider)));
  }
}

async function resolveRunwayUrl(actx: MediaAdapterContext, input: MediaInput, assertTarget: AssertPublicTarget): Promise<string> {
  return input.bytes ? (await uploadRunwayInput(actx, input, assertTarget)).url : validateOutputUrl(input.url!, assertTarget);
}

async function resolveHiggsfieldRef(actx: MediaAdapterContext, input: MediaInput, assertTarget: AssertPublicTarget): Promise<ParsedHiggsfieldMediaRef> {
  if (input.bytes) {
    const parsed = parseHiggsfieldMediaRef((await uploadHiggsfieldInput(actx, input, assertTarget)).url);
    if (!parsed) throw new McpAdapterError("UPLOAD_INVALID", "Invalid Higgsfield upload reference", { category: "upstream", status: 502 });
    return parsed;
  }
  const existing = parseHiggsfieldMediaRef(input.url!);
  return existing ?? { mediaId: await importHiggsfieldUrl(actx, input.url!, higgsfieldMediaTypeFor(input.mimeType), assertTarget) };
}

async function buildRunwayPlan(prepared: PreparedMediaAction, actx: MediaAdapterContext, assertTarget: AssertPublicTarget): Promise<ToolCallPlan> {
  const { spec, inputs, params } = prepared;
  if (spec.id === "runway.multishot") {
    const first = inputs.find((i) => i.role === "first-frame" || i.role === "source-image");
    const firstSceneImageUrl = first ? await resolveRunwayUrl(actx, first, assertTarget) : undefined;
    const shots = Array.isArray(params.shots) ? params.shots.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : undefined;
    return buildMultishotCall({
      storyPrompt: optStr(params, "storyPrompt") ?? optStr(params, "prompt"),
      ...(shots?.length ? { shots } : {}),
      ...(optNum(params, "duration") !== undefined ? { duration: optNum(params, "duration") as 5 | 10 | 15 } : {}),
      ...(optStr(params, "aspectRatio") ? { aspectRatio: optStr(params, "aspectRatio") } : {}),
      ...(optStr(params, "resolution") ? { resolution: optStr(params, "resolution") as "720p" | "1080p" } : {}),
      ...(optBool(params, "sound") !== undefined ? { sound: optBool(params, "sound") } : {}),
      ...(firstSceneImageUrl ? { firstSceneImageUrl } : {}),
    });
  }
  const videoUrl = await resolveRunwayUrl(actx, inputs.find((i) => i.role === "source-video")!, assertTarget);
  const prompt = optStr(params, "prompt")!;
  const ts = optNum(params, "keyframeTimestampSeconds");
  const model = optStr(params, "keyframeModel");
  if (spec.id === "runway.edit-video-preview") {
    return buildRunwayActionCall("edit-video-preview", { url: videoUrl, prompt, ...(ts !== undefined ? { keyframeTimestampSeconds: ts } : {}), ...(model ? { keyframeModel: model } : {}) });
  }
  if (spec.id === "runway.edit-video-submit") {
    const kfInput = inputs.find((i) => i.role === "reference-image" || i.role === "first-frame");
    const keyframeImageUrl = optStr(params, "keyframeImageUrl")
      ? await validateOutputUrl(optStr(params, "keyframeImageUrl")!, assertTarget)
      : await resolveRunwayUrl(actx, kfInput!, assertTarget);
    const plan = buildRunwayActionCall("edit-video-submit", { url: videoUrl, prompt, keyframeImageUrl, ...(ts !== undefined ? { keyframeTimestampSeconds: ts } : {}) });
    if (optStr(params, "extraMotionPrompt")) plan.args.extraMotionPrompt = optStr(params, "extraMotionPrompt");
    return plan;
  }
  return {
    toolName: "edit_video",
    args: {
      rationale: DEFAULT_RATIONALE, promptText: prompt, video: { url: videoUrl }, skipPreview: true,
      ...(ts !== undefined ? { keyframeTimestampSeconds: ts } : {}), ...(model ? { keyframeModel: model } : {}),
      ...(optStr(params, "extraMotionPrompt") ? { extraMotionPrompt: optStr(params, "extraMotionPrompt") } : {}),
      ...(optBool(params, "textOnly") !== undefined ? { textOnly: optBool(params, "textOnly") } : {}),
    },
  };
}

async function buildHiggsfieldPlan(prepared: PreparedMediaAction, actx: MediaAdapterContext, assertTarget: AssertPublicTarget): Promise<ToolCallPlan> {
  const { spec, inputs, params } = prepared;
  if (spec.id === "higgsfield.motion-control") {
    const img = await resolveHiggsfieldRef(actx, inputs.find((i) => i.role === "source-image")!, assertTarget);
    const vid = await resolveHiggsfieldRef(actx, inputs.find((i) => i.role === "source-video")!, assertTarget);
    return {
      toolName: "motion_control",
      args: { params: { image_id: img.mediaId, motion_video_id: vid.mediaId, ...(optStr(params, "resolution") ? { resolution: optStr(params, "resolution") } : {}), ...(optStr(params, "scene_control") ? { scene_control: optStr(params, "scene_control") } : {}) } },
    };
  }
  if (spec.id === "higgsfield.reframe") {
    const vid = await resolveHiggsfieldRef(actx, inputs.find((i) => i.role === "source-video")!, assertTarget);
    const medias: Array<{ value: string; role: string }> = [{ value: vid.mediaId, role: "video" }];
    for (const input of inputs.filter((i) => i.role === "first-frame" || i.role === "reference-image")) {
      const ref = await resolveHiggsfieldRef(actx, input, assertTarget);
      medias.push({ value: ref.mediaId, role: input.role === "first-frame" ? "start_image" : "image" });
    }
    const duration = optNum(params, "duration_seconds") ?? vid.durationSec;
    return {
      toolName: "reframe",
      args: { params: { aspect_ratio: optStr(params, "aspect_ratio")!, medias, ...(duration !== undefined ? { duration_seconds: duration } : {}), ...(optStr(params, "resolution") ? { resolution: optStr(params, "resolution") } : {}) } },
    };
  }
  if (spec.id === "higgsfield.outpaint-image") {
    const img = await resolveHiggsfieldRef(actx, inputs[0]!, assertTarget);
    const width = optNum(params, "width"), height = optNum(params, "height");
    return {
      toolName: "outpaint_image",
      args: { params: { image_id: img.mediaId, ...(optStr(params, "aspect_ratio") ? { aspect_ratio: optStr(params, "aspect_ratio") } : {}), ...(width !== undefined && height !== undefined ? { width, height } : {}) } },
    };
  }
  if (spec.id === "higgsfield.remove-background") {
    const ref = await resolveHiggsfieldRef(actx, inputs[0]!, assertTarget);
    return { toolName: "remove_background", args: { params: { media_id: ref.mediaId, media_type: inputs[0]!.role === "source-video" ? "video" : "image" } } };
  }
  const model = optStr(params, "model") ?? "image_to_3d";
  const medias = await Promise.all(inputs.map(async (input) => ({ value: (await resolveHiggsfieldRef(actx, input, assertTarget)).mediaId, role: "image" })));
  const extra = Object.fromEntries(Object.entries(params).filter(([k, v]) => !BLOCKED_3D_KEYS.has(k) && k !== "model" && v !== undefined));
  return { toolName: "generate_3d", args: { params: { model, ...extra, ...(medias.length > 0 ? { medias } : {}) } } };
}

async function pollActionTask(deps: MediaActionDeps, prepared: PreparedMediaAction, taskId: string, signal: AbortSignal, requestId: string): Promise<MediaTaskPoll> {
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = Date.now() + (deps.maxWaitMs ?? 12 * 60_000);
  let interval = 3_000;
  for (;;) {
    if (signal.aborted) throw makeGenerationCanceledError();
    if (Date.now() > deadline) throw new McpAdapterError("TIMEOUT", `Action task ${taskId} timed out`, { category: "timeout", status: 504, retryable: true });
    const raw = prepared.spec.provider === "runway"
      ? await prepared.manager.callTool("runway", "get_task", { rationale: DEFAULT_RATIONALE, id: taskId }, { signal })
      : await prepared.manager.callTool("higgsfield", "job_status", { jobId: taskId, sync: false }, { signal });
    const poll = prepared.spec.provider === "runway" ? runwayAdapter.parsePoll(raw) : higgsfieldAdapter.parsePoll(raw);
    if (poll.status === "succeeded" || poll.status === "failed" || poll.status === "canceled") return poll;
    publish(requestId, "progress", { requestId, jobKind: "media", action: prepared.spec.id, status: poll.status });
    await sleep(interval, signal);
    interval = Math.min(interval * 1.5, 10_000);
  }
}

async function save3dOutput(generatedDir: string, buffer: Buffer, metadata: Record<string, unknown>): Promise<SavedActionOutput> {
  await mkdir(generatedDir, { recursive: true });
  const filename = `${Date.now()}_${randomBytes(8).toString("hex")}.glb`;
  const mimeType = "model/gltf-binary";
  await persistVideoArtifact(generatedDir, filename, buffer, { ...metadata, mediaType: "3d", mimeType });
  invalidateHistoryIndex();
  return { kind: "3d", mediaType: "3d", filename, url: `/generated/${encodeURIComponent(filename)}`, mimeType, bytes: buffer.length };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

async function fetchValidatedOutput(
  rawUrl: string,
  fetchImpl: typeof fetch,
  assertTarget: AssertPublicTarget,
  signal: AbortSignal,
): Promise<{ res: Response; finalUrl: string }> {
  let currentUrl = await validateOutputUrl(rawUrl, assertTarget);
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const res = await fetchImpl(currentUrl, { signal, redirect: "manual" });
    if (!REDIRECT_STATUSES.has(res.status)) return { res, finalUrl: currentUrl };
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new MediaJobError("MEDIA_DOWNLOAD_FAILED", "Output download exceeded redirect limit", { status: 502, category: "upstream" });
    }
    const location = res.headers.get("location")?.trim();
    if (!location) {
      throw new MediaJobError("MEDIA_DOWNLOAD_FAILED", "Output download redirect missing Location header", { status: 502, category: "upstream" });
    }
    let nextUrl: string;
    try {
      nextUrl = new URL(location, currentUrl).toString();
    } catch {
      throw new McpAdapterError("OUTPUT_URL_INVALID", "MCP output redirect Location is malformed", { category: "invalid-request", status: 400 });
    }
    currentUrl = await validateOutputUrl(nextUrl, assertTarget);
  }
  throw new MediaJobError("MEDIA_DOWNLOAD_FAILED", "Output download exceeded redirect limit", { status: 502, category: "upstream" });
}

async function persistActionUrls(
  deps: MediaActionDeps, prepared: PreparedMediaAction, urls: readonly string[], metadata: Record<string, unknown>, signal: AbortSignal,
): Promise<SavedActionOutput[]> {
  const assertTarget = deps.assertTarget ?? assertPublicHttps;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const limit = deps.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const kind = prepared.outputKind === "none" ? "image" : prepared.outputKind;
  const outputs: SavedActionOutput[] = [];
  for (const rawUrl of urls) {
    const { res, finalUrl } = await fetchValidatedOutput(rawUrl, fetchImpl, assertTarget, signal);
    if (!res.ok) throw new MediaJobError("MEDIA_DOWNLOAD_FAILED", `Output download failed with HTTP ${res.status}`, { status: 502, category: "upstream" });
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) throw new MediaJobError("MEDIA_DOWNLOAD_FAILED", "Provider output is empty", { status: 502, category: "upstream" });
    if (buffer.length > limit) throw new MediaJobError("MEDIA_OUTPUT_TOO_LARGE", "Provider output exceeds download limit", { status: 502, category: "upstream" });
    if (kind === "3d") {
      outputs.push(await save3dOutput(deps.generatedDir, buffer, metadata));
      continue;
    }
    const candidates = [baseMime(res.headers.get("content-type")), mimeFromName(finalUrl), sniffMime(buffer), guessOutputMime(finalUrl, kind)];
    const mimeType = candidates.find((m) => m && extFromMime(m)) ?? guessOutputMime(finalUrl, kind);
    outputs.push(await saveOutput(deps as unknown as MediaRunnerDeps, kind, { buffer, mimeType }, metadata) as SavedActionOutput);
  }
  return outputs;
}

async function executeActionTool(
  deps: MediaActionDeps, prepared: PreparedMediaAction, plan: ToolCallPlan, requestId: string, signal: AbortSignal,
): Promise<{ outputUrls: string[]; providerJobId?: string; extra: Record<string, unknown> }> {
  const { spec } = prepared;
  if (spec.id === "runway.edit-video-preview") {
    publish(requestId, "submitted", { requestId, jobKind: "media", action: spec.id, adapter: spec.adapter });
    const preview = await executeEditVideoPreview(prepared.manager as never, runwayAdapter, plan, { signal, attempts: 2 });
    return {
      outputUrls: [preview.keyframeUrl],
      extra: {
        keyframeUrl: preview.keyframeUrl,
        ...(preview.keyframeTimestampSeconds !== undefined ? { keyframeTimestampSeconds: preview.keyframeTimestampSeconds } : {}),
        ...(preview.nextArguments ? { nextArguments: preview.nextArguments } : {}),
      },
    };
  }
  const raw = await prepared.manager.callTool(spec.provider, plan.toolName, plan.args, { signal });
  const providerJobId = (spec.provider === "runway" ? runwayAdapter.parseTaskId(raw) : higgsfieldAdapter.parseTaskId(raw)) ?? undefined;
  if (!providerJobId) throw new McpAdapterError("TASK_ID_MISSING", `${spec.provider} MCP did not return a task id`, { category: "upstream", status: 502 });
  publish(requestId, "submitted", { requestId, jobKind: "media", action: spec.id, adapter: spec.adapter, providerJobId });
  const terminal = await pollActionTask(deps, prepared, providerJobId, signal, requestId);
  if (terminal.status === "failed") throw mediaJobErrorFromProvider(normalizeMcpMediaError(new Error(terminal.detail ?? "Action task failed"), errorPrefixFor(spec.provider)));
  if (terminal.status === "canceled") throw new MediaJobError("MEDIA_UPSTREAM_CANCELED", "The provider canceled the action", { status: 502, category: "upstream" });
  return { outputUrls: terminal.outputUrls, providerJobId, extra: {} };
}

async function runAsyncAction(
  deps: MediaActionDeps, prepared: PreparedMediaAction,
  opts: { requestId: string; sessionId: string | null; clientNodeId: string | null }, controller: AbortController,
): Promise<void> {
  const { spec } = prepared;
  const startedAt = Date.now(), assertTarget = deps.assertTarget ?? assertPublicHttps;
  const actx: MediaAdapterContext = { apiKey: "", fetch: deps.fetch ?? globalThis.fetch, signal: controller.signal, mcpConnectionManager: prepared.manager };
  let finish: { status?: string; httpStatus?: number; errorCode?: string; canceled?: boolean; meta?: Record<string, unknown> } = {};
  try {
    setJobPhase(opts.requestId, "streaming");
    const plan = spec.provider === "runway" ? await buildRunwayPlan(prepared, actx, assertTarget) : await buildHiggsfieldPlan(prepared, actx, assertTarget);
    const { outputUrls, providerJobId, extra } = await executeActionTool(deps, prepared, plan, opts.requestId, controller.signal);
    if (outputUrls.length === 0) throw new MediaJobError("MEDIA_NO_OUTPUT", "Action finished without an output URL", { status: 502, category: "upstream" });
    setJobPhase(opts.requestId, "decoding");
    const elapsed = +((Date.now() - startedAt) / 1000).toFixed(1);
    const meta: Record<string, unknown> = {
      kind: prepared.outputKind, mediaType: prepared.outputKind, generator: "media", provider: `media:${spec.adapter}`,
      adapter: spec.adapter, action: spec.id, toolName: spec.toolName, route: "mcp", requestId: opts.requestId,
      sessionId: opts.sessionId, clientNodeId: opts.clientNodeId, createdAt: Date.now(), elapsed, ...(providerJobId ? { providerJobId } : {}), ...extra,
    };
    const outputs = await persistActionUrls(deps, prepared, outputUrls, meta, controller.signal);
    const first = outputs[0]!;
    finish = { status: "completed", meta: { filename: first.filename, adapter: spec.adapter, action: spec.id } };
    publishJobEvent(opts.requestId, "done", { requestId: opts.requestId, jobKind: "media", action: spec.id, adapter: spec.adapter, outputs, filename: first.filename, url: first.url, mediaType: first.mediaType, elapsed, ...extra });
    logEvent("media-action", "saved", { requestId: opts.requestId, action: spec.id, adapter: spec.adapter, outputs: outputs.length, elapsed });
  } catch (error) {
    if (controller.signal.aborted || isJobCanceled(opts.requestId)) { finish = { canceled: true, httpStatus: 499, errorCode: "GENERATION_CANCELED" }; return; }
    const err = error instanceof MediaJobError ? error : mediaJobErrorFromProvider(normalizeMcpMediaError(error, errorPrefixFor(spec.provider)));
    finish = { status: "error", httpStatus: err.status, errorCode: err.code, meta: { category: err.category, retryable: err.retryable, adapter: spec.adapter, action: spec.id } };
    publishJobEvent(opts.requestId, "error", { requestId: opts.requestId, jobKind: "media", action: spec.id, adapter: spec.adapter, code: err.code, error: err.message, status: err.status, category: err.category, retryable: err.retryable });
    logEvent("media-action", "failed", { requestId: opts.requestId, action: spec.id, code: err.code, category: err.category });
  } finally { finishJob(opts.requestId, finish); }
}

export function launchMediaAction(
  deps: MediaActionDeps, prepared: PreparedMediaAction, opts: { requestId: string; sessionId?: string | null; clientNodeId?: string | null },
): { requestId: string; done: Promise<void> } {
  const { spec, params, outputKind } = prepared;
  const kind = outputKind === "none" ? "image" : outputKind;
  const sessionId = opts.sessionId ?? null, clientNodeId = opts.clientNodeId ?? null;
  const started = startJob({
    requestId: opts.requestId, kind, prompt: optStr(params, "prompt") ?? optStr(params, "storyPrompt") ?? spec.label,
    meta: { adapter: spec.provider + "-mcp", action: spec.id, kind, sessionId, clientNodeId },
  });
  if (started && isStartJobFailure(started)) {
    throw new MediaJobError(started.code, started.code === "TOO_MANY_JOBS" ? "Too many concurrent generation jobs" : "Request ID already in use", {
      status: started.code === "TOO_MANY_JOBS" ? 429 : 409, category: started.code === "TOO_MANY_JOBS" ? "rate-limit" : "invalid-request", retryable: started.code === "TOO_MANY_JOBS",
    });
  }
  const controller = new AbortController();
  registerJobAbortController(opts.requestId, controller);
  return { requestId: opts.requestId, done: runAsyncAction(deps, prepared, { requestId: opts.requestId, sessionId, clientNodeId }, controller) };
}
