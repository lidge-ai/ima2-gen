import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { McpConnectionState } from "../lib/mcp/types.ts";
import type { MediaMcpConnectionManager } from "../lib/providers/media/contract.ts";

const configDir = await mkdtemp(join(tmpdir(), "ima2-mcp-actions-cfg-"));
process.env.IMA2_CONFIG_DIR = configDir;

const { config } = await import("../config.ts");
const { closeDb } = await import("../lib/db.ts");
const { subscribe } = await import("../lib/eventBus.ts");
const { checkActionCallable } = await import("../lib/mcp/mediaWorkflowRouter.ts");
const { MEDIA_ACTION_SPECS } = await import("../lib/providers/media/mcp/actionSpecs.ts");
const { registerHistoryRoutes } = await import("../routes/history.ts");
const { registerMediaRoutes } = await import("../routes/media.ts");
const { registerMediaActionRoutes } = await import("../routes/mediaActions.ts");

test.after(async () => {
  closeDb();
  await rm(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

type ToolCall = { provider: string; name: string; args: Record<string, unknown> };

function fakeManager(options: {
  states?: Record<string, McpConnectionState>;
  drifted?: Record<string, string[]>;
  handler?: (call: ToolCall) => Promise<Record<string, unknown>> | Record<string, unknown>;
} = {}) {
  const states: Record<string, McpConnectionState> = { runway: "connected", higgsfield: "connected", ...options.states };
  const calls: ToolCall[] = [];
  const manager: MediaMcpConnectionManager = {
    status(provider: string) {
      const drifted = options.drifted?.[provider];
      return {
        provider,
        state: states[provider] ?? "disconnected",
        ...(drifted ? { snapshotDiff: { drifted, missing: [], added: [] } } : {}),
      };
    },
    async callTool(provider: string, name: string, args: Record<string, unknown>) {
      const entry = { provider, name, args };
      calls.push(entry);
      return options.handler ? await options.handler(entry) : {};
    },
  };
  return { manager, calls };
}

const allowPublicHttps = async (url: URL) => {
  if (url.protocol !== "https:") throw new Error(`MCP_DOWNLOAD_INSECURE:${url.protocol}`);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") throw new Error(`MCP_DOWNLOAD_PRIVATE_IP:${url.hostname}`);
};

function waitForJobEvent(requestId: string): Promise<{ event: string; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsub(); reject(new Error(`timeout waiting for ${requestId}`)); }, 5_000);
    const unsub = subscribe((ev) => {
      if (ev.jobId === requestId && (ev.event === "done" || ev.event === "error")) {
        clearTimeout(timer);
        unsub();
        resolve({ event: ev.event, data: ev.data });
      }
    });
  });
}

