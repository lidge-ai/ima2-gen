import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMediaMcpServer } from "../bin/lib/mcpServer.js";
import { parseModelSpec } from "../bin/lib/media/providerCmd.js";
import { buildMediaToolDescriptors } from "../lib/providers/media/toolSchema.js";

const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 } as const;
const root = await mkdtemp(join(tmpdir(), "ima2-cli-meta-agg-"));
test.after(() => rm(root, RM_OPTS));

type CallLog = { method: string; url: string; body: string };

function sendJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

async function runCli(base: string, subcmd: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", "bin/ima2.ts", "media", ...subcmd, "--server", base], {
    env: {
      PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? tmpdir(), NO_COLOR: "1",
      HOME: root, USERPROFILE: root, IMA2_CONFIG_DIR: root, IMA2_GENERATED_DIR: root,
      IMA2_ADVERTISE_FILE: join(root, "absent"),
    },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 15_000);
  const [code] = await once(child, "close");
  clearTimeout(timer);
  return { code, stdout, stderr };
}

function handlePolicyAndCatalog(method: string, url: string, raw: string, res: ServerResponse): boolean {
  if (url === "/api/media/routing-policy" && method === "GET") {
    sendJson(res, { policy: "direct-first", source: "default", choices: ["direct-first", "cheapest", "subscription-first"] });
    return true;
  }
  if (url === "/api/media/routing-policy" && method === "PUT") {
    const body = JSON.parse(raw) as { policy: string };
    sendJson(res, { ok: true, policy: body.policy, source: "config" });
    return true;
  }
  if (url.startsWith("/api/media/catalog") && method === "GET") {
    const parsed = new URL(url, "http://127.0.0.1");
    const policy = parsed.searchParams.get("policy") ?? "direct-first";
    sendJson(res, {
      routingPolicy: policy,
      adapters: [],
      models: [{
        id: "openai/gpt-image-2", kind: parsed.searchParams.get("kind") ?? "image", vendor: "openai", tasks: ["text-to-image"],
        routes: [{ adapter: "my-proxy", route: "aggregator", hasKey: true, pricing: [{ usd: 0.015, unit: "image" }] }],
      }],
    });
    return true;
  }
  if (url === "/api/media/estimate" && method === "POST") {
    const body = JSON.parse(raw) as { model: string; policy?: string };
    sendJson(res, { model: body.model, adapter: "my-proxy", route: "aggregator", hasKey: true, usd: 0.015, prices: [], note: body.policy ?? "default" });
    return true;
  }
  if (url === "/api/media" && method === "POST") {
    const body = JSON.parse(raw) as { requestId: string; model: string; policy?: string };
    sendJson(res, { requestId: body.requestId, model: body.model, adapter: "my-proxy", policy: body.policy }, 202);
    return true;
  }
  return false;
}

function handleProvidersAndMcp(method: string, url: string, raw: string, res: ServerResponse): boolean {
  if (url === "/api/media/providers" && method === "GET") {
    sendJson(res, {
      presets: [{ id: "openrouter", label: "OpenRouter", wire: "openai-chat-image", route: "aggregator", baseUrl: "https://openrouter.ai/api/v1" }],
      providers: [{ id: "my-proxy", label: "My Proxy", wire: "openai-images", route: "aggregator", baseUrl: "https://proxy.example/v1", maskedKey: "sk-...1234", apiKey: "sk-live-secret-99999999", models: [{ id: "openai/gpt-image-2" }] }],
    });
    return true;
  }
  if (url === "/api/media/providers" && method === "POST") {
    const body = JSON.parse(raw) as { id: string; apiKey?: string };
    if (body.id === "echo-secret") {
      sendJson(res, { ok: false, code: "PROVIDER_BAD", error: `rejected ${body.apiKey ?? ""}` }, 400);
      return true;
    }
    sendJson(res, { ok: true, provider: body }, 201);
    return true;
  }
  if (url === "/api/media/providers/my-proxy/test" && method === "POST") {
    sendJson(res, { ok: true, status: 200, latencyMs: 28, models: ["gpt-image-2", "flux-schnell"] });
    return true;
  }
  if (url === "/api/media/providers/my-proxy" && method === "DELETE") {
    sendJson(res, { ok: true, removed: "my-proxy" });
    return true;
  }
  if (url === "/api/mcp/custom-providers" && method === "POST") {
    sendJson(res, { ok: true, provider: JSON.parse(raw) }, 201);
    return true;
  }
  if (url === "/api/mcp/custom-providers/my-mcp" && method === "DELETE") {
    sendJson(res, { ok: true, removed: "my-mcp" });
    return true;
  }
  if (url === "/api/mcp/providers/my-mcp/status" && method === "GET") {
    sendJson(res, { ok: true, status: { provider: "my-mcp", state: "connected" } });
    return true;
  }
  if (url === "/api/mcp/providers/my-mcp/connect" && method === "POST") {
    sendJson(res, { ok: true, status: { provider: "my-mcp", state: "connected" } });
    return true;
  }
  return false;
}

