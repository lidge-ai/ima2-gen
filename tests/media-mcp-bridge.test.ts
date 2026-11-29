// Bridge tests for remote MCP media adapters (Runway & Higgsfield) integrated into
// the unified /api/media contract, credentials, catalog, estimate, runner, and routes.
// No test here reaches a real network: fake McpConnectionManager, fake fetch, and injected assertTarget.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { McpConnectionState } from "../lib/mcp/types.ts";
import type { MediaAdapterContext, MediaMcpConnectionManager } from "../lib/providers/media/contract.ts";

const configDir = await mkdtemp(join(tmpdir(), "ima2-mcp-bridge-config-"));
process.env.IMA2_CONFIG_DIR = configDir;

const { config } = await import("../config.ts");
const { default: sharp } = await import("sharp");
const { higgsfieldAdapter } = await import("../lib/mcp/adapters/higgsfield.ts");
const { clearModelsCatalogCache } = await import("../lib/mcp/modelsCatalog.ts");
const { BUILTIN_MEDIA_ADAPTERS } = await import("../lib/providers/media/adapters.ts");
const { buildMediaCatalog } = await import("../lib/providers/media/catalog.ts");
const { MediaKeySnapshot, mediaKeyVocabularies } = await import("../lib/providers/media/credentials.ts");
const { estimateMediaJob } = await import("../lib/providers/media/estimate.ts");
const { createRunwayMcpAdapter } = await import("../lib/providers/media/mcp/runway.ts");
const { createHiggsfieldMcpAdapter } = await import("../lib/providers/media/mcp/higgsfield.ts");
const { normalizeMcpMediaError, toMcpPollState, validateOutputUrl } = await import("../lib/providers/media/mcp/shared.ts");
const { parseHiggsfieldMediaRef } = await import("../lib/providers/media/mcp/uploads.ts");
const { extFromMime, mimeFromName, sniffMime } = await import("../lib/providers/media/mime.ts");
const { MediaRegistry, selectMediaRoute } = await import("../lib/providers/media/registry.ts");
const { loadVendorLogos } = await import("../lib/providers/media/vendorAssets.ts");
const { mediaRunnerDeps, registerMediaRoutes } = await import("../routes/media.ts");
const { registerMediaToolRoutes } = await import("../routes/mediaTools.ts");
const { fakeSpec, makeFakeAdapter } = await import("./_mediaFakeAdapter.ts");

