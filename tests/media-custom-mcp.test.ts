import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import {
  listProviders,
  resolveProviderDescriptor,
  resolveProviderEndpoint,
  type CustomMcpProviderConfig,
} from "../lib/mcp/providerRegistry.ts";
import { McpConnectionManager } from "../lib/mcp/connectionManager.ts";
import { createCustomMcpMediaAdapter } from "../lib/providers/media/mcp/custom.ts";
import { MediaKeySnapshot } from "../lib/providers/media/credentials.ts";
import { parseMediaJobBody, validateAgainstSpec } from "../lib/providers/media/validate.ts";
import { registerMcpConnectionRoutes } from "../routes/mcpConnections.ts";
import type { DnsLookupFn } from "../lib/providers/media/custom/ssrf.ts";

const publicDns: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

const allowPublicHttps = async (url: URL) => {
  if (url.protocol !== "https:") throw new Error(`MCP_DOWNLOAD_INSECURE:${url.protocol}`);
  if (url.hostname === "127.0.0.1" || url.hostname === "169.254.169.254") {
    throw new Error(`MCP_DOWNLOAD_PRIVATE_IP:${url.hostname}`);
  }
};

const STDIO_CUSTOM: CustomMcpProviderConfig = {
  id: "local-gen-mcp",
  label: "Local Gen MCP",
  transport: "stdio",
  command: "node",
  args: ["server.js"],
  env: { API_SECRET: "$LOCAL_MCP_SECRET" },
  tools: {
    generateImage: "create_image",
    poll: "check_job",
    jobIdField: "job.id",
    statusField: "job.state",
    outputField: "job.assets.0.url",
    statusValues: { queued: ["waiting"], running: ["working"], succeeded: ["finished"] },
    argMapping: { model: "model_name", prompt: "text", jobId: "job_id" },
  },
  models: [{ id: "local/flux-mcp", upstreamId: "flux-mcp-v1", kind: "image", tasks: ["text-to-image"] }],
};

const HTTP_BEARER_CUSTOM: CustomMcpProviderConfig = {
  id: "remote-bearer-mcp",
  label: "Remote Bearer MCP",
  transport: "http",
  endpoint: "https://mcp.example.com/mcp",
  authMode: "bearer",
  bearerToken: "$REMOTE_MCP_TOKEN",
  tools: {
    generateImage: "quick_image",
    outputField: "result.url",
  },
  models: [{ id: "acme/quick-img", kind: "image", tasks: ["text-to-image"] }],
};

test("providerRegistry keeps compiled allowlist strict while supporting explicit custom providers", () => {
  assert.throws(() => resolveProviderEndpoint("evil-provider", ["evil-provider"]), /MCP_PROVIDER_UNKNOWN:evil-provider/);
  assert.deepEqual(listProviders(["runway", "higgsfield"]).map((p) => p.id), ["runway", "higgsfield"]);

  const withCustom = listProviders(["runway", "higgsfield"], [STDIO_CUSTOM, HTTP_BEARER_CUSTOM]);
  assert.deepEqual(withCustom.map((p) => p.id), ["runway", "higgsfield", "local-gen-mcp", "remote-bearer-mcp"]);

  const stdioDesc = resolveProviderDescriptor("local-gen-mcp", [], [STDIO_CUSTOM]);
  assert.equal(stdioDesc.transport, "stdio");
  assert.equal(stdioDesc.custom, true);

  const bearerDesc = resolveProviderDescriptor("remote-bearer-mcp", [], [HTTP_BEARER_CUSTOM]);
  assert.equal(bearerDesc.transport, "http");
  assert.equal(bearerDesc.authMode, "bearer");
});