async function withServer(fn: (base: string, calls: CallLog[]) => Promise<void>) {
  const calls: CallLog[] = [];
  const server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const url = req.url ?? "", method = req.method ?? "GET";
    calls.push({ method, url, body: raw });
    if (url === "/api/health") { sendJson(res, { ok: true, version: "test" }); return; }
    if (url === "/api/media/tools") { sendJson(res, { version: 1, tools: buildMediaToolDescriptors([]) }); return; }
    if (url.startsWith("/api/media/jobs/")) { sendJson(res, { code: "MEDIA_JOB_UNKNOWN", error: "missing", status: 404 }, 404); return; }
    if (url.startsWith("/api/history")) { sendJson(res, { items: [] }); return; }
    if (handlePolicyAndCatalog(method, url, raw, res)) return;
    if (handleProvidersAndMcp(method, url, raw, res)) return;
    sendJson(res, { code: "NOT_FOUND", error: `${method} ${url}` }, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  try {
    await fn(`http://127.0.0.1:${addr.port}`, calls);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("parseModelSpec parses canonical, upstream, kind, price, and colon-tagged upstream IDs", () => {
  assert.deepEqual(parseModelSpec("openai/gpt-image-2=gpt-image-2:image:0.015"), {
    id: "openai/gpt-image-2", upstreamId: "gpt-image-2", kind: "image", priceUsd: 0.015,
  });
  assert.deepEqual(parseModelSpec("custom/flux=flux-schnell:image:0.003"), {
    id: "custom/flux", upstreamId: "flux-schnell", kind: "image", priceUsd: 0.003,
  });
  assert.deepEqual(parseModelSpec("custom/vid:video:0.05"), {
    id: "custom/vid", upstreamId: "custom/vid", kind: "video", priceUsd: 0.05,
  });
  assert.deepEqual(parseModelSpec("custom/flux=flux:latest:image:0.003"), {
    id: "custom/flux", upstreamId: "flux:latest", kind: "image", priceUsd: 0.003,
  });
  assert.deepEqual(parseModelSpec("custom/bare"), {
    id: "custom/bare", upstreamId: "custom/bare", kind: "image",
  });
  assert.throws(() => parseModelSpec(""));
  assert.throws(() => parseModelSpec("=only-upstream"));
});

test("ima2 media policy get/set and --policy on models, estimate, and run", async () => {
  await withServer(async (base, calls) => {
    const got = await runCli(base, ["policy"]);
    assert.equal(got.code, 0, got.stderr);
    assert.match(got.stdout, /policy: direct-first \(source: default\)/);

    const setRes = await runCli(base, ["policy", "set", "cheapest", "--json"]);
    assert.equal(setRes.code, 0, setRes.stderr);
    assert.deepEqual(JSON.parse(setRes.stdout), { ok: true, policy: "cheapest", source: "config" });

    const badPolicy = await runCli(base, ["policy", "set", "fastest"]);
    assert.notEqual(badPolicy.code, 0);

    const modelsNoPolicy = await runCli(base, ["models", "--kind", "video"]);
    assert.equal(modelsNoPolicy.code, 0, modelsNoPolicy.stderr);
    assert.ok(calls.some((c) => c.url === "/api/media/catalog?kind=video"));

    const modelsWithPolicy = await runCli(base, ["models", "--kind", "image", "--policy", "cheapest"]);
    assert.equal(modelsWithPolicy.code, 0, modelsWithPolicy.stderr);
    assert.match(modelsWithPolicy.stdout, /routingPolicy: cheapest/);
    assert.ok(calls.some((c) => c.url === "/api/media/catalog?kind=image&policy=cheapest"));

    const est = await runCli(base, ["estimate", "--model", "openai/gpt-image-2", "--task", "text-to-image", "--policy", "subscription-first", "--json"]);
    assert.equal(est.code, 0, est.stderr);
    assert.equal(JSON.parse(calls.find((c) => c.url === "/api/media/estimate")!.body).policy, "subscription-first");

    const runRes = await runCli(base, ["run", "--model", "openai/gpt-image-2", "--task", "text-to-image", "--policy", "cheapest", "--no-wait", "--json"]);
    assert.equal(runRes.code, 0, runRes.stderr);
    assert.equal(JSON.parse(calls.find((c) => c.url === "/api/media")!.body).policy, "cheapest");
  });
});

test("ima2 media provider presets, list, add, test, remove, and secret scrubbing", async () => {
  await withServer(async (base, calls) => {
    const presets = await runCli(base, ["provider", "presets"]);
    assert.equal(presets.code, 0, presets.stderr);
    assert.match(presets.stdout, /openrouter\s+OpenRouter/);

    const listed = await runCli(base, ["provider", "list"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /my-proxy\s+My Proxy/);

    const added = await runCli(base, [
      "provider", "add", "my-proxy", "--preset", "openrouter", "--label", "My Proxy",
      "--base-url", "https://proxy.example/v1", "--wire", "openai-images", "--route", "aggregator",
      "--api-key", "$OPENROUTER_API_KEY", "--auth-header", "bearer", "--key-optional", "--allow-private-network",
      "--header", "X-Title=ima2", "--header", "HTTP-Referer=https://ima2.local",
      "--model", "openai/gpt-image-2=gpt-image-2:image:0.015",
      "--model", "custom/flux=flux-schnell:image:0.003", "--json",
    ]);
    assert.equal(added.code, 0, added.stderr);
    const posted = JSON.parse(calls.find((c) => c.method === "POST" && c.url === "/api/media/providers")!.body);
    assert.equal(posted.id, "my-proxy");
    assert.equal(posted.preset, "openrouter");
    assert.equal(posted.apiKey, "$OPENROUTER_API_KEY");
    assert.equal(posted.keyOptional, true);
    assert.equal(posted.allowPrivateNetwork, true);
    assert.deepEqual(posted.headers, { "X-Title": "ima2", "HTTP-Referer": "https://ima2.local" });
    assert.equal(posted.models.length, 2);
    assert.equal(posted.models[1].priceUsd, 0.003);

    const leaked = await runCli(base, ["provider", "add", "echo-secret", "--api-key", "sk-supersecretvalue123456", "--json"]);
    assert.notEqual(leaked.code, 0);
    assert.ok(!`${leaked.stdout}${leaked.stderr}`.includes("sk-supersecretvalue123456"));

    const tested = await runCli(base, ["provider", "test", "my-proxy"]);
    assert.equal(tested.code, 0, tested.stderr);
    assert.match(tested.stdout, /ok:yes status:200 latency:28ms models:2/);

    const noYes = await runCli(base, ["provider", "remove", "my-proxy"]);
    assert.notEqual(noYes.code, 0);
    assert.match(noYes.stderr, /MEDIA_CONFIRM_REQUIRED/);

    const removed = await runCli(base, ["provider", "remove", "my-proxy", "--yes", "--json"]);
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(JSON.parse(removed.stdout).removed, "my-proxy");

    const badYes = await runCli(base, ["provider", "list", "--yes"]);
    assert.notEqual(badYes.code, 0);
  });
});

test("ima2 media mcp add (http & stdio) and mcp remove with confirmation guard", async () => {
  await withServer(async (base, calls) => {
    const httpAdd = await runCli(base, [
      "mcp", "add", "my-mcp", "--transport", "http", "--label", "Custom HTTP MCP",
      "--endpoint", "https://mcp.example/v1", "--auth", "bearer", "--token", "$MCP_TOKEN",
      "--allow-private-network", "--image-tool", "gen_image", "--video-tool", "gen_video",
      "--audio-tool", "gen_audio", "--poll-tool", "get_task",
      "--job-id-field", "data.id", "--status-field", "data.status", "--output-field", "data.url",
      "--model", "custom/mcp-img=mcp-img:image:0.02", "--json",
    ]);
    assert.equal(httpAdd.code, 0, httpAdd.stderr);
    const httpBody = JSON.parse(calls.filter((c) => c.method === "POST" && c.url === "/api/mcp/custom-providers")[0]!.body);
    assert.equal(httpBody.transport, "http");
    assert.equal(httpBody.endpoint, "https://mcp.example/v1");
    assert.deepEqual(httpBody.tools, { image: "gen_image", video: "gen_video", audio: "gen_audio", poll: "get_task" });
    assert.deepEqual(httpBody.fields, { jobId: "data.id", status: "data.status", output: "data.url" });
    assert.equal(httpBody.models[0].id, "custom/mcp-img");

    const stdioAdd = await runCli(base, [
      "mcp", "add", "local-mcp", "--transport", "stdio", "--command", "npx",
      "--arg", "-y", "--arg", "@example/media-mcp", "--env", "API_KEY=demo", "--json",
    ]);
    assert.equal(stdioAdd.code, 0, stdioAdd.stderr);
    const stdioBody = JSON.parse(calls.filter((c) => c.method === "POST" && c.url === "/api/mcp/custom-providers")[1]!.body);
    assert.equal(stdioBody.command, "npx");
    assert.deepEqual(stdioBody.args, ["-y", "@example/media-mcp"]);
    assert.deepEqual(stdioBody.env, { API_KEY: "demo" });

    const denied = await runCli(base, ["mcp", "remove", "my-mcp"]);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /MEDIA_CONFIRM_REQUIRED/);

    const removed = await runCli(base, ["mcp", "remove", "my-mcp", "--yes", "--json"]);
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(JSON.parse(removed.stdout).removed, "my-mcp");
  });
});

test("MCP server dispatches media_providers, media_provider_test, policy overrides, and custom MCP providers", async () => {
  await withServer(async (base, calls) => {
    const server = createMediaMcpServer({ resolveBase: async () => base, version: "test", log: () => {} });
    const client = new Client({ name: "meta-agg-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 20);
      const probe = listed.tools.find((t) => t.name === "media_provider_test")!;
      assert.equal(probe.annotations?.readOnlyHint, true);
      assert.equal(probe.annotations?.openWorldHint, true);

      const providers = await client.callTool({ name: "media_providers", arguments: {} });
      assert.equal(providers.isError, undefined, JSON.stringify(providers));
      const pData = providers.structuredContent as Record<string, unknown>;
      assert.equal((pData.routingPolicy as Record<string, unknown>).policy, "direct-first");
      assert.ok(!JSON.stringify(providers).includes("sk-live-secret-99999999"));

      const tested = await client.callTool({ name: "media_provider_test", arguments: { id: "my-proxy" } });
      assert.equal(tested.isError, undefined, JSON.stringify(tested));
      assert.deepEqual((tested.structuredContent as Record<string, unknown>).models, ["gpt-image-2", "flux-schnell"]);

      const cat = await client.callTool({ name: "media_catalog", arguments: { policy: "cheapest" } });
      assert.equal(cat.isError, undefined, JSON.stringify(cat));
      assert.equal((cat.structuredContent as Record<string, unknown>).routingPolicy, "cheapest");
      assert.ok(calls.some((c) => c.url === "/api/media/catalog?policy=cheapest"));

      const est = await client.callTool({ name: "media_estimate", arguments: { model: "openai/gpt-image-2", task: "text-to-image", policy: "subscription-first" } });
      assert.equal(est.isError, undefined, JSON.stringify(est));
      assert.equal(JSON.parse(calls.find((c) => c.url === "/api/media/estimate")!.body).policy, "subscription-first");

      const sub = await client.callTool({ name: "media_submit", arguments: { model: "openai/gpt-image-2", task: "text-to-image", requestId: "meta-1", policy: "cheapest", wait: false } });
      assert.equal(sub.isError, undefined, JSON.stringify(sub));
      assert.equal(JSON.parse(calls.find((c) => c.url === "/api/media")!.body).policy, "cheapest");

      const customMcp = await client.callTool({ name: "media_mcp_status", arguments: { provider: "my-mcp" } });
      assert.equal(customMcp.isError, undefined, JSON.stringify(customMcp));
      const customConn = await client.callTool({ name: "media_mcp_connect", arguments: { provider: "my-mcp" } });
      assert.equal(customConn.isError, undefined, JSON.stringify(customConn));
    } finally {
      await client.close();
      await server.close();
    }
  });
});
