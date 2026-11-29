// Deterministic meta-aggregator routing policy tests ("direct-first" | "cheapest" | "subscription-first").
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedConfigDir = await mkdtemp(join(tmpdir(), "ima2-routing-policy-"));
process.env.IMA2_CONFIG_DIR = isolatedConfigDir;

const { config } = await import("../config.ts");
const {
  MEDIA_ROUTING_POLICIES,
  MediaRegistry,
  parseMediaRoutingPolicy,
  preferredCandidate,
  resolveRoutingPolicy,
  selectMediaRoute,
} = await import("../lib/providers/media/registry.ts");
const { buildMediaCatalog } = await import("../lib/providers/media/catalog.ts");
const { MediaKeySnapshot } = await import("../lib/providers/media/credentials.ts");
const { estimateMediaJob } = await import("../lib/providers/media/estimate.ts");
const { createWorkflowGateway } = await import("../lib/providers/media/workflowGateway.ts");
const { registerMediaRoutes } = await import("../routes/media.ts");
const { registerMediaToolRoutes } = await import("../routes/mediaTools.ts");
const { _resetForTest: resetBus } = await import("../lib/eventBus.ts");
const { _resetForTests: resetInflight } = await import("../lib/inflight.ts");
const { closeDb } = await import("../lib/db.ts");
const { fakeSpec, fakeTransport, makeFakeAdapter } = await import("./_mediaFakeAdapter.ts");