async function startTestApp(opts: {
  root: string;
  manager?: MediaMcpConnectionManager;
  webAccess?: boolean;
  fetchImpl?: typeof fetch;
  snapshotDir?: string;
}) {
  const generatedDir = join(opts.root, "generated");
  const configFile = join(opts.root, "config.json");
  await writeFile(configFile, "{}");
  const ctx = {
    rootDir: process.cwd(),
    packageVersion: "test",
    ...(opts.manager ? { mcpConnectionManager: opts.manager } : {}),
    ...(opts.webAccess ? { webAccess: { spend: { admit: async () => {} } } } : {}),
    config: {
      ...config,
      mcp: { ...config.mcp, snapshotDir: opts.snapshotDir ?? join(opts.root, "snapshots") },
      storage: { ...config.storage, configDir: opts.root, configFile, generatedDir, packageRoot: process.cwd() },
      log: { ...config.log, level: "silent" },
    },
  };
  const app = express();
  app.use(express.json());
  registerHistoryRoutes(app, ctx as never);
  registerMediaRoutes(app, ctx as never, { thumbnails: false });
  registerMediaActionRoutes(app, ctx as never, {
    assertTarget: allowPublicHttps,
    fetch: opts.fetchImpl ?? globalThis.fetch,
    sleep: async () => {},
    thumbnails: false,
  });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    generatedDir,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("checkActionCallable verifies bundled Runway/Higgsfield snapshots and detects drift", async () => {
  const emptyDir = await mkdtemp(join(tmpdir(), "ima2-snap-drift-"));
  try {
    for (const tool of ["generate_multishot_video", "edit_video", "upscale_image", "upscale_video"]) {
      assert.equal(checkActionCallable("runway", tool, emptyDir).callable, true, `runway:${tool}`);
    }
    for (const tool of [
      "motion_control", "reframe", "outpaint_image", "remove_background", "generate_3d",
      "animation_actions", "presets_show", "show_characters", "upscale_image", "upscale_video",
    ]) {
      assert.equal(checkActionCallable("higgsfield", tool, emptyDir).callable, true, `higgsfield:${tool}`);
    }
    assert.equal(checkActionCallable("higgsfield", "confirm_billing_purchase", emptyDir).callable, false);

    // Local snapshot with altered schema hash triggers drift lock.
    await writeFile(join(emptyDir, "runway.json"), JSON.stringify({
      provenance: { provider: "runway", endpoint: "https://mcp.runwayml.com/mcp", fetchedAt: "2026-11-29T00:00:00Z" },
      tools: [{ name: "edit_video", schemaHash: "drifted-hash", inputSchema: { type: "object" } }],
    }));
    const drifted = checkActionCallable("runway", "edit_video", emptyDir);
    assert.equal(drifted.callable, false);
    assert.match(drifted.reason ?? "", /drift/i);
  } finally {
    await rm(emptyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("GET /api/media/actions lists all 12 actions with frozen contract and honors webAccess & drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-act-list-"));
  try {
    const { manager } = fakeManager({
      states: { runway: "connected", higgsfield: "disconnected" },
      drifted: { runway: ["edit_video"] },
    });
    const srv = await startTestApp({ root, manager });
    try {
      const body = await (await fetch(`${srv.base}/api/media/actions`)).json() as { actions: Array<Record<string, unknown>> };
      assert.equal(body.actions.length, 12);
      assert.deepEqual(body.actions.map((a) => a.id), MEDIA_ACTION_SPECS.map((s) => s.id));
      const multishot = body.actions.find((a) => a.id === "runway.multishot")!;
      assert.equal(multishot.available, true);
      assert.equal(multishot.state, "connected");
      assert.equal(multishot.readOnly, false);
      assert.equal(multishot.billed, true);
      assert.equal(multishot.reason, undefined);

      const edit = body.actions.find((a) => a.id === "runway.edit-video")!;
      assert.equal(edit.available, false);
      assert.match(String(edit.reason), /drift/i);

      const presets = body.actions.find((a) => a.id === "higgsfield.presets")!;
      assert.equal(presets.available, false);
      assert.equal(presets.state, "disconnected");
      assert.equal(presets.readOnly, true);
      assert.equal(presets.billed, false);

      // Server-side ?provider= filter & validation
      const rwOnly = await (await fetch(`${srv.base}/api/media/actions?provider=runway`)).json() as { actions: Array<{ provider: string }> };
      assert.ok(rwOnly.actions.length > 0);
      assert.ok(rwOnly.actions.every((a) => a.provider === "runway"));
      assert.equal(rwOnly.actions.length, MEDIA_ACTION_SPECS.filter((s) => s.provider === "runway").length);

      const hfOnly = await (await fetch(`${srv.base}/api/media/actions?provider=higgsfield`)).json() as { actions: Array<{ provider: string }> };
      assert.ok(hfOnly.actions.length > 0);
      assert.ok(hfOnly.actions.every((a) => a.provider === "higgsfield"));
      assert.equal(hfOnly.actions.length, MEDIA_ACTION_SPECS.filter((s) => s.provider === "higgsfield").length);

      const badProvider = await fetch(`${srv.base}/api/media/actions?provider=bogus`);
      assert.equal(badProvider.status, 400);
      assert.deepEqual(await badProvider.json(), {
        ok: false,
        code: "MEDIA_ACTION_INVALID_PARAMS",
        error: "provider must be runway or higgsfield",
      });
    } finally {
      await srv.close();
    }

    const webSrv = await startTestApp({ root, manager, webAccess: true });
    try {
      const list = await (await fetch(`${webSrv.base}/api/media/actions`)).json() as { actions: unknown[] };
      assert.deepEqual(list, { actions: [] });

      const denied = await fetch(`${webSrv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "higgsfield.presets" }),
      });
      assert.equal(denied.status, 403);
      const err = await denied.json() as { ok: boolean; code: string };
      assert.equal(err.ok, false);
      assert.equal(err.code, "MEDIA_ACTION_WEB_ACCESS_DENIED");
    } finally {
      await webSrv.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("POST /api/media/actions executes sync readOnly actions and blocks character training", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-act-sync-"));
  try {
    const { manager, calls } = fakeManager({
      handler: ({ name }) => {
        if (name === "animation_actions") return { structuredContent: { items: [{ id: "walk-1", name: "Walk" }] } };
        if (name === "presets_show") return { structuredContent: { presets: [{ id: "p-1", name: "Zoom" }] } };
        if (name === "show_characters") return { structuredContent: { characters: [{ soul_id: "s-1", status: "ready" }] } };
        throw new Error(`unexpected ${name}`);
      },
    });
    const srv = await startTestApp({ root, manager });
    try {
      const anim = await (await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "higgsfield.animation-actions", params: { query: "walk", limit: 5 } }),
      })).json() as { ok: boolean; sync: boolean; action: string; adapter: string; data: unknown };
      assert.deepEqual(anim, {
        ok: true, sync: true, action: "higgsfield.animation-actions", adapter: "higgsfield-mcp",
        data: { items: [{ id: "walk-1", name: "Walk" }] },
      });

      const presets = await (await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "higgsfield.presets" }),
      })).json() as { ok: boolean; sync: boolean; data: unknown };
      assert.equal(presets.ok, true);
      assert.equal(presets.sync, true);

      const chars = await (await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "higgsfield.characters", params: { status: "ready" } }),
      })).json() as { ok: boolean; sync: boolean; data: unknown };
      assert.equal(chars.ok, true);
      assert.equal(calls.at(-1)!.args.action, "list");

      const trainDenied = await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "higgsfield.characters", params: { action: "train", name: "me" } }),
      });
      assert.equal(trainDenied.status, 400);
    } finally {
      await srv.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("POST /api/media/actions runs Runway multishot, edit-video preview/submit/1-step and integrates with /api/media/jobs", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-act-rw-"));
  try {
    const generatedDir = join(root, "generated");
    await writeFile(join(root, "dummy"), "");
    await import("node:fs/promises").then((fs) => fs.mkdir(generatedDir, { recursive: true }));
    await writeFile(join(generatedDir, "seed.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    await writeFile(join(generatedDir, "clip.mp4"), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));

    const { manager, calls } = fakeManager({
      handler: ({ name, args }) => {
        if (name === "init_upload") return { structuredContent: { uploadId: "u-1", uploadUrls: ["https://uploads.runwayml.com/p1"] } };
        if (name === "complete_upload") return { structuredContent: { url: "https://cdn.runwayml.com/datasets/uploaded.mp4" } };
        if (name === "generate_multishot_video") return { structuredContent: { taskId: "ms-task-1" } };
        if (name === "edit_video") {
          if (!args.skipPreview && !args.keyframeImage) {
            return { structuredContent: { kind: "keyframe_preview", keyframeUrl: "https://cdn.runwayml.com/out/kf.png", keyframeTimestampSeconds: 1.5, nextArguments: { keyframeTimestampSeconds: 1.5 } } };
          }
          return { structuredContent: { taskId: "ed-task-1" } };
        }
        if (name === "get_task") return { structuredContent: { url: "https://cdn.runwayml.com/out/final.mp4" }, content: [{ type: "text", text: "Task SUCCEEDED" }] };
        throw new Error(`unexpected ${name}`);
      },
    });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") return new Response("", { status: 200, headers: { etag: '"etag-1"' } });
      const u = String(input);
      if (u.endsWith(".png")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), { status: 200, headers: { "content-type": "image/png" } });
      return new Response(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), { status: 200, headers: { "content-type": "video/mp4" } });
    }) as typeof fetch;

    const srv = await startTestApp({ root, manager, fetchImpl });
    try {
      // 1. Multishot with local generated filename
      const msEv = waitForJobEvent("req_ms_1");
      const msRes = await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_ms_1", action: "runway.multishot",
          inputs: [{ role: "first-frame", filename: "seed.png" }],
          params: { storyPrompt: "a cat explores Tokyo", duration: 10, resolution: "1080p" },
        }),
      });
      assert.equal(msRes.status, 202);
      assert.deepEqual(await msRes.json(), { ok: true, sync: false, requestId: "req_ms_1", action: "runway.multishot", adapter: "runway-mcp" });
      const msDone = await msEv;
      assert.equal(msDone.event, "done");
      assert.equal(msDone.data.mediaType, "video");

      const jobLookup = await (await fetch(`${srv.base}/api/media/jobs/req_ms_1`)).json() as { job: { requestId: string; status: string } };
      assert.equal(jobLookup.job.requestId, "req_ms_1");
      assert.equal(jobLookup.job.status, "completed");

      // 2. Edit-video preview (stage 1)
      const prevEv = waitForJobEvent("req_prev_1");
      const prevRes = await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_prev_1", action: "runway.edit-video-preview",
          inputs: [{ role: "source-video", filename: "clip.mp4" }],
          params: { prompt: "make the jacket red", keyframeTimestampSeconds: 1.5 },
        }),
      });
      assert.equal(prevRes.status, 202);
      const prevDone = await prevEv;
      assert.equal(prevDone.event, "done");
      assert.equal(prevDone.data.mediaType, "image");
      assert.equal(prevDone.data.keyframeUrl, "https://cdn.runwayml.com/out/kf.png");

      // 3. Edit-video submit (stage 2) & 1-step skipPreview
      const subEv = waitForJobEvent("req_sub_1");
      await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_sub_1", action: "runway.edit-video-submit",
          inputs: [{ role: "source-video", url: "https://cdn.runwayml.com/datasets/uploaded.mp4" }],
          params: { prompt: "make the jacket red", keyframeImageUrl: "https://cdn.runwayml.com/out/kf.png", keyframeTimestampSeconds: 1.5 },
        }),
      });
      assert.equal((await subEv).event, "done");

      const oneEv = waitForJobEvent("req_one_1");
      await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_one_1", action: "runway.edit-video",
          inputs: [{ role: "source-video", url: "https://cdn.runwayml.com/datasets/uploaded.mp4" }],
          params: { prompt: "snowy weather" },
        }),
      });
      assert.equal((await oneEv).event, "done");
      const oneStepCall = calls.filter((c) => c.name === "edit_video").at(-1)!;
      assert.equal(oneStepCall.args.skipPreview, true);
    } finally {
      await srv.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("POST /api/media/actions runs Higgsfield motion-control, reframe, outpaint, remove-bg, and generate-3d (.glb without sharp)", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-act-hf-"));
  try {
    const generatedDir = join(root, "generated");
    await import("node:fs/promises").then((fs) => fs.mkdir(generatedDir, { recursive: true }));
    await writeFile(join(generatedDir, "char.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    await writeFile(join(generatedDir, "drive.mp4"), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));

    let upSeq = 0;
    const jobKind = new Map<string, string>();
    const { manager, calls } = fakeManager({
      handler: ({ name, args }) => {
        if (name === "media_upload") {
          upSeq += 1;
          return { structuredContent: { uploads: [{ upload_url: `https://storage.higgsfield.ai/put/${upSeq}`, media_id: `hf-m-${upSeq}` }] } };
        }
        if (name === "media_confirm") return { structuredContent: { results: [{ media_id: `hf-m-${upSeq}` }] } };
        if (["motion_control", "reframe", "outpaint_image", "remove_background", "generate_3d"].includes(name)) {
          const id = `job-${name}`;
          jobKind.set(id, name);
          return { structuredContent: { results: [{ id }] } };
        }
        if (name === "job_status") {
          const kind = jobKind.get(String(args.jobId));
          const url = kind === "generate_3d"
            ? "https://cdn.higgsfield.ai/out/mesh.glb"
            : kind === "outpaint_image" || kind === "remove_background"
              ? "https://cdn.higgsfield.ai/out/img.png"
              : "https://cdn.higgsfield.ai/out/vid.mp4";
          return { structuredContent: { generation: { status: "completed", results: { rawUrl: url } } } };
        }
        throw new Error(`unexpected ${name}`);
      },
    });
    const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") return new Response("", { status: 200 });
      const u = String(input);
      if (u.endsWith(".glb")) return new Response(glbBytes, { status: 200, headers: { "content-type": "model/gltf-binary" } });
      if (u.endsWith(".png")) return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), { status: 200, headers: { "content-type": "image/png" } });
      return new Response(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), { status: 200, headers: { "content-type": "video/mp4" } });
    }) as typeof fetch;

    const srv = await startTestApp({ root, manager, fetchImpl });
    try {
      // Motion control
      const mcEv = waitForJobEvent("req_mc_1");
      assert.equal((await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_mc_1", action: "higgsfield.motion-control",
          inputs: [{ role: "source-image", filename: "char.png" }, { role: "source-video", filename: "drive.mp4" }],
          params: { resolution: "1080p", scene_control: "image" },
        }),
      })).status, 202);
      assert.equal((await mcEv).event, "done");
      const mcCall = calls.find((c) => c.name === "motion_control")!;
      assert.equal((mcCall.args.params as Record<string, unknown>).resolution, "1080p");

      // Reframe
      const rfEv = waitForJobEvent("req_rf_1");
      assert.equal((await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_rf_1", action: "higgsfield.reframe",
          inputs: [{ role: "source-video", filename: "drive.mp4" }],
          params: { aspect_ratio: "9:16" },
        }),
      })).status, 202);
      assert.equal((await rfEv).event, "done");

      // Outpaint
      const opEv = waitForJobEvent("req_op_1");
      assert.equal((await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_op_1", action: "higgsfield.outpaint-image",
          inputs: [{ role: "source-image", filename: "char.png" }],
          params: { aspect_ratio: "21:9" },
        }),
      })).status, 202);
      assert.equal((await opEv).event, "done");

      // Remove background
      const bgEv = waitForJobEvent("req_bg_1");
      assert.equal((await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_bg_1", action: "higgsfield.remove-background",
          inputs: [{ role: "source-image", filename: "char.png" }],
        }),
      })).status, 202);
      assert.equal((await bgEv).event, "done");
      assert.equal((calls.find((c) => c.name === "remove_background")!.args.params as Record<string, unknown>).media_type, "image");

      // Generate 3D (.glb saved cleanly with mediaType="3d", no sharp thumbnailer!)
      const g3dEv = waitForJobEvent("req_3d_1");
      assert.equal((await fetch(`${srv.base}/api/media/actions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_3d_1", action: "higgsfield.generate-3d",
          inputs: [{ role: "source-image", filename: "char.png" }],
          params: { model: "image_to_3d", enable_pbr: true, get_cost: true },
        }),
      })).status, 202);
      const g3dDone = await g3dEv;
      assert.equal(g3dDone.event, "done");
      assert.equal(g3dDone.data.mediaType, "3d");
      const glbFilename = String(g3dDone.data.filename);
      assert.ok(glbFilename.endsWith(".glb"), glbFilename);
      const savedGlb = await readFile(join(generatedDir, glbFilename));
      assert.deepEqual(new Uint8Array(savedGlb), glbBytes);
      const sidecar = JSON.parse(await readFile(join(generatedDir, `${glbFilename}.json`), "utf8")) as Record<string, unknown>;
      assert.equal(sidecar.mediaType, "3d");
      assert.equal(sidecar.mimeType, "model/gltf-binary");
      assert.equal(sidecar.provider, "media:higgsfield-mcp");
      assert.equal(sidecar.action, "higgsfield.generate-3d");
      assert.equal(sidecar.requestId, "req_3d_1");
      const g3dParams = calls.find((c) => c.name === "generate_3d")!.args.params as Record<string, unknown>;
      assert.equal("get_cost" in g3dParams, false);

      // Default gallery excludes .glb; requestId / includeAudio exposes it for media_result.
      const defaultGallery = await (await fetch(`${srv.base}/api/history`)).json() as { items: Array<{ filename: string; mediaType: string }> };
      assert.equal(defaultGallery.items.some((item) => item.filename === glbFilename), false);

      const byRequestId = await (await fetch(`${srv.base}/api/history?requestId=req_3d_1&includeAudio=true`)).json() as {
        items: Array<{ filename: string; mediaType: string; requestId: string; thumb: string | null }>;
      };
      assert.equal(byRequestId.items.length, 1);
      assert.equal(byRequestId.items[0]!.filename, glbFilename);
      assert.equal(byRequestId.items[0]!.mediaType, "3d");
      assert.equal(byRequestId.items[0]!.requestId, "req_3d_1");
      assert.equal(byRequestId.items[0]!.thumb, null);
    } finally {
      await srv.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("persistActionUrls validates every redirect hop and rejects SSRF redirects to private IPs", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-act-ssrf-"));
  try {
    const { manager } = fakeManager({
      handler: ({ name }) => {
        if (name === "generate_multishot_video") return { structuredContent: { taskId: "ssrf-task-1" } };
        if (name === "get_task") {
          return {
            structuredContent: { url: "https://cdn.runwayml.com/out/redirect.mp4" },
            content: [{ type: "text", text: "Task SUCCEEDED" }],
          };
        }
        throw new Error(`unexpected ${name}`);
      },
    });
    const seenRequests: Array<{ url: string; redirect?: RequestRedirect | undefined }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenRequests.push({ url, redirect: init?.redirect });
      if (url === "https://cdn.runwayml.com/out/redirect.mp4") {
        return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/internal-secret.mp4" } });
      }
      throw new Error(`should never follow private redirect to ${url}`);
    }) as typeof fetch;

    const srv = await startTestApp({ root, manager, fetchImpl });
    try {
      const ev = waitForJobEvent("req_ssrf_1");
      const res = await fetch(`${srv.base}/api/media/actions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_ssrf_1",
          action: "runway.multishot",
          params: { storyPrompt: "test redirect ssrf" },
        }),
      });
      assert.equal(res.status, 202);
      const terminal = await ev;
      assert.equal(terminal.event, "error");
      assert.equal(terminal.data.code, "RUNWAY_MCP_OUTPUT_URL_BLOCKED");
      assert.equal(seenRequests.length, 1);
      assert.equal(seenRequests[0]!.url, "https://cdn.runwayml.com/out/redirect.mp4");
      assert.equal(seenRequests[0]!.redirect, "manual");
      assert.equal(seenRequests.some((r) => r.url.includes("127.0.0.1")), false);
    } finally {
      await srv.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