test("B7 McpConnectionManager: non-OAuth disconnect skips tombstoning, restore skips non-OAuth, shutdown closes stdio", async (t) => {
  const tokenDir = await mkdtemp(join(tmpdir(), "ima2-custom-mcp-mgr-"));
  t.after(() => rm(tokenDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  let customList: CustomMcpProviderConfig[] = [STDIO_CUSTOM, HTTP_BEARER_CUSTOM];
  const closedIds: string[] = [];
  const connectedIds: string[] = [];

  const manager = new McpConnectionManager({
    enabledProviders: ["runway"],
    tokenDir,
    getOrigin: () => "http://localhost:4545",
    getCustomProviders: () => customList,
    dnsLookup: publicDns,
    customTransportFactory: (cfg) => {
      connectedIds.push(cfg.id);
      return {
        async close() {
          closedIds.push(cfg.id);
        },
      } as never;
    },
    clientFactory: () => ({
      async connect() {},
      async listTools() { return { tools: [{ name: "create_image" }] }; },
      async callTool() { return { structuredContent: { result: { url: "https://cdn.example.com/ok.png" } } }; },
    }) as never,
  });

  // B7: restoreStoredConnections skips non-OAuth custom providers (stdio + bearer).
  await manager.restoreStoredConnections();
  assert.deepEqual(connectedIds, []);

  // Connect stdio + bearer custom providers directly without OAuth.
  const s1 = await manager.connect("local-gen-mcp");
  assert.equal(s1.state, "connected");
  const s2 = await manager.connect("remote-bearer-mcp");
  assert.equal(s2.state, "connected");

  // B7: disconnect on non-OAuth provider skips tombstoneTokenRecord (no token files created!).
  const d2 = await manager.disconnect("remote-bearer-mcp");
  assert.equal(d2.state, "disconnected");
  assert.equal((await readdir(tokenDir)).length, 0, "no OAuth tombstone file should be written for bearer provider");
  assert.ok(closedIds.includes("remote-bearer-mcp"));

  // B7: even if custom provider is removed from config before shutdown, shutdown() still closes its active stdio session!
  customList = [];
  await manager.shutdown();
  assert.ok(closedIds.includes("local-gen-mcp"), "shutdown must close active stdio child transport");
});

test("createCustomMcpMediaAdapter handles async dot-path polling, sync direct output, SSRF validation, and credentials", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ima2-custom-mcp-adapter-"));
  const configFile = join(dir, "config.json");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  await writeFile(configFile, JSON.stringify({ mcp: { customProviders: [STDIO_CUSTOM, HTTP_BEARER_CUSTOM] } }));

  const calls: Array<{ provider: string; name: string; args: Record<string, unknown> }> = [];
  let pollStep = 0;
  const fakeManager = {
    status(provider: string) {
      return { provider, state: "connected" as const };
    },
    async callTool(provider: string, name: string, args: Record<string, unknown>) {
      calls.push({ provider, name, args });
      if (name === "create_image") return { structuredContent: { job: { id: "job-77" } } };
      if (name === "check_job") {
        pollStep += 1;
        if (pollStep === 1) return { structuredContent: { job: { state: "working" } } };
        return { structuredContent: { job: { state: "finished", assets: [{ url: "https://cdn.example.com/final.png" }] } } };
      }
      if (name === "quick_image") {
        return { structuredContent: { result: { url: "https://cdn.example.com/sync.png" } } };
      }
      return {};
    },
  };

  // Credentials snapshot loads custom MCP provider state from configFile!
  const keys = await MediaKeySnapshot.load(configFile, {}, fakeManager);
  const asyncAdapter = createCustomMcpMediaAdapter(STDIO_CUSTOM, { assertTarget: allowPublicHttps });
  const syncAdapter = createCustomMcpMediaAdapter(HTTP_BEARER_CUSTOM, { assertTarget: allowPublicHttps });
  assert.equal(keys.hasKey(asyncAdapter), true);
  assert.equal(keys.hasKey(syncAdapter), true);

  const unusedFetch = (async () => { throw new Error("unexpected fetch"); }) as typeof fetch;
  const ctx = { apiKey: "", fetch: unusedFetch, mcpConnectionManager: fakeManager };

  // Async submit + dot-path poll
  const job = await asyncAdapter.submit(ctx, { model: "local/flux-mcp", task: "text-to-image", prompt: "neon city", inputs: [] });
  assert.equal(job.providerJobId, "job-77");
  assert.deepEqual(calls[0]!.args, { model_name: "flux-mcp-v1", text: "neon city" });
  assert.equal((await asyncAdapter.poll(ctx, job)).status, "running");
  assert.deepEqual(calls[1]!.args, { job_id: "job-77" });
  const done = await asyncAdapter.poll(ctx, job);
  assert.equal(done.status, "succeeded");
  if (done.status === "succeeded") {
    assert.equal(done.outputs[0]!.url, "https://cdn.example.com/final.png");
  }

  // Sync direct output return
  const syncJob = await syncAdapter.submit(ctx, { model: "acme/quick-img", task: "text-to-image", prompt: "cat", inputs: [] });
  const syncDone = await syncAdapter.poll(ctx, syncJob);
  assert.equal(syncDone.status, "succeeded");
  if (syncDone.status === "succeeded") {
    assert.equal(syncDone.outputs[0]!.url, "https://cdn.example.com/sync.png");
  }

  // SSRF-blocked output URL is rejected
  const evilManager = {
    status: (provider: string) => ({ provider, state: "connected" as const }),
    callTool: async () => ({ structuredContent: { result: { url: "https://169.254.169.254/latest/meta-data" } } }),
  };
  await assert.rejects(
    () => syncAdapter.submit({ apiKey: "", fetch: unusedFetch, mcpConnectionManager: evilManager }, {
      model: "acme/quick-img", task: "text-to-image", prompt: "ssrf", inputs: [],
    }),
    (err: unknown) => syncAdapter.normalizeError(err).code === "MCP_REMOTE_BEARER_MCP_OUTPUT_URL_BLOCKED",
  );
});

test("routes/mcpConnections: custom-providers CRUD masks secrets and disconnects cleanly on PUT/DELETE", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ima2-custom-mcp-routes-"));
  const configFile = join(dir, "config.json");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const disconnected: string[] = [];
  const fakeManager = {
    status: (id: string) => ({ provider: id, state: "disconnected" as const }),
    connect: async (id: string) => ({ provider: id, state: "connected" as const }),
    refresh: async (id: string) => ({ provider: id, state: "connected" as const }),
    disconnect: async (id: string) => { disconnected.push(id); return { provider: id, state: "disconnected" as const }; },
    listTools: async (id: string) => ({ provider: id, fetchedAt: new Date(0).toISOString(), tools: [], serverInfo: null }),
    connectionIdentity: () => null,
    attachSnapshotDiff: () => undefined,
    callTool: async () => ({}),
  };

  const app = express();
  app.use(express.json());
  registerMcpConnectionRoutes(app, {
    config: {
      mcp: { enabledProviders: ["runway", "higgsfield"], tokenDir: dir, snapshotDir: dir },
      storage: { configFile },
    },
    mcpConnectionManager: fakeManager,
  } as never, { dnsLookup: publicDns });

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const created = await fetch(`${base}/api/mcp/custom-providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...HTTP_BEARER_CUSTOM,
      bearerToken: "tok-literal-secret-998877",
    }),
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json() as { ok: boolean; provider: { bearerToken?: string } };
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.provider.bearerToken, "tok-****8877");
  assert.doesNotMatch(JSON.stringify(createdBody), /literal-secret/);

  // Builtin collision rejected
  const collide = await fetch(`${base}/api/mcp/custom-providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...HTTP_BEARER_CUSTOM, id: "runway" }),
  });
  assert.equal(collide.status, 409);

  // Appears in GET /api/mcp/providers
  const all = await (await fetch(`${base}/api/mcp/providers`)).json() as { providers: Array<{ id: string }> };
  assert.ok(all.providers.some((p) => p.id === "remote-bearer-mcp"));

  // PUT disconnects cleanly and preserves masked bearerToken if omitted
  const updated = await fetch(`${base}/api/mcp/custom-providers/remote-bearer-mcp`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...HTTP_BEARER_CUSTOM, bearerToken: undefined, label: "Updated MCP" }),
  });
  assert.equal(updated.status, 200);
  assert.ok(disconnected.includes("remote-bearer-mcp"));

  // DELETE removes and disconnects cleanly
  const del = await fetch(`${base}/api/mcp/custom-providers/remote-bearer-mcp`, { method: "DELETE" });
  assert.equal(del.status, 200);
  const afterList = await (await fetch(`${base}/api/mcp/custom-providers`)).json() as { providers: unknown[] };
  assert.equal(afterList.providers.length, 0);

  // Invalid bearerToken (non-string, oversized, CRLF/null) returns 400 INVALID_MCP_TOKEN
  for (const badToken of [12345, "a".repeat(4097), "tok\r\nX-Inject: 1", "tok\0bad"]) {
    const res = await fetch(`${base}/api/mcp/custom-providers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...HTTP_BEARER_CUSTOM, id: "bad-tok-mcp", bearerToken: badToken }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { error: { code: string } }).error.code, "INVALID_MCP_TOKEN");
  }

  // Defense-in-depth webAccess 403 on custom-providers & storage symmetry when configFile omitted
  const webApp = express();
  webApp.use(express.json());
  registerMcpConnectionRoutes(webApp, {
    config: { mcp: { enabledProviders: ["runway"], tokenDir: dir, snapshotDir: dir }, storage: { configFile } },
    webAccess: { spend: {} },
  } as never);
  const webServer = await new Promise<Server>((resolve) => {
    const s = webApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  const webBase = `http://127.0.0.1:${(webServer.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => webServer.close(() => resolve())));

  assert.equal((await fetch(`${webBase}/api/mcp/custom-providers`)).status, 403);
  assert.equal((await fetch(`${webBase}/api/mcp/custom-providers`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403);
  assert.equal((await fetch(`${webBase}/api/mcp/custom-providers/x`, { method: "DELETE" })).status, 403);

  const noStorageApp = express();
  noStorageApp.use(express.json());
  registerMcpConnectionRoutes(noStorageApp, {
    config: { mcp: { enabledProviders: ["runway"], tokenDir: dir, snapshotDir: dir } },
  } as never);
  const noStorageServer = await new Promise<Server>((resolve) => {
    const s = noStorageApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  const noStorageBase = `http://127.0.0.1:${(noStorageServer.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => noStorageServer.close(() => resolve())));
  assert.equal((await fetch(`${noStorageBase}/api/mcp/custom-providers`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(HTTP_BEARER_CUSTOM) })).status, 503);
});

test("custom MCP connect-time SSRF validation, 3xx redirect rejection, and synthesized ModelSpec params", async (t) => {
  const tokenDir = await mkdtemp(join(tmpdir(), "ima2-custom-mcp-ssrf-"));
  t.after(() => rm(tokenDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  // 1. Connect-time DNS rebinding / metadata SSRF rejection
  const rebindDns: DnsLookupFn = async (host) =>
    host === "rebind.example.com" ? [{ address: "169.254.169.254", family: 4 }] : [{ address: "93.184.216.34", family: 4 }];
  const rebindCfg: CustomMcpProviderConfig = { ...HTTP_BEARER_CUSTOM, id: "rebind-mcp", endpoint: "https://rebind.example.com/mcp" };
  const ssrfManager = new McpConnectionManager({
    enabledProviders: [], tokenDir, getOrigin: () => "http://localhost:4545",
    getCustomProviders: () => [rebindCfg], dnsLookup: rebindDns,
  });
  await assert.rejects(() => ssrfManager.connect("rebind-mcp"), /SSRF_METADATA_BLOCKED/);

  // 2. 3xx redirect from a custom HTTP MCP server is rejected without following
  let metadataHit = false;
  const redirServer = createServer((_req, res) => {
    res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
    res.end();
  });
  await new Promise<void>((resolve) => redirServer.listen(0, "127.0.0.1", () => resolve()));
  const redirPort = (redirServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>((resolve) => redirServer.close(() => resolve())));

  const redirCfg: CustomMcpProviderConfig = {
    ...HTTP_BEARER_CUSTOM, id: "redir-mcp", endpoint: `http://127.0.0.1:${redirPort}/mcp`, allowPrivateNetwork: true, authMode: "none",
  };
  const redirManager = new McpConnectionManager({
    enabledProviders: [], tokenDir, getOrigin: () => "http://localhost:4545",
    getCustomProviders: () => [redirCfg],
    fetch: async (url, init) => {
      if (String(url).includes("169.254.169.254")) metadataHit = true;
      return globalThis.fetch(url, init);
    },
  });
  const redirStatus = await redirManager.connect("redir-mcp");
  assert.equal(redirStatus.state, "error");
  assert.equal(metadataHit, false);

  // 3. buildModelSpecs populates params so validateAgainstSpec accepts negativePrompt, seed, and 1 reference-image
  const adapter = createCustomMcpMediaAdapter(STDIO_CUSTOM, { assertTarget: allowPublicHttps });
  const spec = adapter.listModels()[0]!;
  assert.equal(spec.params.negativePrompt, true);
  assert.equal(spec.params.seed, true);
  assert.equal(spec.params.maxReferenceImages, 1);
  assert.doesNotThrow(() => validateAgainstSpec(spec, parseMediaJobBody({
    model: spec.id, task: "text-to-image", prompt: "neon", negativePrompt: "blur", seed: 42,
    inputs: [{ role: "reference-image", url: "https://example.com/ref.png" }],
  })));
  assert.throws(() => validateAgainstSpec(spec, parseMediaJobBody({
    model: spec.id, task: "text-to-image", prompt: "neon",
    inputs: [
      { role: "reference-image", url: "https://example.com/1.png" },
      { role: "reference-image", url: "https://example.com/2.png" },
    ],
  })), /at most 1 reference images/);
});