test.after(async () => {
  closeDb();
  await rm(isolatedConfigDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
test.afterEach(() => {
  resetBus();
  resetInflight();
});

const imgPrice = (usd: number) => [
  { unit: "image" as const, usd, source: "https://example.com/pricing", checkedAt: "2026-11-29" },
];
const secPrice = (usd: number) => [
  { unit: "second" as const, usd, source: "https://example.com/pricing", checkedAt: "2026-11-29" },
];

test("parseMediaRoutingPolicy and resolveRoutingPolicy honor env > config > default", () => {
  assert.deepEqual(MEDIA_ROUTING_POLICIES, ["direct-first", "cheapest", "subscription-first"]);
  assert.equal(parseMediaRoutingPolicy("direct-first"), "direct-first");
  assert.equal(parseMediaRoutingPolicy("cheapest"), "cheapest");
  assert.equal(parseMediaRoutingPolicy("subscription-first"), "subscription-first");
  assert.equal(parseMediaRoutingPolicy("  cheapest  "), "cheapest");
  assert.equal(parseMediaRoutingPolicy("fastest"), undefined);
  assert.equal(parseMediaRoutingPolicy(123), undefined);
  assert.equal(parseMediaRoutingPolicy(null), undefined);

  assert.deepEqual(resolveRoutingPolicy({}, {}), { policy: "direct-first", source: "default" });
  assert.deepEqual(resolveRoutingPolicy({ media: { routingPolicy: "cheapest" } }, {}), {
    policy: "cheapest",
    source: "config",
  });
  assert.deepEqual(
    resolveRoutingPolicy({ media: { routingPolicy: "cheapest" } }, { IMA2_MEDIA_ROUTING_POLICY: "subscription-first" }),
    { policy: "subscription-first", source: "env" },
  );
  assert.deepEqual(
    resolveRoutingPolicy({ media: { routingPolicy: "cheapest" } }, { IMA2_MEDIA_ROUTING_POLICY: "invalid" }),
    { policy: "cheapest", source: "config" },
  );
});

test("preferredCandidate & selectMediaRoute: cheapest lets replicate ($0.035) beat google-image ($0.134), tie-breaks direct", () => {
  const google = makeFakeAdapter({
    id: "google-image",
    route: "direct",
    models: [fakeSpec("google/nano-banana-pro", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.134) })],
  });
  const replicate = makeFakeAdapter({
    id: "replicate",
    route: "aggregator",
    models: [fakeSpec("google/nano-banana-pro", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.035) })],
  });
  const fal = makeFakeAdapter({
    id: "fal",
    route: "aggregator",
    models: [fakeSpec("google/nano-banana-pro", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.15) })],
  });
  const registry = new MediaRegistry([google, replicate, fal]);
  const model = registry.getModel("google/nano-banana-pro")!;
  const allKeyed = () => true;

  assert.equal(preferredCandidate(model.candidates, allKeyed)?.adapter.id, "google-image");
  assert.equal(preferredCandidate(model.candidates, allKeyed, "direct-first")?.adapter.id, "google-image");
  assert.equal(preferredCandidate(model.candidates, allKeyed, "cheapest")?.adapter.id, "replicate");

  const selCheapest = selectMediaRoute(model, {
    modelId: model.id,
    task: "text-to-image",
    hasKey: allKeyed,
    policy: "cheapest",
  });
  assert.equal(selCheapest.ok, true);
  if (selCheapest.ok) assert.equal(selCheapest.adapter.id, "replicate");

  // Explicit adapter still wins under "cheapest".
  const selExplicit = selectMediaRoute(model, {
    modelId: model.id,
    adapterId: "google-image",
    task: "text-to-image",
    hasKey: allKeyed,
    policy: "cheapest",
  });
  assert.equal(selExplicit.ok, true);
  if (selExplicit.ok) assert.equal(selExplicit.adapter.id, "google-image");

  // Equal finite price tie-breaks direct before non-direct.
  const aggTie = makeFakeAdapter({
    id: "agg-tie",
    route: "aggregator",
    models: [fakeSpec("acme/tie", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.05) })],
  });
  const directTie = makeFakeAdapter({
    id: "direct-tie",
    route: "direct",
    models: [fakeSpec("acme/tie", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.05) })],
  });
  const tieModel = new MediaRegistry([aggTie, directTie]).getModel("acme/tie")!;
  assert.equal(preferredCandidate(tieModel.candidates, allKeyed, "cheapest")?.adapter.id, "direct-tie");

  // Unpriced candidates still fall back to registry order under "cheapest".
  const unpricedA = makeFakeAdapter({
    id: "unpriced-a",
    route: "aggregator",
    models: [fakeSpec("acme/unpriced", { kind: "image", tasks: ["text-to-image"], pricing: [] })],
  });
  const unpricedB = makeFakeAdapter({
    id: "unpriced-b",
    route: "aggregator",
    models: [fakeSpec("acme/unpriced", { kind: "image", tasks: ["text-to-image"], pricing: [] })],
  });
  const unpricedModel = new MediaRegistry([unpricedA, unpricedB]).getModel("acme/unpriced")!;
  assert.equal(preferredCandidate(unpricedModel.candidates, allKeyed, "cheapest")?.adapter.id, "unpriced-a");
});

