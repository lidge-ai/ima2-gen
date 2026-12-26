import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { KEY_TO_ENV, WRITABLE_CONFIG_KEYS, isSensitiveConfigKey } from "../lib/configKeys.ts";
import { CUSTOM_BYOK_PRESETS } from "../lib/providers/media/custom/presets.ts";
import {
  validateCustomBaseUrl,
  validateCustomHeaders,
  validateCustomOutputUrl,
  type DnsLookupFn,
} from "../lib/providers/media/custom/ssrf.ts";
import {
  validateCustomByokProviderInput,
  createCustomByokProvider,
  deleteCustomByokProvider,
  listCustomByokProviders,
  maskSecret,
  resolvePolymorphicSecret,
  sanitizeCustomByokProvider,
  updateCustomByokProvider,
} from "../lib/providers/media/custom/store.ts";
import {
  createOpenAICompatibleAdapter,
  testCustomByokProvider,
} from "../lib/providers/media/custom/openaiCompat.ts";
import { resolveMediaRegistry } from "../lib/providers/media/custom/resolve.ts";
import { MediaKeySnapshot } from "../lib/providers/media/credentials.ts";
import { MediaRegistry } from "../lib/providers/media/registry.ts";
import { materializeOutput } from "../lib/providers/media/runnerOutputs.ts";
import { registerMediaProviderRoutes } from "../routes/mediaProviders.ts";
import { mediaKeyStatuses } from "../routes/mediaKeys.ts";
import { mountKeyRoutes } from "../routes/keys.ts";
import { fakeSpec, makeFakeAdapter } from "./_mediaFakeAdapter.ts";

const publicDns: DnsLookupFn = async (host) => {
  if (host === "private.rebind.test") return [{ address: "10.0.0.8", family: 4 }];
  if (host === "metadata.rebind.test") return [{ address: "169.254.169.254", family: 4 }];
  if (host === "localhost") return [{ address: "127.0.0.1", family: 4 }];
  return [{ address: "93.184.216.34", family: 4 }];
};

test("B8: configKeys includes media.routingPolicy and redacts custom headers & mcp env values", async () => {
  assert.equal(WRITABLE_CONFIG_KEYS.has("media.routingPolicy"), true);
  assert.equal(KEY_TO_ENV["media.routingPolicy"], "IMA2_MEDIA_ROUTING_POLICY");
  assert.equal(isSensitiveConfigKey("customMediaProviders.0.headers.X-Tenant-Key"), true);
  assert.equal(isSensitiveConfigKey("mcp.customProviders.0.env.MY_TOKEN_OR_SECRET"), true);
  assert.equal(isSensitiveConfigKey("mcp.customProviders.my-mcp.env.CUSTOM_FLAG"), true);
  assert.equal(isSensitiveConfigKey("customMediaProviders.0.baseUrl"), false);

  const { redactValue } = await import("../bin/lib/config-store.ts");
  const redacted = redactValue("", {
    customMediaProviders: [
      { id: "p1", apiKey: "sk-secret-123456", headers: { "X-Org": "org-secret-999" }, baseUrl: "https://api.example.com/v1" },
    ],
    mcp: {
      customProviders: [
        { id: "m1", bearerToken: "tok-secret-999", env: { SERVICE_CRED: "top-secret" } },
      ],
    },
  }) as Record<string, unknown>;
  const text = JSON.stringify(redacted);
  assert.doesNotMatch(text, /sk-secret-123456/);
  assert.doesNotMatch(text, /org-secret-999/);
  assert.doesNotMatch(text, /tok-secret-999/);
  assert.doesNotMatch(text, /top-secret/);
  assert.match(text, /https:\/\/api\.example\.com\/v1/);
});

test("B3 SSRF: cloud metadata hosts/IPs are unconditionally blocked even with allowPrivateNetwork", async () => {
  const blocked = [
    "http://metadata.google.internal/v1",
    "https://metadata.google.internal/v1",
    "https://instance-data.ec2.internal/v1",
    "https://metadata.azure.internal/v1",
    "http://169.254.169.254/latest/meta-data",
    "https://169.254.169.254/v1",
    "http://[fe80::1]/v1",
    "http://[fd00:ec2::254]/v1",
    "http://100.100.100.200/v1",
    "http://[::ffff:169.254.169.254]/v1",
    "http://[64:ff9b::169.254.169.254]/v1",
    "https://metadata.rebind.test/v1",
  ];
  for (const url of blocked) {
    await assert.rejects(
      () => validateCustomBaseUrl(url, { allowPrivateNetwork: true, dnsLookup: publicDns }),
      { code: "SSRF_METADATA_BLOCKED" },
      url,
    );
  }
});