test.after(async () => {
  await rm(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

type ToolCall = { provider: string; name: string; args: Record<string, unknown> };

function fakeMcpManager(options: {
  states?: Record<string, McpConnectionState>;
  handler?: (call: ToolCall) => Promise<Record<string, unknown>> | Record<string, unknown>;
} = {}) {
  const states: Record<string, McpConnectionState> = { runway: "disconnected", higgsfield: "disconnected", ...options.states };
  const calls: ToolCall[] = [];
  const manager: MediaMcpConnectionManager = {
    status(provider: string) {
      return { provider, state: states[provider] ?? "disconnected" };
    },
    async callTool(provider: string, name: string, args: Record<string, unknown>) {
      const entry = { provider, name, args };
      calls.push(entry);
      if (!options.handler) return {};
      return await options.handler(entry);
    },
  };
  return { manager, calls, states };
}

const allowPublicHttps = async (url: URL) => {
  if (url.protocol !== "https:") throw new Error(`MCP_DOWNLOAD_INSECURE:${url.protocol}`);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "169.254.169.254") {
    throw new Error(`MCP_DOWNLOAD_PRIVATE_IP:${url.hostname}`);
  }
};

const unusedFetch = (async () => { throw new Error("unexpected fetch"); }) as typeof fetch;

test("mediaKeyVocabularies excludes MCP adapters while keeping BYOK adapters", () => {
  const vocab = mediaKeyVocabularies(BUILTIN_MEDIA_ADAPTERS);
  assert.equal(vocab.has("runway-mcp"), false);
  assert.equal(vocab.has("higgsfield-mcp"), false);
  assert.equal(vocab.has("fal"), true);
});

test("disconnected MCP yields hasKey=false, validateKey=false, MEDIA_KEY_MISSING, and auth submit error", async () => {
  const runway = createRunwayMcpAdapter({ assertTarget: allowPublicHttps });
  const higgsfield = createHiggsfieldMcpAdapter({ assertTarget: allowPublicHttps });
  const { manager } = fakeMcpManager({ states: { runway: "disconnected", higgsfield: "auth_required" } });
  const keys = await MediaKeySnapshot.load("/nonexistent/config.json", {}, manager);
  assert.equal(keys.hasKey(runway), false);
  assert.equal(keys.hasKey(higgsfield), false);

  const registry = new MediaRegistry([runway, higgsfield]);
  const sel = selectMediaRoute(registry.getModel("runway/gen-4.5"), {
    modelId: "runway/gen-4.5", task: "text-to-video", hasKey: (a) => keys.hasKey(a),
  });
  assert.equal(sel.ok, false);
  if (!sel.ok) assert.equal(sel.code, "MEDIA_KEY_MISSING");

  const ctx: MediaAdapterContext = { apiKey: "", fetch: unusedFetch, mcpConnectionManager: manager };
  assert.equal((await runway.validateKey(ctx)).ok, false);
  assert.equal((await higgsfield.validateKey(ctx)).ok, false);

  await assert.rejects(
    () => runway.submit(ctx, { model: "runway/gen-4.5", task: "text-to-video", prompt: "waves", inputs: [] }),
    (err: unknown) => {
      const normalized = runway.normalizeError(err);
      assert.equal(normalized.category, "auth");
      assert.equal(normalized.code, "RUNWAY_MCP_NOT_CONNECTED");
      return true;
    },
  );
});

test("connected MCP yields hasKey=true, auto-selection without API key, account quote, and catalog metadata", async () => {
  const runway = createRunwayMcpAdapter({ assertTarget: allowPublicHttps });
  const higgsfield = createHiggsfieldMcpAdapter({ assertTarget: allowPublicHttps });
  const paidDirect = makeFakeAdapter({ id: "openai-paid", route: "direct", models: [fakeSpec("openai/gpt-image-2", { kind: "image", tasks: ["text-to-image"] })] });
  const { manager } = fakeMcpManager({ states: { runway: "connected", higgsfield: "disconnected" } });
  const keys = await MediaKeySnapshot.load("/nonexistent/config.json", {}, manager);
  assert.equal(keys.hasKey(runway), true);
  assert.equal(keys.hasKey(higgsfield), false);
  assert.equal(keys.hasKey(paidDirect), false);

  const registry = new MediaRegistry([paidDirect, runway, higgsfield]);
  const sel = selectMediaRoute(registry.getModel("openai/gpt-image-2"), {
    modelId: "openai/gpt-image-2", task: "text-to-image", hasKey: (a) => keys.hasKey(a),
  });
  assert.equal(sel.ok && sel.adapter.id, "runway-mcp");

  const logos = await loadVendorLogos(process.cwd());
  const catalog = buildMediaCatalog(registry, keys, undefined, logos);
  const runwayEntry = catalog.adapters.find((a) => a.id === "runway-mcp")!;
  const hfEntry = catalog.adapters.find((a) => a.id === "higgsfield-mcp")!;
  assert.equal(runwayEntry.mcpProvider, "runway");
  assert.equal(runwayEntry.mcpState, "connected");
  assert.equal(runwayEntry.mcpExecutable, true);
  assert.equal(runwayEntry.hasKey, true);
  assert.equal(runwayEntry.logo?.id, "runway");
  assert.equal(hfEntry.mcpProvider, "higgsfield");
  assert.equal(hfEntry.mcpState, "disconnected");
  assert.equal(hfEntry.hasKey, false);
  assert.equal(hfEntry.logo?.id, "higgsfield");

  const gptModel = catalog.models.find((m) => m.id === "openai/gpt-image-2")!;
  assert.equal(gptModel.defaultRoute, "runway-mcp");
  assert.equal(gptModel.routes.find((r) => r.adapter === "runway-mcp")?.mcpProvider, "runway");

  const est = estimateMediaJob(registry, keys, { model: "openai/gpt-image-2", task: "text-to-image", inputs: [] });
  assert.equal(est.route, "mcp");
  assert.equal(est.adapter, "runway-mcp");
  assert.equal(est.usd, null);
  assert.deepEqual(est.quote, { state: "account" });
  assert.equal(est.note, "Billed to your connected account credits");
});

test("runway-mcp uploads bytes, submits video, polls through completion, and discovers snapshot models", async () => {
  const snapshotDir = await mkdtemp(join(tmpdir(), "ima2-runway-snap-"));
  try {
    await writeFile(join(snapshotDir, "runway.json"), JSON.stringify({
      provenance: { provider: "runway", endpoint: "https://mcp.runwayml.com/mcp", fetchedAt: "2026-11-29T00:00:00Z" },
      tools: [{ name: "generate_video", inputSchema: { properties: { model: { enum: ["seedance-2", "gen-5-preview"] } } } }],
    }));
    const runway = createRunwayMcpAdapter({ assertTarget: allowPublicHttps, snapshotDir, packageRoot: snapshotDir });
    const putCalls: Array<{ url: string; method: string; contentType: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      putCalls.push({ url: String(input), method: init?.method ?? "GET", contentType: new Headers(init?.headers).get("content-type") });
      return new Response("", { status: 200, headers: { etag: '"etag-part-1"' } });
    }) as typeof fetch;

    let pollStep = 0;
    const { manager, calls } = fakeMcpManager({
      states: { runway: "connected" },
      handler: ({ name }) => {
        if (name === "init_upload") return { structuredContent: { uploadId: "11111111-1111-4111-8111-111111111111", uploadUrls: ["https://uploads.runwayml.com/part1?X-Amz-Signature=ok"] } };
        if (name === "complete_upload") return { structuredContent: { url: "https://cdn.runwayml.com/datasets/asset-1.png" } };
        if (name === "generate_video") return { structuredContent: { taskId: "22222222-2222-4222-8222-222222222222" } };
        if (name === "get_task") {
          pollStep += 1;
          if (pollStep === 1) return { content: [{ type: "text", text: "Task RUNNING" }] };
          return { structuredContent: { url: "https://cdn.runwayml.com/outputs/video-1.mp4" }, content: [{ type: "text", text: "Task SUCCEEDED" }] };
        }
        throw new Error(`unexpected tool ${name}`);
      },
    });
    const ctx: MediaAdapterContext = { apiKey: "", fetch: fetchImpl, mcpConnectionManager: manager };
    assert.deepEqual(await runway.validateKey(ctx), { ok: true });

    const uploaded = await runway.uploadInput!(ctx, { role: "first-frame", bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "image/png" });
    assert.equal(uploaded.url, "https://cdn.runwayml.com/datasets/asset-1.png");
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0]!.method, "PUT");

    const ref = await runway.submit(ctx, {
      model: "bytedance/seedance-2", task: "image-to-video", prompt: "camera glides forward",
      durationSec: 5, resolution: "720p", aspectRatio: "16:9", audio: true,
      inputs: [{ role: "first-frame", url: uploaded.url, mimeType: "image/png" }],
    });
    assert.equal(ref.providerJobId, "22222222-2222-4222-8222-222222222222");
    const submitCall = calls.find((c) => c.name === "generate_video")!;
    assert.equal(submitCall.args.model, "seedance-2");
    assert.deepEqual(submitCall.args.startFrame, { url: uploaded.url });

    const running = await runway.poll(ctx, ref);
    assert.equal(running.status, "running");
    const done = await runway.poll(ctx, ref);
    assert.equal(done.status, "succeeded");
    if (done.status === "succeeded") {
      assert.deepEqual(done.outputs, [{ kind: "video", url: "https://cdn.runwayml.com/outputs/video-1.mp4", mimeType: "video/mp4" }]);
    }

    const discovered = await runway.discoverModels!(ctx);
    assert.ok(discovered.some((m) => m.id === "runway/gen-5-preview" && m.upstreamId === "gen-5-preview"));

    const discoveredRef = await runway.submit(ctx, {
      model: "runway/gen-5-preview", task: "text-to-video", prompt: "discovered runway model",
      aspectRatio: "16:9", inputs: [],
    });
    assert.equal(discoveredRef.providerJobId, "22222222-2222-4222-8222-222222222222");
    const discoveredCall = calls.filter((c) => c.name === "generate_video").at(-1)!;
    assert.equal(discoveredCall.args.model, "gen-5-preview");
  } finally {
    clearModelsCatalogCache();
    await rm(snapshotDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("higgsfield-mcp uploads bytes, imports https URLs, submits with use_unlim, polls sync=false, and discovers live models", async () => {
  clearModelsCatalogCache();
  const hf = createHiggsfieldMcpAdapter({ assertTarget: allowPublicHttps });
  const putUrls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    putUrls.push(String(input));
    return new Response("", { status: 200 });
  }) as typeof fetch;

  const { manager, calls } = fakeMcpManager({
    states: { higgsfield: "connected" },
    handler: ({ name, args }) => {
      if (name === "media_upload") return { structuredContent: { uploads: [{ upload_url: "https://storage.higgsfield.ai/put/1", media_id: "hf-up-1" }] } };
      if (name === "media_confirm") return { structuredContent: { results: [{ media_id: "hf-up-1" }] } };
      if (name === "media_import_url") return { structuredContent: { media_id: "hf-imp-2" } };
      if (name === "generate_video") return { structuredContent: { results: [{ id: "33333333-3333-4333-8333-333333333333" }] } };
      if (name === "job_status") return { structuredContent: { generation: { status: "completed", results: { rawUrl: "https://cdn.higgsfield.ai/out/clip.mp4" } } } };
      if (name === "models_explore") {
        if (args.type === "video") {
          return {
            structuredContent: {
              items: [{
                id: "cinematic_studio_4_0", name: "Cinema Studio 4.0", aspect_ratios: ["16:9", "9:16"],
                durations: [5, 10], medias: [{ roles: ["start_image", "image", "video"] }], parameters: [],
              }],
              has_more: false,
            },
          };
        }
        return { structuredContent: { items: [], has_more: false } };
      }
      throw new Error(`unexpected tool ${name}`);
    },
  });
  const ctx: MediaAdapterContext = { apiKey: "", fetch: fetchImpl, mcpConnectionManager: manager };

  const uploaded = await hf.uploadInput!(ctx, { role: "first-frame", bytes: new Uint8Array([9, 8, 7]), mimeType: "image/png" });
  assert.equal(uploaded.url, "higgsfield-media://hf-up-1");
  assert.deepEqual(putUrls, ["https://storage.higgsfield.ai/put/1"]);

  const ref = await hf.submit(ctx, {
    model: "higgsfield/cinematic-studio-3-0", task: "image-to-video", prompt: "neon rain",
    durationSec: 5, resolution: "720p", aspectRatio: "16:9", vendorOptions: { use_unlim: false },
    inputs: [
      { role: "first-frame", url: uploaded.url, mimeType: "image/png" },
      { role: "reference-image", url: "https://example.com/ref.png", mimeType: "image/png" },
    ],
  });
  assert.equal(ref.providerJobId, "33333333-3333-4333-8333-333333333333");
  const genCall = calls.find((c) => c.name === "generate_video")!;
  const params = genCall.args.params as Record<string, unknown>;
  assert.equal(params.model, "cinematic_studio_3_0");
  assert.equal(params.use_unlim, false);
  assert.deepEqual(params.medias, [
    { value: "hf-up-1", role: "start_image" },
    { value: "hf-imp-2", role: "image" },
  ]);

  const done = await hf.poll(ctx, ref);
  assert.equal(done.status, "succeeded");
  const pollCall = calls.find((c) => c.name === "job_status")!;
  assert.deepEqual(pollCall.args, { jobId: ref.providerJobId, sync: false });

  const discovered = await hf.discoverModels!(ctx);
  const discoveredSpec = discovered.find((m) => m.id === "higgsfield/cinematic-studio-4-0" && m.upstreamId === "cinematic_studio_4_0");
  assert.ok(discoveredSpec);
  assert.ok(discoveredSpec.tasks.includes("video-to-video"));
  assert.equal(discoveredSpec.params.maxReferenceVideos, 1);

  const discoveredRef = await hf.submit(ctx, {
    model: "higgsfield/cinematic-studio-4-0", task: "video-to-video", prompt: "discovered higgsfield model",
    durationSec: 5, aspectRatio: "16:9",
    inputs: [{ role: "reference-video", url: "higgsfield-media://hf-vid-9", mimeType: "video/mp4" }],
  });
  assert.equal(discoveredRef.providerJobId, "33333333-3333-4333-8333-333333333333");
  const discoveredGen = calls.filter((c) => c.name === "generate_video").at(-1)!;
  const discoveredParams = discoveredGen.args.params as Record<string, unknown>;
  assert.equal(discoveredParams.model, "cinematic_studio_4_0");
  assert.deepEqual(discoveredParams.medias, [{ value: "hf-vid-9", role: "video" }]);
  clearModelsCatalogCache();
});

test("SSRF guard rejects loopback and non-https output URLs on poll", async () => {
  const runway = createRunwayMcpAdapter({ assertTarget: allowPublicHttps });
  const hf = createHiggsfieldMcpAdapter({ assertTarget: allowPublicHttps });

  await assert.rejects(
    () => validateOutputUrl("http://127.0.0.1/secret.png", allowPublicHttps),
    (err: unknown) => normalizeMcpMediaError(err, "TEST_MCP").code === "TEST_MCP_OUTPUT_URL_INSECURE",
  );

  // Non-https URLs are filtered by both Runway's and Higgsfield's parsers so poll fails with *_NO_OUTPUT.
  const rwHttp = fakeMcpManager({
    states: { runway: "connected" },
    handler: () => ({ structuredContent: { url: "http://127.0.0.1/secret.png" }, content: [{ type: "text", text: "Task SUCCEEDED" }] }),
  });
  const rwHttpState = await runway.poll(
    { apiKey: "", fetch: unusedFetch, mcpConnectionManager: rwHttp.manager },
    { providerJobId: "t0", resume: { kind: "image" } },
  );
  assert.equal(rwHttpState.status, "failed");
  if (rwHttpState.status === "failed") {
    assert.equal(rwHttpState.error.code, "RUNWAY_MCP_NO_OUTPUT");
  }

  const hfHttp = fakeMcpManager({
    states: { higgsfield: "connected" },
    handler: () => ({ structuredContent: { generation: { status: "completed", results: { rawUrl: "http://127.0.0.1/secret.png" } } } }),
  });
  const hfHttpState = await hf.poll(
    { apiKey: "", fetch: unusedFetch, mcpConnectionManager: hfHttp.manager },
    { providerJobId: "t0h", resume: { kind: "image" } },
  );
  assert.equal(hfHttpState.status, "failed");
  if (hfHttpState.status === "failed") {
    assert.equal(hfHttpState.error.code, "HIGGSFIELD_MCP_NO_OUTPUT");
  }

  for (const url of ["https://127.0.0.1/secret.mp4", "https://169.254.169.254/latest/meta-data"]) {
    const rw = fakeMcpManager({
      states: { runway: "connected" },
      handler: () => ({ structuredContent: { url }, content: [{ type: "text", text: "Task SUCCEEDED" }] }),
    });
    await assert.rejects(
      () => runway.poll({ apiKey: "", fetch: unusedFetch, mcpConnectionManager: rw.manager }, { providerJobId: "t1", resume: { kind: "image" } }),
      (err: unknown) => runway.normalizeError(err).code === "RUNWAY_MCP_OUTPUT_URL_BLOCKED",
    );

    const hfm = fakeMcpManager({
      states: { higgsfield: "connected" },
      handler: () => ({ structuredContent: { generation: { status: "completed", results: { rawUrl: url } } } }),
    });
    await assert.rejects(
      () => hf.poll({ apiKey: "", fetch: unusedFetch, mcpConnectionManager: hfm.manager }, { providerJobId: "t2", resume: { kind: "video" } }),
      (err: unknown) => hf.normalizeError(err).code === "HIGGSFIELD_MCP_OUTPUT_URL_BLOCKED",
    );
  }
});

test("unknown vendorOptions and invalid use_unlim are rejected before any MCP tool call", async () => {
  const runway = createRunwayMcpAdapter({ assertTarget: allowPublicHttps });
  const hf = createHiggsfieldMcpAdapter({ assertTarget: allowPublicHttps });
  const { manager, calls } = fakeMcpManager({ states: { runway: "connected", higgsfield: "connected" } });
  const ctx: MediaAdapterContext = { apiKey: "", fetch: unusedFetch, mcpConnectionManager: manager };

  await assert.rejects(
    () => runway.submit(ctx, { model: "runway/gen-4.5", task: "text-to-video", prompt: "hi", inputs: [], vendorOptions: { bogus: 1 } }),
    (err: unknown) => runway.normalizeError(err).code === "RUNWAY_MCP_UNKNOWN_OPTION",
  );
  await assert.rejects(
    () => hf.submit(ctx, { model: "higgsfield/soul-2", task: "text-to-image", prompt: "hi", inputs: [], vendorOptions: { bogus: 1 } }),
    (err: unknown) => hf.normalizeError(err).code === "HIGGSFIELD_MCP_UNKNOWN_OPTION",
  );
  await assert.rejects(
    () => hf.submit(ctx, { model: "higgsfield/soul-2", task: "text-to-image", prompt: "hi", inputs: [], vendorOptions: { use_unlim: "yes" } }),
    (err: unknown) => hf.normalizeError(err).code === "HIGGSFIELD_MCP_INVALID_OPTION",
  );
  assert.equal(calls.length, 0);
});

test("webAccess strips MCP routes and mcpConnectionManager from catalog, estimate, and submit", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-mcp-web-"));
  const configFile = join(root, "config.json");
  await writeFile(configFile, "{}");
  const runway = createRunwayMcpAdapter({ assertTarget: allowPublicHttps });
  const paid = makeFakeAdapter({ id: "paid", models: [fakeSpec("acme/clip-1")] });
  const registry = new MediaRegistry([paid, runway]);
  const { manager } = fakeMcpManager({ states: { runway: "connected" } });

  const webDeps = mediaRunnerDeps(
    { config, webAccess: { spend: {} }, mcpConnectionManager: manager } as never,
    { registry },
  );
  assert.equal(webDeps.mcpConnectionManager, undefined);
  assert.deepEqual(webDeps.registry.listAdapters().map((a) => a.id), ["paid"]);

  const ctx = {
    rootDir: root, packageVersion: "test", mcpConnectionManager: manager,
    webAccess: { spend: { admit: async () => { throw new Error("should not admit"); } } },
    config: { ...config, storage: { ...config.storage, configFile, configDir: root, generatedDir: join(root, "generated") }, log: { ...config.log, level: "silent" } },
  };
  const app = express();
  app.use(express.json());
  registerMediaToolRoutes(app, ctx as never, { deps: { registry, env: {}, thumbnails: false } });
  registerMediaRoutes(app, ctx as never, { registry, env: {}, thumbnails: false });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const catalog = await (await fetch(`${base}/api/media/catalog`)).json() as { adapters: Array<{ id: string }>; models: Array<{ id: string }> };
    assert.deepEqual(catalog.adapters.map((a) => a.id), ["paid"]);
    assert.equal(catalog.models.some((m) => m.id === "runway/gen-4.5"), false);

    const estRes = await fetch(`${base}/api/media/estimate`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "runway/gen-4.5", task: "text-to-video" }),
    });
    assert.equal(estRes.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("normalizeMcpMediaError maps every error category cleanly", () => {
  assert.equal(normalizeMcpMediaError(new Error("MCP_NOT_CONNECTED"), "TEST_MCP").category, "auth");
  assert.equal(normalizeMcpMediaError(new Error("429 rate limit exceeded"), "TEST_MCP").category, "rate-limit");
  assert.equal(normalizeMcpMediaError(new Error("Insufficient credits"), "TEST_MCP").category, "quota");
  assert.equal(normalizeMcpMediaError(new Error("nsfw blocked"), "TEST_MCP").category, "moderation");
  assert.equal(normalizeMcpMediaError(new Error("request timed out"), "TEST_MCP").category, "timeout");
  assert.equal(normalizeMcpMediaError({ status: 404, message: "missing" }, "TEST_MCP").category, "not-found");
  assert.equal(normalizeMcpMediaError(new Error("MCP_PARAMETER_INVALID:x:y"), "TEST_MCP").category, "invalid-request");
  assert.equal(normalizeMcpMediaError(new TypeError("fetch failed"), "TEST_MCP").category, "upstream");
  assert.equal(normalizeMcpMediaError(undefined, "TEST_MCP").category, "unknown");
});

test("mime helpers detect glTF binary (.glb) and audio URLs parse through poll state", async () => {
  assert.equal(mimeFromName("mesh.glb"), "model/gltf-binary");
  assert.equal(extFromMime("model/gltf-binary"), "glb");
  assert.equal(sniffMime(new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0])), "model/gltf-binary");

  const poll = higgsfieldAdapter.parsePoll({
    structuredContent: { generation: { status: "completed" } },
    content: [{ type: "text", text: "Audio ready: https://cdn.example.com/out/track.mp3" }],
  });
  assert.deepEqual(poll.outputUrls, ["https://cdn.example.com/out/track.mp3"]);
  const state = await toMcpPollState(poll, "audio", "HIGGSFIELD_MCP", allowPublicHttps);
  assert.equal(state.status, "succeeded");
  if (state.status === "succeeded") {
    assert.deepEqual(state.outputs, [{ kind: "audio", url: "https://cdn.example.com/out/track.mp3", mimeType: "audio/mpeg" }]);
  }
});