test("preferredCandidate & selectMediaRoute: subscription-first prefers session > mcp > cheapest paid", () => {
  const openaiOauth = makeFakeAdapter({
    id: "openai-oauth",
    route: "session",
    models: [fakeSpec("openai/gpt-image-2", { kind: "image", tasks: ["text-to-image"], pricing: [] })],
  });
  const openaiDirect = makeFakeAdapter({
    id: "openai",
    route: "direct",
    models: [fakeSpec("openai/gpt-image-2", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.04) })],
  });
  const atlascloud = makeFakeAdapter({
    id: "atlascloud",
    route: "aggregator",
    models: [fakeSpec("openai/gpt-image-2", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.004) })],
  });
  const imgModel = new MediaRegistry([atlascloud, openaiDirect, openaiOauth]).getModel("openai/gpt-image-2")!;

  assert.equal(preferredCandidate(imgModel.candidates, () => true, "subscription-first")?.adapter.id, "openai-oauth");
  assert.equal(preferredCandidate(imgModel.candidates, () => true, "cheapest")?.adapter.id, "atlascloud");
  assert.equal(preferredCandidate(imgModel.candidates, () => true, "direct-first")?.adapter.id, "openai");
  // When session is not signed in, subscription-first falls back to cheapest paid route.
  assert.equal(
    preferredCandidate(imgModel.candidates, (a) => a.id !== "openai-oauth", "subscription-first")?.adapter.id,
    "atlascloud",
  );

  // MCP beats paid aggregator when no session route exists.
  const runwayMcp = makeFakeAdapter({
    id: "runway-mcp",
    route: "mcp",
    models: [fakeSpec("runway/gen-4.5", { kind: "video", tasks: ["text-to-video"], pricing: [] })],
  });
  const falPaid = makeFakeAdapter({
    id: "fal",
    route: "aggregator",
    models: [fakeSpec("runway/gen-4.5", { kind: "video", tasks: ["text-to-video"], pricing: secPrice(0.1) })],
  });
  const vidModel = new MediaRegistry([falPaid, runwayMcp]).getModel("runway/gen-4.5")!;

  assert.equal(preferredCandidate(vidModel.candidates, () => true, "subscription-first")?.adapter.id, "runway-mcp");
  assert.equal(preferredCandidate(vidModel.candidates, () => true, "cheapest")?.adapter.id, "fal");
  assert.equal(
    preferredCandidate(vidModel.candidates, (a) => a.id !== "runway-mcp", "subscription-first")?.adapter.id,
    "fal",
  );
});