test("B3 SSRF: validates protocol, credentials, query/hash, private IPv4/IPv6, DNS rebinding, and headers", async () => {
  await assert.rejects(() => validateCustomBaseUrl("https://user:pass@api.example.com/v1", { dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("https://api.example.com/v1?foo=1", { dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("https://api.example.com/v1#frag", { dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("http://api.example.com/v1", { allowPrivateNetwork: true, dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("https://127.0.0.1/v1", { dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("https://[::ffff:127.0.0.1]/v1", { dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("https://[::ffff:7f00:1]/v1", { dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("https://[64:ff9b::127.0.0.1]/v1", { dnsLookup: publicDns }));
  await assert.rejects(() => validateCustomBaseUrl("https://private.rebind.test/v1", { dnsLookup: publicDns }));

  assert.equal(await validateCustomBaseUrl("https://api.together.xyz/v1/", { dnsLookup: publicDns }), "https://api.together.xyz/v1");
  assert.equal(await validateCustomBaseUrl("http://127.0.0.1:4000/v1/", { allowPrivateNetwork: true, dnsLookup: publicDns }), "http://127.0.0.1:4000/v1");
  assert.equal(
    await validateCustomOutputUrl("https://cdn.example.com/out.png?sig=abc", { dnsLookup: publicDns }),
    "https://cdn.example.com/out.png?sig=abc",
  );

  for (const forbidden of ["Authorization", "Proxy-Authorization", "X-API-Key", "api-key", "x-goog-api-key", "Cookie", "Set-Cookie", "Host", "Content-Length", "Transfer-Encoding"]) {
    assert.throws(() => validateCustomHeaders({ [forbidden]: "val" }), { code: "FORBIDDEN_HEADER" });
  }
  assert.throws(() => validateCustomHeaders({ "X-Custom": "ok\r\nInjected: 1" }), { code: "INVALID_HEADERS" });
  assert.deepEqual(validateCustomHeaders({ "X-Workspace": "studio-a" }), { "X-Workspace": "studio-a" });
});

test("store: presets, validation, polymorphic $ENV refs, masking, and atomic CRUD", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ima2-custom-byok-store-"));
  const configFile = join(dir, "config.json");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  assert.ok(CUSTOM_BYOK_PRESETS.some((p) => p.id === "together" && p.baseUrl === "https://api.together.xyz/v1"));
  assert.ok(CUSTOM_BYOK_PRESETS.some((p) => p.id === "atlara"
    && p.baseUrl === "https://api.atlara.ai/v1"
    && p.docsUrl === "https://atlara.ai/api-docs-openapi-specification"));
  assert.ok(CUSTOM_BYOK_PRESETS.some((p) => p.id === "local-openai" && p.keyOptional && p.allowPrivateNetwork));

  await assert.rejects(() => createCustomByokProvider(configFile, {
    id: "fal", preset: "together", models: [{ id: "acme/img", kind: "image" }],
  }, { dnsLookup: publicDns }), { code: "PROVIDER_ID_COLLISION" });

  await assert.rejects(() => createCustomByokProvider(configFile, {
    id: "policy", preset: "together", models: [{ id: "acme/img", kind: "image" }],
  }, { dnsLookup: publicDns }), { code: "RESERVED_PROVIDER_ID" });

  await assert.rejects(() => createCustomByokProvider(configFile, {
    id: "my-together", preset: "together", models: [{ id: "comfy/workflow-1", kind: "image" }],
  }, { dnsLookup: publicDns }), { code: "RESERVED_MODEL_PREFIX" });

  const created = await createCustomByokProvider(configFile, {
    id: "my-together",
    preset: "together",
    apiKey: "$TOGETHER_API_KEY",
    headers: { "X-Team": "secret-team-id" },
    models: [{ id: "flux/dev", upstreamId: "black-forest-labs/FLUX.1-dev", kind: "image", priceUsd: 0.02 }],
  }, { dnsLookup: publicDns });

  // $ENV ref is never expanded on disk.
  const rawDisk = await readFile(configFile, "utf8");
  assert.match(rawDisk, /\$TOGETHER_API_KEY/);
  assert.equal(resolvePolymorphicSecret("$TOGETHER_API_KEY", { TOGETHER_API_KEY: "tok-live-1234567890" }).value, "tok-live-1234567890");
  assert.equal(resolvePolymorphicSecret("${TOGETHER_API_KEY}", { TOGETHER_API_KEY: "tok-live-1234567890" }).value, "tok-live-1234567890");
  assert.equal(maskSecret("short888"), "****");
  assert.equal(maskSecret("sk-1234567890abcd"), "sk-1****abcd");

  const sanitizedEnv = sanitizeCustomByokProvider(created, { TOGETHER_API_KEY: "tok-live-1234567890" });
  assert.equal(sanitizedEnv.apiKey, "$TOGETHER_API_KEY");
  assert.equal(sanitizedEnv.hasApiKey, true);
  assert.equal(sanitizedEnv.headers?.["X-Team"], "****");

  const updated = await updateCustomByokProvider(configFile, "my-together", {
    preset: "together",
    apiKey: "sk-literal-secret-9876",
    models: [{ id: "flux/dev", kind: "image" }],
  }, { dnsLookup: publicDns });
  const sanitizedLit = sanitizeCustomByokProvider(updated);
  assert.equal(sanitizedLit.apiKey, "sk-l****9876");
  assert.doesNotMatch(JSON.stringify(sanitizedLit), /literal-secret/);

  assert.equal((await listCustomByokProviders(configFile)).length, 1);
  await deleteCustomByokProvider(configFile, "my-together");
  assert.equal((await listCustomByokProviders(configFile)).length, 0);
});

test("openaiCompat adapter covers images, chat-image, audio, videos, auth headers, probe, and SSRF output guards", async () => {
  // 1. openai-images (b64_json + url + SSRF rejection + image-to-image)
  let lastAuth = "";
  let lastUrl = "";
  const imgAdapter = createOpenAICompatibleAdapter({
    id: "my-images",
    label: "My Images",
    wireMode: "openai-images",
    route: "aggregator",
    baseUrl: "https://api.together.xyz/v1",
    apiKey: "sk-img-secret-999999",
    authHeader: "x-api-key",
    models: [{ id: "acme/img-1", upstreamId: "img-v1", kind: "image", tasks: ["text-to-image", "image-to-image"] }],
  }, { dnsLookup: publicDns });

  const imgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    lastUrl = String(input);
    lastAuth = new Headers(init?.headers).get("x-api-key") ?? "";
    if (lastUrl.endsWith("/images/generations")) {
      return new Response(JSON.stringify({
        data: [
          { b64_json: Buffer.from("png-bytes").toString("base64") },
          { url: "https://cdn.example.com/gen.png" },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("edited").toString("base64") }] }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const ref = await imgAdapter.submit({ apiKey: "sk-img-secret-999999", fetch: imgFetch }, {
    model: "acme/img-1", task: "text-to-image", prompt: "sunset", inputs: [],
  });
  assert.equal(lastAuth, "sk-img-secret-999999");
  const state = await imgAdapter.poll({ apiKey: "sk-img-secret-999999", fetch: imgFetch }, ref);
  assert.equal(state.status, "succeeded");
  if (state.status === "succeeded") {
    assert.equal(state.outputs.length, 2);
    assert.ok(state.outputs[0]!.bytes);
    assert.equal(state.outputs[1]!.url, "https://cdn.example.com/gen.png");
  }

  // Edit call uses FormData to /images/edits
  const editRef = await imgAdapter.submit({ apiKey: "sk-img-secret-999999", fetch: imgFetch }, {
    model: "acme/img-1", task: "image-to-image", prompt: "make it snow",
    inputs: [{ role: "source-image", bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" }],
  });
  assert.match(lastUrl, /\/images\/edits$/);
  assert.equal((await imgAdapter.poll({ apiKey: "sk-img-secret-999999", fetch: imgFetch }, editRef)).status, "succeeded");

  // SSRF-blocked image URL in upstream output is refused!
  const evilImgFetch = (async () => new Response(JSON.stringify({ data: [{ url: "http://169.254.169.254/latest/meta-data" }] }), {
    status: 200, headers: { "content-type": "application/json" },
  })) as typeof fetch;
  await assert.rejects(
    () => imgAdapter.submit({ apiKey: "sk-img-secret-999999", fetch: evilImgFetch }, { model: "acme/img-1", task: "text-to-image", prompt: "x", inputs: [] }),
    (err: unknown) => imgAdapter.normalizeError(err).code === "CUSTOM_MY_IMAGES_SSRF_METADATA_BLOCKED",
  );

  // 2. openai-chat-image
  const chatAdapter = createOpenAICompatibleAdapter({
    id: "chat-img",
    label: "Chat Img",
    wireMode: "openai-chat-image",
    route: "aggregator",
    baseUrl: "https://api.example.com/v1",
    keyOptional: true,
    models: [{ id: "acme/chat-img", kind: "image" }],
  }, { dnsLookup: publicDns });
  const chatFetch = (async () => new Response(JSON.stringify({
    choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64," + Buffer.from("abc").toString("base64") } }] } }],
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const chatRef = await chatAdapter.submit({ apiKey: "", fetch: chatFetch }, { model: "acme/chat-img", task: "text-to-image", prompt: "hi", inputs: [] });
  const chatDone = await chatAdapter.poll({ apiKey: "", fetch: chatFetch }, chatRef);
  assert.equal(chatDone.status, "succeeded");

  // 3. openai-audio
  const audioAdapter = createOpenAICompatibleAdapter({
    id: "my-tts",
    label: "My TTS",
    wireMode: "openai-audio",
    route: "aggregator",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-audio-123456",
    models: [{ id: "acme/tts-1", kind: "audio" }],
  }, { dnsLookup: publicDns });
  const audioFetch = (async () => new Response(new Uint8Array([0x49, 0x44, 0x33]), { status: 200, headers: { "content-type": "audio/mpeg" } })) as typeof fetch;
  const audioRef = await audioAdapter.submit({ apiKey: "sk-audio-123456", fetch: audioFetch }, { model: "acme/tts-1", task: "text-to-audio", prompt: "hello", inputs: [] });
  const audioDone = await audioAdapter.poll({ apiKey: "sk-audio-123456", fetch: audioFetch }, audioRef);
  assert.equal(audioDone.status, "succeeded");
  if (audioDone.status === "succeeded") assert.equal(audioDone.outputs[0]!.mimeType, "audio/mpeg");

  // 4. openai-videos (async submit + poll + SSRF output validation)
  const vidAdapter = createOpenAICompatibleAdapter({
    id: "my-vid",
    label: "My Vid",
    wireMode: "openai-videos",
    route: "aggregator",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-vid-123456",
    models: [{ id: "acme/vid-1", kind: "video" }],
  }, { dnsLookup: publicDns });
  let pollCount = 0;
  const vidFetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/videos")) {
      return new Response(JSON.stringify({ id: "vid-job-1" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    pollCount += 1;
    if (pollCount === 1) return new Response(JSON.stringify({ status: "in_progress" }), { status: 200 });
    return new Response(JSON.stringify({ status: "completed", url: "https://cdn.example.com/out.mp4" }), { status: 200 });
  }) as typeof fetch;
  const vidRef = await vidAdapter.submit({ apiKey: "sk-vid-123456", fetch: vidFetch }, { model: "acme/vid-1", task: "text-to-video", prompt: "waves", inputs: [] });
  assert.equal(vidRef.providerJobId, "vid-job-1");
  assert.equal((await vidAdapter.poll({ apiKey: "sk-vid-123456", fetch: vidFetch }, vidRef)).status, "running");
  const vidDone = await vidAdapter.poll({ apiKey: "sk-vid-123456", fetch: vidFetch }, vidRef);
  assert.equal(vidDone.status, "succeeded");

  // 5. testCustomByokProvider: redirect blocked + oversized body blocked + success models list
  const redirectRes = await testCustomByokProvider({
    id: "p", label: "P", wireMode: "openai-images", route: "aggregator",
    baseUrl: "https://api.example.com/v1", apiKey: "sk-probe-secret-123456",
    models: [{ id: "acme/m", kind: "image" }],
  }, {
    dnsLookup: publicDns,
    fetch: (async (_u, init) => {
      assert.equal(init?.redirect, "manual");
      return new Response("", { status: 302, headers: { location: "http://127.0.0.1/secret" } });
    }) as typeof fetch,
  });
  assert.equal(redirectRes.ok, false);
  assert.match(redirectRes.reason ?? "", /Redirect blocked/);

  const hugeRes = await testCustomByokProvider({
    id: "p", label: "P", wireMode: "openai-images", route: "aggregator",
    baseUrl: "https://api.example.com/v1", apiKey: "sk-probe-secret-123456",
    models: [{ id: "acme/m", kind: "image" }],
  }, {
    dnsLookup: publicDns,
    fetch: (async () => new Response("x".repeat(2 * 1024 * 1024 + 16), { status: 200 })) as typeof fetch,
  });
  assert.equal(hugeRes.ok, false);
  assert.match(hugeRes.reason ?? "", /maximum allowed size/);

  const okRes = await testCustomByokProvider({
    id: "p", label: "P", wireMode: "openai-images", route: "aggregator",
    baseUrl: "https://api.example.com/v1", apiKey: "sk-probe-secret-123456",
    models: [{ id: "acme/m", kind: "image" }],
  }, {
    dnsLookup: publicDns,
    fetch: (async () => new Response(JSON.stringify({ data: [{ id: "flux-1" }, { id: "sdxl" }] }), { status: 200 })) as typeof fetch,
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.models, ["flux-1", "sdxl"]);
});

test("B2 resolveMediaRegistry overlays custom providers locally, memoizes, and strips all custom adapters on webAccess", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ima2-resolve-reg-"));
  const configFile = join(dir, "config.json");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const base = new MediaRegistry([makeFakeAdapter({ id: "paid", models: [fakeSpec("acme/base-1")] })]);
  const fileConfig = {
    customMediaProviders: [
      {
        id: "my-byok",
        label: "My BYOK",
        wireMode: "openai-images",
        route: "aggregator",
        baseUrl: "https://api.example.com/v1",
        apiKey: "$MY_BYOK_KEY",
        models: [{ id: "acme/custom-1", kind: "image" }],
      },
    ],
    mcp: {
      customProviders: [
        {
          id: "my-mcp",
          label: "My MCP",
          transport: "stdio",
          command: "node",
          tools: { generateImage: "gen_img" },
          models: [{ id: "acme/mcp-1", kind: "image" }],
        },
      ],
    },
  };
  await writeFile(configFile, JSON.stringify(fileConfig));

  const resolved1 = resolveMediaRegistry(base, fileConfig);
  const resolved2 = resolveMediaRegistry(base, fileConfig);
  assert.equal(resolved1, resolved2, "memoized by (base, fingerprint)");
  assert.ok(resolved1.getAdapter("my-byok"));
  assert.ok(resolved1.getAdapter("my-mcp"));

  const keys = await MediaKeySnapshot.load(configFile, { MY_BYOK_KEY: "sk-env-999999" });
  assert.equal(keys.hasKey(resolved1.getAdapter("my-byok")!), true);

  const webSafe = resolveMediaRegistry(base, fileConfig, { webAccess: true });
  assert.equal(webSafe.getAdapter("my-byok"), undefined);
  assert.equal(webSafe.getAdapter("my-mcp"), undefined);
  assert.ok(webSafe.getAdapter("paid"));
});

test("routes/mediaProviders: CRUD, probe, mediaKeyStatuses integration, and 403 defense-in-depth on webAccess", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ima2-media-prov-route-"));
  const configFile = join(dir, "config.json");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const app = express();
  app.use(express.json());
  const ctx = {
    config: { storage: { configFile, configDir: dir } },
  };
  registerMediaProviderRoutes(app, ctx as never, {
    dnsLookup: publicDns,
    env: { TOGETHER_API_KEY: "sk-together-secret-1234" },
    fetch: (async () => new Response(JSON.stringify({ data: [{ id: "flux-pro" }] }), { status: 200 })) as typeof fetch,
  });

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const list0 = await (await fetch(`${base}/api/media/providers`)).json() as { ok: boolean; presets: unknown[]; providers: unknown[] };
  assert.equal(list0.ok, true);
  assert.ok(list0.presets.length >= 8);
  assert.equal(list0.providers.length, 0);

  const createRes = await fetch(`${base}/api/media/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "my-together",
      preset: "together",
      apiKey: "$TOGETHER_API_KEY",
      models: [{ id: "flux/pro", upstreamId: "flux-pro", kind: "image" }],
    }),
  });
  assert.equal(createRes.status, 201);

  const testRes = await (await fetch(`${base}/api/media/providers/my-together/test`, { method: "POST" })).json() as { ok: boolean; models: string[] };
  assert.equal(testRes.ok, true);
  assert.deepEqual(testRes.models, ["flux-pro"]);

  const statuses = await mediaKeyStatuses(
    { config: { storage: { configFile } } } as never,
    { mediaRegistry: new MediaRegistry([]), env: { TOGETHER_API_KEY: "sk-together-secret-1234" } },
  );
  assert.equal((statuses["my-together"] as { configured?: boolean })?.configured, true);

  const delRes = await fetch(`${base}/api/media/providers/my-together`, { method: "DELETE" });
  assert.equal(delRes.status, 200);

  // Defense-in-depth: webAccess returns 403 even without middleware.
  const webApp = express();
  webApp.use(express.json());
  registerMediaProviderRoutes(webApp, { config: { storage: { configFile } }, webAccess: { spend: {} } } as never);
  const webServer = await new Promise<Server>((resolve) => {
    const s = webApp.listen(0, "127.0.0.1", () => resolve(s));
  });
  const webBase = `http://127.0.0.1:${(webServer.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => webServer.close(() => resolve())));

  assert.equal((await fetch(`${webBase}/api/media/providers`)).status, 403);
  assert.equal((await fetch(`${webBase}/api/media/providers`, { method: "POST", body: "{}" })).status, 403);
});

test("3xx redirect SSRF is blocked on custom BYOK submit/poll and runnerOutputs materializeOutput", async () => {
  const followed: string[] = [];
  const redirectFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    followed.push(url);
    assert.equal(init?.redirect, "manual");
    return new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
  }) as typeof fetch;

  const vidAdapter = createOpenAICompatibleAdapter({
    id: "redir-test", label: "Redir Test", wireMode: "openai-videos", route: "aggregator",
    baseUrl: "https://api.example.com/v1", apiKey: "sk-redir-123456",
    models: [{ id: "acme/vid", kind: "video" }],
  }, { dnsLookup: publicDns });

  await assert.rejects(
    () => vidAdapter.submit({ apiKey: "sk-redir-123456", fetch: redirectFetch }, { model: "acme/vid", task: "text-to-video", prompt: "x", inputs: [] }),
    (err: unknown) => vidAdapter.normalizeError(err).code === "CUSTOM_REDIR_TEST_REDIRECT_BLOCKED",
  );
  await assert.rejects(
    () => vidAdapter.poll({ apiKey: "sk-redir-123456", fetch: redirectFetch }, { providerJobId: "job-1" }),
    (err: unknown) => vidAdapter.normalizeError(err).code === "CUSTOM_REDIR_TEST_REDIRECT_BLOCKED",
  );
  assert.equal(followed.some((u) => u.includes("169.254.169.254")), false);

  // runnerOutputs blocks 302 redirects to cloud metadata and private loopback (when enforceSsrf without allowPrivateNetwork)
  const dlCalls: string[] = [];
  const dlFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    dlCalls.push(u);
    assert.equal(init?.redirect, "manual");
    if (u.includes("to-meta")) return new Response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    if (u.includes("to-local-plain")) return new Response("", { status: 302, headers: { location: "http://127.0.0.1:4545/api/keys/status" } });
    if (u.includes("to-local-tls")) return new Response("", { status: 302, headers: { location: "https://127.0.0.1:4545/api/keys/status" } });
    return new Response("ok", { status: 200, headers: { "content-type": "image/png" } });
  }) as typeof fetch;

  const deps = { registry: new MediaRegistry([]), generatedDir: tmpdir(), configFile: "", inputsDir: tmpdir(), fetch: dlFetch, dnsLookup: publicDns };
  await assert.rejects(
    () => materializeOutput(deps, { kind: "image", url: "https://cdn.example.com/to-meta.png", mimeType: "image/png" }, new AbortController().signal),
    /SSRF_METADATA_BLOCKED/,
  );
  await assert.rejects(
    () => materializeOutput(deps, { kind: "image", url: "https://cdn.example.com/to-local-plain.png", mimeType: "image/png", downloadPolicy: { enforceSsrf: true } }, new AbortController().signal),
    /INSECURE_URL/,
  );
  await assert.rejects(
    () => materializeOutput(deps, { kind: "image", url: "https://cdn.example.com/to-local-tls.png", mimeType: "image/png", downloadPolicy: { enforceSsrf: true } }, new AbortController().signal),
    /SSRF_PRIVATE_BLOCKED/,
  );
  assert.equal(dlCalls.some((u) => u.includes("169.254.169.254") || u.includes("127.0.0.1")), false);
});

test("PUT/DELETE /api/keys/:customId updates and clears customMediaProviders[idx].apiKey cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ima2-custom-byok-keys-"));
  const configFile = join(dir, "config.json");
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  await createCustomByokProvider(configFile, {
    id: "my-together", preset: "together", models: [{ id: "flux/pro", kind: "image" }],
  }, { dnsLookup: publicDns });

  let lastAuth = "";
  const app = express();
  app.use(express.json());
  mountKeyRoutes(app, { rootDir: dir, config: { storage: { configFile } } } as never, {
    mediaRegistry: new MediaRegistry([]),
    dnsLookup: publicDns,
    env: {},
    fetch: (async (_u, init) => {
      lastAuth = new Headers(init?.headers).get("authorization") ?? "";
      if (lastAuth === "Bearer sk-valid-custom-123456") {
        return new Response(JSON.stringify({ data: [{ id: "flux-pro" }] }), { status: 200 });
      }
      return new Response("unauthorized", { status: 401 });
    }) as typeof fetch,
  });

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const badCtrl = await fetch(`${base}/api/keys/my-together`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: "sk-bad\r\ninjected" }),
  });
  assert.equal(badCtrl.status, 400);

  const rejected = await fetch(`${base}/api/keys/my-together`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: "sk-wrong-key-123456" }),
  });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json() as { code: string }).code, "KEY_VALIDATION_FAILED");

  const okPut = await fetch(`${base}/api/keys/my-together`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ apiKey: "sk-valid-custom-123456" }),
  });
  assert.equal(okPut.status, 200);
  assert.equal(lastAuth, "Bearer sk-valid-custom-123456");
  const savedAfterPut = await listCustomByokProviders(configFile);
  assert.equal(savedAfterPut[0]!.apiKey, "sk-valid-custom-123456");

  const delRes = await fetch(`${base}/api/keys/my-together`, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  const savedAfterDel = await listCustomByokProviders(configFile);
  assert.equal(savedAfterDel[0]!.apiKey, undefined);
});

test("Atlara is an opt-in image preset with a distinct key and HTTPS endpoint", async () => {
  const config = await validateCustomByokProviderInput({
    id: "my-atlara", preset: "atlara", apiKey: "$ATLARA_API_KEY",
    models: [{ id: "custom/one", upstreamId: "example/image", kind: "image" }],
  }, { dnsLookup: publicDns });
  assert.equal(config.route, "aggregator");
  assert.equal(config.wireMode, "openai-images");
  assert.ok(!config.allowPrivateNetwork && !config.keyOptional);
  assert.equal(sanitizeCustomByokProvider(config, {}).hasApiKey, false);
  const adapter = createOpenAICompatibleAdapter(config, { dnsLookup: publicDns });
  let calls = 0;
  const ctx = {
    apiKey: "fixture-atlara",
    fetch: (async (url, init) => {
      calls++;
      assert.equal(String(url), "https://api.atlara.ai/v1/images/generations");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-atlara");
      assert.equal(JSON.parse(String(init?.body)).model, "example/image");
      return Response.json({ data: [{ b64_json: "YWJj" }] });
    }) satisfies typeof fetch,
  };
  const job = await adapter.submit(ctx, { model: "custom/one", task: "text-to-image", inputs: [], prompt: "sky" });
  const state = await adapter.poll(ctx, job);
  assert.equal(state.status, "succeeded");
  assert.equal(calls, 1);
});
