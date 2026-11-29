import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMediaMcpServer } from "../bin/lib/mcpServer.js";
import { mediaErrorHint, mcpErrorStructured, toMediaApiError } from "../bin/lib/mediaErrors.js";
import { parseScalar, typedPairs } from "../bin/lib/media/common.js";
import { buildMediaToolDescriptors } from "../lib/providers/media/toolSchema.js";
import { buildCatalog } from "../lib/contracts/catalog.js";
import { executionBindingFor } from "../lib/contracts/discovery.js";
import type { SnapshotSource } from "../lib/contracts/types.js";

const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 } as const;
const root = await mkdtemp(join(tmpdir(), "ima2-cli-mcp-actions-"));
test.after(() => rm(root, RM_OPTS));

function sendJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

async function runCli(base: string, subcmd: string[], stdin = "") {
  const child = spawn(process.execPath, ["--import", "tsx", "bin/ima2.ts", ...subcmd, "--server", base], {
    env: {
      PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? tmpdir(), NO_COLOR: "1",
      HOME: root, USERPROFILE: root, IMA2_CONFIG_DIR: root, IMA2_GENERATED_DIR: root,
      IMA2_ADVERTISE_FILE: join(root, "absent"),
    },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
  child.stdin.end(stdin);
  const timer = setTimeout(() => child.kill(), 15_000);
  const [code] = await once(child, "close");
  clearTimeout(timer);
  return { code, stdout, stderr };
}

type FixtureOpts = {
  connectStatus?: number;
  connectState?: string;
  refreshStatus?: number;
  refreshState?: string;
  pollToConnectedAfter?: number;
};

type FixtureCtx = { opts: FixtureOpts; streams: Set<ServerResponse>; statusPolls: number };

function handleMcpRoutes(ctx: FixtureCtx, method: string, url: string, res: ServerResponse): boolean {
  if (url === "/api/mcp/providers") {
    sendJson(res, {
      ok: true,
      providers: [
        { id: "runway", enabled: true, executable: true, status: { provider: "runway", state: "connected" } },
        { id: "higgsfield", enabled: true, executable: true, status: { provider: "higgsfield", state: "disconnected" } },
      ],
    });
    return true;
  }
  if (url === "/api/mcp/providers/runway/status") {
    ctx.statusPolls++;
    const connected = ctx.opts.pollToConnectedAfter !== undefined && ctx.statusPolls >= ctx.opts.pollToConnectedAfter;
    const state = connected ? "connected" : (ctx.opts.connectState ?? "auth_required");
    sendJson(res, { ok: state === "connected", status: { provider: "runway", state, ...(state === "auth_required" ? { authorizationUrl: "https://mcp.runwayml.com/auth" } : {}) } });
    return true;
  }
  if (url === "/api/mcp/providers/runway/connect") {
    const state = ctx.opts.connectState ?? "auth_required";
    const code = ctx.opts.connectStatus ?? (state === "connected" ? 200 : state === "auth_required" ? 202 : 503);
    sendJson(res, { ok: state === "connected", status: { provider: "runway", state, ...(state === "auth_required" ? { authorizationUrl: "https://mcp.runwayml.com/auth" } : {}), ...(state === "offline" ? { lastError: "upstream offline" } : {}) } }, code);
    return true;
  }
  if (url === "/api/mcp/providers/runway/refresh") {
    const state = ctx.opts.refreshState ?? "connected";
    const code = ctx.opts.refreshStatus ?? (state === "connected" ? 200 : 502);
    sendJson(res, { ok: state === "connected", status: { provider: "runway", state, ...(state === "error" ? { lastError: "refresh failed" } : {}) } }, code);
    return true;
  }
  if (url === "/api/mcp/providers/runway/connection" && method === "DELETE") {
    sendJson(res, { ok: true, status: { provider: "runway", state: "disconnected" }, note: "local tokens cleared" });
    return true;
  }
  if (url === "/api/mcp/providers/higgsfield/models") {
    sendJson(res, { ok: true, models: [{ id: "hf/model-1", kind: "video" }] });
    return true;
  }
  return false;
}

function handleActionRoutes(ctx: FixtureCtx, method: string, url: string, raw: string, res: ServerResponse): boolean {
  if (url.startsWith("/api/media/actions") && method === "GET") {
    const provider = new URL(url, "http://127.0.0.1").searchParams.get("provider");
    const all = [
      { id: "runway:generate_multishot_video", provider: "runway", adapter: "mcp-runway", toolName: "generate_multishot_video", label: "Multishot Video", description: "Multi-scene video", readOnly: false, billed: true, inputRoles: ["reference-image"], paramsSchema: {}, available: true, state: "connected" },
      { id: "higgsfield:presets_show", provider: "higgsfield", adapter: "mcp-higgsfield", toolName: "presets_show", label: "Presets", description: "List presets", readOnly: true, billed: false, inputRoles: [], paramsSchema: {}, available: true, state: "connected" },
    ];
    sendJson(res, { actions: provider ? all.filter((a) => a.provider === provider) : all });
    return true;
  }
  if (url === "/api/media/actions" && method === "POST") {
    const data = JSON.parse(raw) as { action: string; requestId?: string };
    if (data.action === "higgsfield:presets_show") {
      sendJson(res, { ok: true, sync: true, action: data.action, adapter: "mcp-higgsfield", data: { presets: ["cinematic"] } }, 200);
      return true;
    }
    const reqId = data.requestId ?? "act-auto";
    sendJson(res, { ok: true, sync: false, requestId: reqId, action: data.action, adapter: "mcp-runway" }, 202);
    queueMicrotask(() => {
      for (const stream of ctx.streams) {
        stream.write(`event: progress\ndata: ${JSON.stringify({ jobId: reqId, status: "running", progress: 0.5 })}\n\n`);
        const donePayload = data.action === "runway.edit-video-preview"
          ? {
            jobId: reqId, requestId: reqId, action: data.action, adapter: "runway-mcp",
            outputs: [{ filename: "preview-kf.png", url: "/generated/preview-kf.png", mediaType: "image", mimeType: "image/png" }],
            filename: "preview-kf.png", url: "/generated/preview-kf.png", mediaType: "image", elapsed: 1.2,
            keyframeUrl: "https://cdn.runwayml.com/out/kf.png",
            keyframeTimestampSeconds: 1.5,
            nextArguments: { keyframeTimestampSeconds: 1.5, keyframeImageUrl: "https://cdn.runwayml.com/out/kf.png" },
          }
          : {
            jobId: reqId, requestId: reqId, adapter: "mcp-runway",
            outputs: [{ filename: "action-out.mp4", url: "/generated/action-out.mp4", mediaType: "video", mimeType: "video/mp4" }],
            elapsed: 1.5,
          };
        stream.write(`event: done\ndata: ${JSON.stringify(donePayload)}\n\n`);
      }
    });
    return true;
  }
  return false;
}

function handleBaseRoutes(ctx: FixtureCtx, method: string, url: string, res: ServerResponse): boolean {
  if (url === "/api/health") { sendJson(res, { ok: true, version: "test" }); return true; }
  if (url === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(": connected\n\n");
    ctx.streams.add(res);
    res.on("close", () => ctx.streams.delete(res));
    return true;
  }
  if (url === "/api/media/tools") { sendJson(res, { version: 1, tools: buildMediaToolDescriptors([]) }); return true; }
  if (url === "/api/media/inputs") { sendJson(res, { ref: "asset://uploaded-1" }, 201); return true; }
  if (url === "/api/media/jobs/reused-id") { sendJson(res, { job: { requestId: "reused-id", status: "completed" } }); return true; }
  if (url.startsWith("/api/media/jobs/")) { sendJson(res, { code: "MEDIA_JOB_UNKNOWN", error: "missing" }, 404); return true; }
  if (url.startsWith("/api/history")) { sendJson(res, { items: [] }); return true; }
  if (url === "/generated/action-out.mp4") { res.writeHead(200, { "content-type": "video/mp4" }); res.end("video-bytes"); return true; }
  if (url === "/api/contracts/mcp.runway.generate_multishot_video") {
    sendJson(res, { ok: true, data: { tool: { id: "mcp.runway.generate_multishot_video", availability: { state: "callable" } } } });
    return true;
  }
  if (url === "/api/media/catalog" && method === "GET") {
    sendJson(res, {
      adapters: [],
      models: [{
        id: "openai/gpt-image-1.5", kind: "image", vendor: "openai", tasks: ["text-to-image"],
        routes: [
          { adapter: "openai-oauth", route: "session", hasKey: true, pricing: [] },
          { adapter: "xai-oauth", route: "session", hasKey: false, pricing: [] },
          { adapter: "mcp-runway", route: "mcp", hasKey: true, pricing: [] },
          { adapter: "mcp-higgsfield", route: "mcp", hasKey: false, pricing: [] },
        ],
      }],
    });
    return true;
  }
  return false;
}

async function withServer(
  opts: FixtureOpts,
  fn: (base: string, calls: Array<{ method: string; url: string; body: string }>) => Promise<void>,
) {
  const calls: Array<{ method: string; url: string; body: string }> = [];
  const ctx: FixtureCtx = { opts, streams: new Set<ServerResponse>(), statusPolls: 0 };
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const url = req.url ?? "", method = req.method ?? "GET";
    calls.push({ method, url, body: raw });
    if (handleBaseRoutes(ctx, method, url, res)) return;
    if (handleMcpRoutes(ctx, method, url, res)) return;
    if (handleActionRoutes(ctx, method, url, raw, res)) return;
    sendJson(res, { error: { code: "NOT_FOUND", message: `${method} ${url}` } }, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    await fn(`http://127.0.0.1:${addr.port}`, calls);
  } finally {
    for (const s of ctx.streams) s.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("parseScalar and typedPairs parse booleans, numbers, JSON objects/arrays, and strings safely", () => {
  assert.equal(parseScalar("true"), true);
  assert.equal(parseScalar("false"), false);
  assert.equal(parseScalar("42"), 42);
  assert.equal(parseScalar("-3.5"), -3.5);
  assert.equal(parseScalar("007"), "007");
  assert.equal(parseScalar("16:9"), "16:9");
  assert.deepEqual(parseScalar("[1,2]"), [1, 2]);
  assert.deepEqual(parseScalar('{"k":"v"}'), { k: "v" });
  assert.equal(parseScalar("[not valid json"), "[not valid json");
  assert.deepEqual(typedPairs(["flag=true", "steps=8", 'tags=["a","b"]', "ratio=16:9"]), {
    flag: true, steps: 8, tags: ["a", "b"], ratio: "16:9",
  });
});

test("mediaErrorHint guides MCP connect and OAuth logins without suggesting API keys", () => {
  assert.match(mediaErrorHint("RUNWAY_MCP_NOT_CONNECTED", "auth") ?? "", /ima2 media mcp connect runway/);
  assert.match(mediaErrorHint("HIGGSFIELD_MCP_AUTH", "auth") ?? "", /ima2 media mcp connect higgsfield/);
  assert.match(mediaErrorHint("MCP_NOT_CONNECTED", "auth", "connect runway first") ?? "", /ima2 media mcp connect runway/);
  assert.doesNotMatch(mediaErrorHint("RUNWAY_MCP_AUTH", "auth") ?? "", /media keys set/);

  assert.match(mediaErrorHint("MEDIA_SESSION_MISSING", "auth", "Sign in to ChatGPT subscription") ?? "", /ima2 login/);
  assert.match(mediaErrorHint("MEDIA_SESSION_MISSING", "auth", "Sign in to Grok subscription") ?? "", /ima2 grok login/);
  assert.match(mediaErrorHint("AUTH_CHATGPT_EXPIRED", "auth") ?? "", /ima2 login/);
  assert.match(mediaErrorHint("XAI_OAUTH_EXPIRED", "auth") ?? "", /ima2 grok login/);
  assert.doesNotMatch(mediaErrorHint("MEDIA_SESSION_MISSING", "auth") ?? "", /media keys set/);

  const structured = mcpErrorStructured(toMediaApiError({ body: { error: { code: "MCP_NOT_CONNECTED", message: "Provider is not connected" } }, status: 409 }));
  assert.equal(structured.code, "MCP_NOT_CONNECTED");
  assert.match(String(structured.hint), /ima2 media mcp connect/);
  assert.match(mediaErrorHint("MEDIA_KEY_MISSING", "auth") ?? "", /ima2 media keys set/);

  // Non-auth OAuth errors must never be hijacked by login hints.
  assert.match(mediaErrorHint("OPENAI_OAUTH_MODERATION", "moderation") ?? "", /safety filter/i);
  assert.doesNotMatch(mediaErrorHint("OPENAI_OAUTH_MODERATION", "moderation") ?? "", /ima2 login/);
  assert.match(mediaErrorHint("XAI_OAUTH_RATE_LIMITED", "rate-limit") ?? "", /Too many jobs/i);
  assert.doesNotMatch(mediaErrorHint("XAI_OAUTH_RATE_LIMITED", "rate-limit") ?? "", /ima2 grok login/);
  assert.match(mediaErrorHint("XAI_OAUTH_QUOTA", "quota") ?? "", /insufficient balance/i);
  assert.doesNotMatch(mediaErrorHint("XAI_OAUTH_QUOTA", "quota") ?? "", /ima2 grok login/);
  assert.equal(mediaErrorHint("OPENAI_OAUTH_INVALID_REQUEST", "invalid-request"), null);

  // MEDIA_KEY_MISSING routes MCP and OAuth session messages to the right connect/login commands.
  assert.match(mediaErrorHint("MEDIA_KEY_MISSING", "auth", "Connect Runway (MCP) to use runway-mcp") ?? "", /ima2 media mcp connect runway/);
  assert.match(mediaErrorHint("MEDIA_KEY_MISSING", "auth", "Connect Higgsfield (MCP) to use higgsfield-mcp") ?? "", /ima2 media mcp connect higgsfield/);
  assert.match(mediaErrorHint("MEDIA_KEY_MISSING", "auth", "Sign in to ChatGPT (GPT OAuth) to use openai-oauth") ?? "", /ima2 login/);
  assert.match(mediaErrorHint("MEDIA_KEY_MISSING", "auth", "Sign in to Grok (xAI OAuth) to use xai-oauth") ?? "", /ima2 grok login/);
  assert.doesNotMatch(mediaErrorHint("MEDIA_KEY_MISSING", "auth", "Connect Runway (MCP) to use runway-mcp") ?? "", /media keys set/);

  // Action discovery/availability errors point to media actions / mcp connect.
  assert.match(mediaErrorHint("MEDIA_ACTION_UNKNOWN", "not-found") ?? "", /ima2 media actions/);
  assert.match(mediaErrorHint("MEDIA_ACTION_UNAVAILABLE", "invalid-request") ?? "", /ima2 media actions/);
  assert.match(mediaErrorHint("MEDIA_ACTION_UNAVAILABLE", "invalid-request") ?? "", /ima2 media mcp connect/);
});

test("ima2 media models formats session and mcp routes distinctly", async () => {
  await withServer({}, async (base) => {
    const res = await runCli(base, ["media", "models"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /openai-oauth session key:signed-in subscription/);
    assert.match(res.stdout, /xai-oauth session key:signed-out subscription/);
    assert.match(res.stdout, /mcp-runway mcp key:connected account credits/);
    assert.match(res.stdout, /mcp-higgsfield mcp key:disconnected account credits/);
  });
});

test("ima2 media mcp covers status, connect/wait/timeout, refresh non-2xx, disconnect confirm, and models", async () => {
  await withServer({ connectState: "auth_required", pollToConnectedAfter: 2, refreshState: "error", refreshStatus: 502 }, async (base, calls) => {
    const list = await runCli(base, ["media", "mcp"]);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /runway\s+connected\s+yes\s+yes/);

    const conn = await runCli(base, ["media", "mcp", "connect", "runway", "--no-open", "--json"]);
    assert.equal(conn.code, 0, conn.stderr);
    assert.equal(JSON.parse(conn.stdout).status.authorizationUrl, "https://mcp.runwayml.com/auth");

    const waited = await runCli(base, ["media", "mcp", "connect", "runway", "--no-open", "--wait", "--timeout", "5", "--json"]);
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(JSON.parse(waited.stdout).status.state, "connected");

    const ref = await runCli(base, ["media", "mcp", "refresh", "runway", "--json"]);
    assert.equal(ref.code, 0, ref.stderr);
    assert.equal(JSON.parse(ref.stdout).status.state, "error");

    const denied = await runCli(base, ["media", "mcp", "disconnect", "runway"]);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /MEDIA_CONFIRM_REQUIRED/);

    const ok = await runCli(base, ["media", "mcp", "disconnect", "runway", "--yes", "--json"]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).status.state, "disconnected");

    const models = await runCli(base, ["media", "mcp", "models", "higgsfield", "--json"]);
    assert.equal(models.code, 0, models.stderr);
    assert.equal(JSON.parse(models.stdout).models[0].id, "hf/model-1");

    const badFlag = await runCli(base, ["media", "mcp", "status", "runway", "--wait"]);
    assert.notEqual(badFlag.code, 0);
    assert.ok(calls.some((c) => c.method === "DELETE" && c.url === "/api/mcp/providers/runway/connection"));
  });

  await withServer({ connectState: "offline", connectStatus: 503 }, async (base) => {
    const offline = await runCli(base, ["media", "mcp", "connect", "runway", "--no-open", "--json"]);
    assert.equal(offline.code, 0, offline.stderr);
    assert.equal(JSON.parse(offline.stdout).status.state, "offline");
  });

  await withServer({ connectState: "auth_required" }, async (base) => {
    const timed = await runCli(base, ["media", "mcp", "connect", "runway", "--no-open", "--wait", "--timeout", "0.2", "--json"]);
    assert.equal(timed.code, 0, timed.stderr);
    assert.equal(JSON.parse(timed.stdout).timedOut, true);
  });
});

test("ima2 media actions and action handle sync 200, async 202 with upload/params, --no-wait, and requestId guard", async () => {
  await withServer({}, async (base, calls) => {
    const listed = await runCli(base, ["media", "actions", "--provider", "higgsfield"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /higgsfield:presets_show\s+higgsfield\s+sync\s+yes/);

    const syncRes = await runCli(base, ["media", "action", "higgsfield:presets_show", "--json"]);
    assert.equal(syncRes.code, 0, syncRes.stderr);
    const syncBody = JSON.parse(syncRes.stdout);
    assert.equal(syncBody.sync, true);
    assert.deepEqual(syncBody.data, { presets: ["cinematic"] });

    const img = join(root, "ref.png");
    await writeFile(img, "png-bytes");
    const outDir = join(root, "act-out");
    const asyncRes = await runCli(base, [
      "media", "action", "runway:generate_multishot_video",
      "--input", `reference-image=${img}`,
      "--params-json", '{"seed":7,"mode":"base"}',
      "--param", "mode=cinematic",
      "--param", "audio=true",
      "--param", "shots=3",
      "--out", outDir,
      "--json",
    ]);
    assert.equal(asyncRes.code, 0, asyncRes.stderr);
    const asyncBody = JSON.parse(asyncRes.stdout);
    assert.deepEqual(asyncBody.paths, [join(outDir, "action-out.mp4")]);
    assert.equal(await readFile(join(outDir, "action-out.mp4"), "utf8"), "video-bytes");
    const postAction = calls.filter((c) => c.method === "POST" && c.url === "/api/media/actions").at(-1)!;
    const sent = JSON.parse(postAction.body);
    assert.deepEqual(sent.inputs, [{ role: "reference-image", ref: "asset://uploaded-1" }]);
    assert.deepEqual(sent.params, { seed: 7, mode: "cinematic", audio: true, shots: 3 });

    const noWait = await runCli(base, ["media", "action", "runway:generate_multishot_video", "--no-wait", "--json"]);
    assert.equal(noWait.code, 0, noWait.stderr);
    assert.equal(JSON.parse(noWait.stdout).sync, false);

    const reused = await runCli(base, ["media", "action", "runway:generate_multishot_video", "--request-id", "reused-id", "--json"]);
    assert.notEqual(reused.code, 0);
    assert.equal(JSON.parse(reused.stdout).code, "REQUEST_ID_IN_USE");
  });
});

test("discovery binds Runway/Higgsfield native actions to POST /api/media/actions while preserving existing bindings", async () => {
  const runway = JSON.parse(readFileSync("assets/mcp-snapshots/runway.sanitized.json", "utf8")) as SnapshotSource;
  const higgsfield = JSON.parse(readFileSync("assets/mcp-snapshots/higgsfield.sanitized.json", "utf8")) as SnapshotSource;
  const entries = buildCatalog({ snapshots: [runway, higgsfield] });

  assert.equal(executionBindingFor(entries.find((e) => e.id === "mcp.runway.generate_image")!)?.binding, "mcp-generate");
  assert.equal(executionBindingFor(entries.find((e) => e.id === "mcp.runway.upscale_video")!)?.binding, "mcp-media-action");
  assert.equal(executionBindingFor(entries.find((e) => e.id === "mcp.runway.whoami")!), null);

  for (const id of [
    "mcp.runway.generate_multishot_video",
    "mcp.higgsfield.motion_control",
    "mcp.higgsfield.reframe",
    "mcp.higgsfield.outpaint_image",
    "mcp.higgsfield.remove_background",
    "mcp.higgsfield.generate_3d",
    "mcp.higgsfield.animation_actions",
    "mcp.higgsfield.presets_show",
    "mcp.higgsfield.show_characters",
  ]) {
    const binding = executionBindingFor(entries.find((e) => e.id === id)!);
    assert.equal(binding?.binding, "media-actions", id);
    assert.equal(binding?.endpoint, "POST /api/media/actions", id);
  }

  await withServer({}, async (base, calls) => {
    const called = await runCli(base, ["tools", "call", "mcp.runway.generate_multishot_video", "--json", "--input", '{"action":"runway:generate_multishot_video"}']);
    assert.equal(called.code, 0, called.stderr);
    const payload = JSON.parse(called.stdout);
    assert.equal(payload.ok, true);
    assert.ok(calls.some((c) => c.method === "POST" && c.url === "/api/media/actions"));
  });
});

test("MCP server dispatches media_mcp_status, media_mcp_connect, media_actions, and media_action (sync & async)", async () => {
  await withServer({ connectState: "auth_required", refreshState: "error", refreshStatus: 502 }, async (base, calls) => {
    const server = createMediaMcpServer({ resolveBase: async () => base, version: "test", log: () => {} });
    const client = new Client({ name: "actions-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const toolsList = await client.listTools();
      assert.equal(toolsList.tools.length, 20);

      const allStatus = await client.callTool({ name: "media_mcp_status", arguments: {} });
      assert.equal(allStatus.isError, undefined, JSON.stringify(allStatus));
      assert.equal(((allStatus.structuredContent as Record<string, unknown>).providers as unknown[]).length, 2);

      const connectRes = await client.callTool({ name: "media_mcp_connect", arguments: { provider: "runway" } });
      assert.equal(connectRes.isError, undefined, JSON.stringify(connectRes));
      assert.equal((connectRes.structuredContent as Record<string, unknown>).authorizationUrl, "https://mcp.runwayml.com/auth");

      const refreshRes = await client.callTool({ name: "media_mcp_connect", arguments: { provider: "runway", action: "refresh" } });
      assert.equal(refreshRes.isError, undefined, JSON.stringify(refreshRes));
      assert.equal(((refreshRes.structuredContent as Record<string, unknown>).status as Record<string, unknown>).state, "error");

      const actionsRes = await client.callTool({ name: "media_actions", arguments: { provider: "runway" } });
      assert.equal(actionsRes.isError, undefined, JSON.stringify(actionsRes));
      assert.equal(((actionsRes.structuredContent as Record<string, unknown>).actions as Array<{ id: string }>)[0]?.id, "runway:generate_multishot_video");

      const syncAct = await client.callTool({ name: "media_action", arguments: { action: "higgsfield:presets_show", requestId: "mcp-sync-1", wait: true } });
      assert.equal(syncAct.isError, undefined, JSON.stringify(syncAct));
      assert.equal((syncAct.structuredContent as Record<string, unknown>).sync, true);
      assert.deepEqual((syncAct.structuredContent as Record<string, unknown>).data, { presets: ["cinematic"] });

      const localImg = join(root, "mcp-input.png");
      await writeFile(localImg, "png");
      const asyncAct = await client.callTool({
        name: "media_action",
        arguments: {
          action: "runway:generate_multishot_video",
          requestId: "mcp-async-1",
          inputs: [{ role: "reference-image", path: localImg }],
          params: { ratio: "16:9" },
          wait: true,
        },
      });
      assert.equal(asyncAct.isError, undefined, JSON.stringify(asyncAct));
      assert.ok(JSON.stringify(asyncAct.content).includes("resource_link"));
      assert.ok(calls.some((c) => c.method === "POST" && c.url === "/api/media/inputs"));

      const previewAct = await client.callTool({
        name: "media_action",
        arguments: {
          action: "runway.edit-video-preview",
          requestId: "mcp-preview-1",
          params: { prompt: "make the jacket red", keyframeTimestampSeconds: 1.5 },
          wait: true,
        },
      });
      assert.equal(previewAct.isError, undefined, JSON.stringify(previewAct));
      const previewOut = previewAct.structuredContent as Record<string, unknown>;
      assert.equal(previewOut.keyframeUrl, "https://cdn.runwayml.com/out/kf.png");
      assert.equal(previewOut.keyframeTimestampSeconds, 1.5);
      assert.deepEqual(previewOut.nextArguments, {
        keyframeTimestampSeconds: 1.5,
        keyframeImageUrl: "https://cdn.runwayml.com/out/kf.png",
      });

      const reused = await client.callTool({ name: "media_action", arguments: { action: "runway:generate_multishot_video", requestId: "reused-id" } });
      assert.equal(reused.isError, true);
      assert.equal((reused.structuredContent as Record<string, unknown>).code, "REQUEST_ID_IN_USE");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