test("runway-mcp upscalers forward upscale_image options with CLI coercion and upscale_video", async () => {
  const runway = createRunwayMcpAdapter({ assertTarget: allowPublicHttps });
  const { manager, calls } = fakeMcpManager({
    states: { runway: "connected" },
    handler: () => ({ structuredContent: { taskId: "44444444-4444-4444-8444-444444444444" } }),
  });
  const ctx: MediaAdapterContext = { apiKey: "", fetch: unusedFetch, mcpConnectionManager: manager };

  await runway.submit(ctx, {
    model: "runway/upscale-image", task: "image-upscale",
    inputs: [{ role: "source-image", url: "https://cdn.runwayml.com/datasets/in.png", mimeType: "image/png" }],
    vendorOptions: { scaleFactor: "4", flavor: "sublime", sharpen: "25", smartGrain: "15", ultraDetail: "40" },
  });
  assert.equal(calls[0]!.name, "upscale_image");
  assert.deepEqual(calls[0]!.args.image, { url: "https://cdn.runwayml.com/datasets/in.png" });
  assert.equal(calls[0]!.args.scaleFactor, 4);
  assert.equal(calls[0]!.args.flavor, "sublime");
  assert.equal(calls[0]!.args.sharpen, 25);

  await runway.submit(ctx, {
    model: "runway/upscale-video", task: "video-upscale",
    inputs: [{ role: "source-video", url: "https://cdn.runwayml.com/datasets/in.mp4", mimeType: "video/mp4" }],
  });
  assert.equal(calls[1]!.name, "upscale_video");
  assert.deepEqual(calls[1]!.args.video, { url: "https://cdn.runwayml.com/datasets/in.mp4" });
});