async function withPolicyApp(
  fn: (h: { base: string; configFile: string }) => Promise<void>,
  opts: { env?: NodeJS.ProcessEnv; initialConfig?: Record<string, unknown> } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "ima2-policy-http-"));
  const configFile = join(root, "config.json");
  await writeFile(
    configFile,
    JSON.stringify({
      googleImageApiKey: "google-key-000000",
      replicateApiKey: "replicate-key-0000",
      ...(opts.initialConfig ?? {}),
    }),
  );
  const imgUrl = "https://cdn.fake.example/out/pic.png";
  const google = makeFakeAdapter({
    id: "google-image",
    route: "direct",
    models: [fakeSpec("google/nano-banana-pro", { kind: "image", tasks: ["text-to-image"], params: {}, pricing: imgPrice(0.134) })],
    script: { states: [{ status: "succeeded", outputs: [{ kind: "image", url: imgUrl, mimeType: "image/png" }] }] },
  });
  const replicate = makeFakeAdapter({
    id: "replicate",
    route: "aggregator",
    models: [fakeSpec("google/nano-banana-pro", { kind: "image", tasks: ["text-to-image"], params: {}, pricing: imgPrice(0.035) })],
    script: { states: [{ status: "succeeded", outputs: [{ kind: "image", url: imgUrl, mimeType: "image/png" }] }] },
  });
  const registry = new MediaRegistry([google, replicate]);
  const transport = fakeTransport({ downloads: { [imgUrl]: { body: "png", type: "image/png" } } });
  const ctx = {
    rootDir: root,
    packageVersion: "test",
    config: {
      ...config,
      storage: { ...config.storage, configFile, configDir: root, generatedDir: join(root, "generated") },
      log: { ...config.log, level: "silent" },
    },
  };
  const deps = {
    registry,
    fetch: transport.fetch,
    env: opts.env ?? {},
    thumbnails: false,
    sleep: async () => { await new Promise((r) => setImmediate(r)); },
  };
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  registerMediaRoutes(app, ctx as never, deps);
  registerMediaToolRoutes(app, ctx as never, { deps });
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (server.address() as import("node:net").AddressInfo).port;
  try {
    await fn({ base: `http://127.0.0.1:${port}`, configFile });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("GET/PUT /api/media/routing-policy persistence, catalog ?policy=, estimate, and POST /api/media", async () => {
  await withPolicyApp(async ({ base, configFile }) => {
    // 1. Default policy is "direct-first"
    const initial = await (await fetch(`${base}/api/media/routing-policy`)).json();
    assert.deepEqual(initial, {
      policy: "direct-first",
      source: "default",
      choices: ["direct-first", "cheapest", "subscription-first"],
    });

    // 2. Catalog reflects default "direct-first" and accepts ?policy= override
    const catDefault = await (await fetch(`${base}/api/media/catalog`)).json();
    assert.equal(catDefault.routingPolicy, "direct-first");
    assert.equal(catDefault.models[0].defaultRoute, "google-image");

    const catCheapest = await (await fetch(`${base}/api/media/catalog?policy=cheapest`)).json();
    assert.equal(catCheapest.routingPolicy, "cheapest");
    assert.equal(catCheapest.models[0].defaultRoute, "replicate");

    const catBad = await fetch(`${base}/api/media/catalog?policy=bogus`);
    assert.equal(catBad.status, 400);
    assert.equal((await catBad.json()).code, "MEDIA_INVALID_REQUEST");

    // 3. Invalid PUT returns 400 MEDIA_INVALID_REQUEST
    const badPut = await fetch(`${base}/api/media/routing-policy`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "random" }),
    });
    assert.equal(badPut.status, 400);
    assert.equal((await badPut.json()).code, "MEDIA_INVALID_REQUEST");

    // 4. Valid PUT persists atomically to config.json
    const goodPut = await fetch(`${base}/api/media/routing-policy`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "cheapest" }),
    });
    assert.equal(goodPut.status, 200);
    assert.deepEqual(await goodPut.json(), { ok: true, policy: "cheapest", source: "config" });

    const saved = JSON.parse(await readFile(configFile, "utf8")) as { media?: { routingPolicy?: string } };
    assert.equal(saved.media?.routingPolicy, "cheapest");

    const afterGet = await (await fetch(`${base}/api/media/routing-policy`)).json();
    assert.deepEqual(afterGet, {
      policy: "cheapest",
      source: "config",
      choices: ["direct-first", "cheapest", "subscription-first"],
    });

    // 5. Catalog, estimate, and POST /api/media all use persisted "cheapest"
    const catAfter = await (await fetch(`${base}/api/media/catalog`)).json();
    assert.equal(catAfter.routingPolicy, "cheapest");
    assert.equal(catAfter.models[0].defaultRoute, "replicate");

    const estConfigured = await (await fetch(`${base}/api/media/estimate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "google/nano-banana-pro", task: "text-to-image" }),
    })).json();
    assert.equal(estConfigured.adapter, "replicate");
    assert.equal(estConfigured.usd, 0.035);

    // Per-request policy override on estimate
    const estOverride = await (await fetch(`${base}/api/media/estimate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "google/nano-banana-pro", task: "text-to-image", policy: "direct-first" }),
    })).json();
    assert.equal(estOverride.adapter, "google-image");
    assert.equal(estOverride.usd, 0.134);

    // POST /api/media uses configured policy and supports per-request policy override
    const submitConfigured = await fetch(`${base}/api/media`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "google/nano-banana-pro", task: "text-to-image", prompt: "cat" }),
    });
    assert.equal(submitConfigured.status, 202);
    assert.equal((await submitConfigured.json()).adapter, "replicate");

    const submitOverride = await fetch(`${base}/api/media`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "google/nano-banana-pro", task: "text-to-image", prompt: "cat", policy: "direct-first" }),
    });
    assert.equal(submitOverride.status, 202);
    assert.equal((await submitOverride.json()).adapter, "google-image");

    const submitBadPolicy = await fetch(`${base}/api/media`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "google/nano-banana-pro", task: "text-to-image", prompt: "cat", policy: "nope" }),
    });
    assert.equal(submitBadPolicy.status, 400);
    assert.equal((await submitBadPolicy.json()).code, "MEDIA_INVALID_REQUEST");
  });
});