test("higgsfield-mcp probes image dimensions, runs upscalers, native models, and rich options", async () => {
  const hf = createHiggsfieldMcpAdapter({ assertTarget: allowPublicHttps });
  const pngBytes = await sharp({ create: { width: 64, height: 32, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } }).png().toBuffer();
  const fetchImpl = (async () => new Response("", { status: 200 })) as typeof fetch;
  const { manager, calls } = fakeMcpManager({
    states: { higgsfield: "connected" },
    handler: ({ name }) => {
      if (name === "media_upload") return { structuredContent: { uploads: [{ upload_url: "https://storage.higgsfield.ai/put/1", media_id: "hf-dim-1" }] } };
      if (name === "media_confirm") return { structuredContent: { results: [{ media_id: "hf-dim-1" }] } };
      return { structuredContent: { results: [{ id: "55555555-5555-4555-8555-555555555555" }] } };
    },
  });
  const ctx: MediaAdapterContext = { apiKey: "", fetch: fetchImpl, mcpConnectionManager: manager };

  const uploaded = await hf.uploadInput!(ctx, { role: "source-image", bytes: new Uint8Array(pngBytes), mimeType: "image/png" });
  assert.equal(uploaded.url, "higgsfield-media://hf-dim-1?w=64&h=32");
  assert.deepEqual(parseHiggsfieldMediaRef(uploaded.url), { mediaId: "hf-dim-1", width: 64, height: 32 });

  await hf.submit(ctx, {
    model: "higgsfield/upscale-image", task: "image-upscale", resolution: "4k",
    inputs: [{ role: "source-image", url: uploaded.url, mimeType: "image/png" }],
  });
  const upImg = calls.find((c) => c.name === "upscale_image")!;
  assert.deepEqual(upImg.args.params, { provider: "bytedance", image_id: "hf-dim-1", width: 64, height: 32, resolution: "4k" });

  await hf.submit(ctx, {
    model: "higgsfield/upscale-video", task: "video-upscale", resolution: "2160p", aspectRatio: "16:9",
    inputs: [{ role: "source-video", url: "higgsfield-media://hf-vid-1?w=1280&h=720&d=5", mimeType: "video/mp4" }],
  });
  const upTopaz = calls.filter((c) => c.name === "upscale_video")[0]!;
  assert.deepEqual(upTopaz.args.params, { provider: "topaz", video_id: "hf-vid-1", aspect_ratio: "16:9", resolution: "2160p" });

  await hf.submit(ctx, {
    model: "higgsfield/upscale-video", task: "video-upscale", resolution: "4k",
    inputs: [{ role: "source-video", url: "higgsfield-media://hf-vid-1?w=1280&h=720&d=5", mimeType: "video/mp4" }],
    vendorOptions: { provider: "bytedance", fps: "60", preset: "aigc" },
  });
  const upBd = calls.filter((c) => c.name === "upscale_video")[1]!;
  assert.deepEqual(upBd.args.params, { provider: "bytedance", video_id: "hf-vid-1", width: 1280, height: 720, fps: 60, resolution: "4k", preset: "aigc" });

  await hf.submit(ctx, {
    model: "higgsfield/soul-cast", task: "text-to-image", prompt: "hero portrait", seed: 42,
    vendorOptions: { budget: "120", use_unlim: "false" }, inputs: [],
  });
  const castParams = calls.filter((c) => c.name === "generate_image").at(-1)!.args.params as Record<string, unknown>;
  assert.equal(castParams.model, "soul_cast");
  assert.equal(castParams.budget, 120);
  assert.equal(castParams.use_unlim, false);
  assert.equal(castParams.seed, 42);

  await hf.submit(ctx, {
    model: "higgsfield/preset", task: "image-to-video", prompt: "zoom",
    inputs: [{ role: "source-image", url: "higgsfield-media://hf-p-1", mimeType: "image/png" }],
    vendorOptions: { preset_id: "preset-abc" },
  });
  const presetParams = calls.filter((c) => c.name === "generate_video").at(-1)!.args.params as Record<string, unknown>;
  assert.equal(presetParams.model, "higgsfield_preset");
  assert.equal(presetParams.preset_id, "preset-abc");
  assert.deepEqual(presetParams.medias, [{ value: "hf-p-1", role: "image" }]);

  await hf.submit(ctx, {
    model: "higgsfield/cinematic-studio-video-v2", task: "text-to-video", prompt: "chase", audio: false,
    vendorOptions: { genre: "action", mode: "pro", speedramp: "slowmo", multi_shots: "true", multi_shot_mode: "auto", cfg_scale: "0.7" },
    inputs: [],
  });
  const v2Params = calls.filter((c) => c.name === "generate_video").at(-1)!.args.params as Record<string, unknown>;
  assert.equal(v2Params.sound, "off");
  assert.equal(v2Params.speedramp, "slowmo");
  assert.equal(v2Params.multi_shots, true);
  assert.equal(v2Params.cfg_scale, 0.7);
});