test("IMA2_MEDIA_ROUTING_POLICY env var takes precedence over config.json", async () => {
  await withPolicyApp(
    async ({ base }) => {
      const got = await (await fetch(`${base}/api/media/routing-policy`)).json();
      assert.equal(got.policy, "cheapest");
      assert.equal(got.source, "env");

      // PUT writes config.json but honestly reports effective env source & policy.
      const putRes = await fetch(`${base}/api/media/routing-policy`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ policy: "direct-first" }),
      });
      assert.equal(putRes.status, 200);
      assert.deepEqual(await putRes.json(), { ok: true, policy: "cheapest", source: "env" });
    },
    { env: { IMA2_MEDIA_ROUTING_POLICY: "cheapest" }, initialConfig: { media: { routingPolicy: "direct-first" } } },
  );
});

test("estimateMediaJob unkeyed fallback, buildMediaCatalog, and createWorkflowGateway honor policy", async () => {
  const google = makeFakeAdapter({
    id: "google-image",
    route: "direct",
    models: [fakeSpec("google/nano-banana-pro", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.134) })],
  });
  const replicate = makeFakeAdapter({
    id: "replicate",
    route: "aggregator",
    models: [fakeSpec("google/nano-banana-pro", { kind: "image", tasks: ["text-to-image"], pricing: imgPrice(0.035) })],
  });
  const registry = new MediaRegistry([google, replicate]);

  // Unkeyed estimate fallback honors policy
  const noKeys = new MediaKeySnapshot({ env: {}, fileConfig: {} });
  const estUnkeyedCheapest = estimateMediaJob(
    registry,
    noKeys,
    { model: "google/nano-banana-pro", task: "text-to-image", inputs: [], policy: "cheapest" },
  );
  assert.equal(estUnkeyedCheapest.adapter, "replicate");
  assert.equal(estUnkeyedCheapest.hasKey, false);

  const estUnkeyedDirect = estimateMediaJob(
    registry,
    noKeys,
    { model: "google/nano-banana-pro", task: "text-to-image", inputs: [], policy: "direct-first" },
  );
  assert.equal(estUnkeyedDirect.adapter, "google-image");

  // buildMediaCatalog returns routingPolicy
  const bothKeys = new MediaKeySnapshot({
    env: {},
    fileConfig: { googleImageApiKey: "k-google-000000", replicateApiKey: "k-replicate-000" },
  });
  const cat = buildMediaCatalog(registry, bothKeys, undefined, undefined, "cheapest");
  assert.equal(cat.routingPolicy, "cheapest");
  assert.equal(cat.models[0]!.defaultRoute, "replicate");

  // createWorkflowGateway honors policy
  const root = await mkdtemp(join(tmpdir(), "ima2-wf-policy-"));
  const configFile = join(root, "config.json");
  await writeFile(
    configFile,
    JSON.stringify({
      googleImageApiKey: "k-google-000000",
      replicateApiKey: "k-replicate-000",
      media: { routingPolicy: "cheapest" },
    }),
  );
  try {
    const gw = await createWorkflowGateway({
      registry,
      generatedDir: join(root, "generated"),
      inputsDir: join(root, "inputs"),
      configFile,
      env: {},
    });
    const resolved = await gw.resolve("google/nano-banana-pro", undefined);
    assert.equal(resolved.adapter.id, "replicate");

    const gwDirect = await createWorkflowGateway(
      { registry, generatedDir: join(root, "generated"), inputsDir: join(root, "inputs"), configFile, env: {} },
      { policy: "direct-first" },
    );
    const resolvedDirect = await gwDirect.resolve("google/nano-banana-pro", undefined);
    assert.equal(resolvedDirect.adapter.id, "google-image");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("PUT /api/media/routing-policy enforces 403 defense-in-depth on webAccess", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ima2-policy-web-"));
  const configFile = join(dir, "config.json");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const app = express();
  app.use(express.json());
  registerMediaRoutes(app, {
    rootDir: dir,
    config: { ...config, storage: { ...config.storage, configFile, configDir: dir, generatedDir: join(dir, "generated") } },
    webAccess: { spend: {} },
  } as never);
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const res = await fetch(`${base}/api/media/routing-policy`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ policy: "cheapest" }),
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json() as { code: string }).code, "WEB_ROUTE_DISABLED");
});
