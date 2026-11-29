// First-class OAuth session routes (openai-oauth, xai-oauth): credentials, catalog,
// estimate, webAccess isolation, runner execution (image + video), mask rejection and
// bearer token redaction. All network calls go through injected fakes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const isolatedConfigDir = await mkdtemp(join(tmpdir(), "ima2-session-bridge-"));
process.env.IMA2_CONFIG_DIR = isolatedConfigDir;

const { config } = await import("../config.ts");
const { BUILTIN_MEDIA_ADAPTERS } = await import("../lib/providers/media/adapters.ts");
const { buildMediaCatalog } = await import("../lib/providers/media/catalog.ts");
const { MediaKeySnapshot, mediaKeyVocabularies } = await import("../lib/providers/media/credentials.ts");
const { estimateMediaJob } = await import("../lib/providers/media/estimate.ts");
const { MediaRegistry } = await import("../lib/providers/media/registry.ts");
const { launchMediaJob, prepareMediaJob } = await import("../lib/providers/media/runner.ts");
const { createMediaSessionRuntime } = await import("../lib/providers/media/sessionRoutes.ts");
const { adapter: openaiOauth } = await import("../lib/providers/media/session/openaiOauth.ts");
const { adapter: xaiOauth } = await import("../lib/providers/media/session/xaiOauth.ts");
const { mediaRunnerDeps } = await import("../routes/media.ts");
const { subscribe, _resetForTest: resetBus } = await import("../lib/eventBus.ts");
const { _resetForTests: resetInflight } = await import("../lib/inflight.ts");
const { closeDb } = await import("../lib/db.ts");
import type { MediaSessionRuntime } from "../lib/providers/media/contract.ts";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_B64, "base64"));

test.after(async () => {
  closeDb();
  await rm(isolatedConfigDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
test.afterEach(() => {
  resetBus();
  resetInflight();
});

test("mediaKeyVocabularies excludes openai-oauth and xai-oauth", () => {
  const vocabs = mediaKeyVocabularies(BUILTIN_MEDIA_ADAPTERS);
  assert.equal(vocabs.has("openai-oauth"), false);
  assert.equal(vocabs.has("xai-oauth"), false);
  assert.equal(vocabs.has("openai"), true);
  assert.equal(vocabs.has("xai"), true);
});

test("MediaKeySnapshot.load defaults session routes to not ready when sessionSnapshot is omitted", async () => {
  const keys = await MediaKeySnapshot.load(join(isolatedConfigDir, "no-config.json"), {});
  assert.equal(keys.hasKey(openaiOauth), false);
  assert.equal(keys.hasKey(xaiOauth), false);
  assert.equal(keys.resolve(openaiOauth).sessionState, "not_logged_in");
  assert.equal(keys.resolve(openaiOauth).sessionLoginCommand, "ima2 login");
  assert.equal(keys.resolve(xaiOauth).sessionLoginCommand, "ima2 grok login");
});

test("catalog emits sessionProvider, sessionState and sessionLoginCommand; estimate quotes account", async () => {
  const registry = new MediaRegistry(BUILTIN_MEDIA_ADAPTERS);
  const keys = await MediaKeySnapshot.load(join(isolatedConfigDir, "no-config.json"), {}, undefined, {
    "openai-oauth": { ready: true, state: "ready", loginCommand: "ima2 login" },
    "xai-oauth": { ready: false, state: "reauth_required", loginCommand: "ima2 grok login" },
  });
  const catalog = buildMediaCatalog(registry, keys);
  const gptAdapter = catalog.adapters.find((a) => a.id === "openai-oauth") as Record<string, unknown>;
  assert.equal(gptAdapter.route, "session");
  assert.equal(gptAdapter.hasKey, true);
  assert.equal(gptAdapter.sessionProvider, "openai-oauth");
  assert.equal(gptAdapter.sessionState, "ready");
  assert.equal(gptAdapter.sessionLoginCommand, "ima2 login");

  const grokAdapter = catalog.adapters.find((a) => a.id === "xai-oauth") as Record<string, unknown>;
  assert.equal(grokAdapter.hasKey, false);
  assert.equal(grokAdapter.sessionState, "reauth_required");
  assert.equal(grokAdapter.sessionLoginCommand, "ima2 grok login");

  const gptModel = catalog.models.find((m) => m.id === "openai/gpt-image-2")!;
  assert.equal(gptModel.defaultRoute, "openai-oauth");
  const sessionRoute = gptModel.routes.find((r) => r.adapter === "openai-oauth") as Record<string, unknown>;
  assert.equal(sessionRoute.sessionProvider, "openai-oauth");

  const est = estimateMediaJob(registry, keys, {
    model: "openai/gpt-image-2",
    adapter: "openai-oauth",
    task: "text-to-image",
    prompt: "a lighthouse",
    inputs: [],
  });
  assert.equal(est.route, "session");
  assert.equal(est.usd, null);
  assert.deepEqual(est.prices, []);
  assert.deepEqual(est.quote, { state: "account" });
  assert.equal(est.hasKey, true);
});

test("withoutHostSessions and webAccess strip session routes and sessionRuntime", () => {
  const registry = new MediaRegistry(BUILTIN_MEDIA_ADAPTERS);
  const safe = registry.withoutHostSessions();
  assert.equal(safe.getAdapter("openai-oauth"), undefined);
  assert.equal(safe.getAdapter("xai-oauth"), undefined);
  assert.ok(safe.getAdapter("openai"));
  assert.ok(safe.getAdapter("xai-video"));

  const fakeRuntime: MediaSessionRuntime = {
    snapshot: () => ({ "openai-oauth": { ready: true, state: "ready" } }),
    open: async () => ({ apiKey: "unused" }),
  };
  const webCtx = {
    config,
    webAccess: { spend: {} },
  } as never;
  const deps = mediaRunnerDeps(webCtx, { sessionRuntime: fakeRuntime });
  assert.equal(deps.sessionRuntime, undefined);
  assert.equal(deps.registry.getAdapter("openai-oauth"), undefined);
  assert.equal(deps.registry.getAdapter("xai-oauth"), undefined);
});

test("openai-oauth runs text-to-image through sessionRuntime and rejects masks cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-openai-oauth-"));
  const seenUrls: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL) => {
    seenUrls.push(String(input));
    return Response.json({ data: [{ b64_json: PNG_B64 }] });
  }) as typeof fetch;
  const sessionRuntime: MediaSessionRuntime = {
    snapshot: () => ({ "openai-oauth": { ready: true, state: "ready", loginCommand: "ima2 login" } }),
    open: async (provider) => {
      assert.equal(provider, "openai-oauth");
      return { apiKey: "gpt-oauth-session", fetch: fakeFetch, baseUrl: "https://api.openai.com" };
    },
  };
  try {
    const generatedDir = join(root, "generated");
    const inputsDir = join(root, "inputs");
    const deps = {
      registry: new MediaRegistry([openaiOauth]),
      generatedDir,
      inputsDir,
      configFile: join(root, "no-config.json"),
      env: {},
      sessionRuntime,
      thumbnails: false,
      sleep: async () => undefined,
    };
    const prepared = await prepareMediaJob(deps, {
      model: "openai/gpt-image-2",
      adapter: "openai-oauth",
      task: "text-to-image",
      prompt: "a brass compass",
      inputs: [],
    });
    const { done } = launchMediaJob(deps, prepared, { requestId: "sess-gpt-1" });
    const result = await done;
    assert.equal(result.adapter, "openai-oauth");
    assert.equal(result.outputs.length, 1);
    assert.deepEqual(seenUrls, ["https://api.openai.com/v1/images/generations"]);
    const sidecar = JSON.parse(await readFile(join(generatedDir, result.outputs[0]!.filename + ".json"), "utf8"));
    assert.equal(sidecar.route, "session");
    assert.equal(sidecar.adapter, "openai-oauth");

    // Mask inputs are rejected before any upstream call.
    seenUrls.length = 0;
    await assert.rejects(
      openaiOauth.submit(
        { apiKey: "gpt-oauth-session", fetch: fakeFetch, baseUrl: "https://api.openai.com" },
        {
          model: "openai/gpt-image-2",
          task: "image-to-image",
          prompt: "paint the sky",
          inputs: [
            { role: "source-image", bytes: PNG_BYTES, mimeType: "image/png" },
            { role: "mask", bytes: PNG_BYTES, mimeType: "image/png" },
          ],
        },
      ),
      /Mask edits are not supported/,
    );
    assert.equal(seenUrls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("xai-oauth runs image and video jobs and redacts session bearer tokens on failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-xai-oauth-"));
  const SECRET_TOKEN = "xai-oauth-secret-bearer-token-9876543210";
  const IMAGE_URL = "https://cdn.x.ai/out/img.png";
  const VIDEO_URL = "https://cdn.x.ai/out/vid.mp4";
  const seen: { url: string; auth: string | null }[] = [];
  let failAuth = false;

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    seen.push({ url, auth });
    if (failAuth) {
      return new Response(JSON.stringify({ error: "bad token " + SECRET_TOKEN }), { status: 401 });
    }
    if (url === "https://api.x.ai/v1/images/generations") {
      return Response.json({ data: [{ url: IMAGE_URL }] });
    }
    if (url === "https://api.x.ai/v1/videos/generations") {
      return Response.json({ request_id: "xai-vid-1" });
    }
    if (url === "https://api.x.ai/v1/videos/xai-vid-1") {
      return Response.json({ status: "done", video: { url: VIDEO_URL, respect_moderation: true } });
    }
    if (url === IMAGE_URL) {
      return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url === VIDEO_URL) {
      return new Response("mp4-bytes", { status: 200, headers: { "content-type": "video/mp4" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const sessionRuntime: MediaSessionRuntime = {
    snapshot: () => ({ "xai-oauth": { ready: true, state: "ready", loginCommand: "ima2 grok login" } }),
    open: async (provider) => {
      assert.equal(provider, "xai-oauth");
      return { apiKey: SECRET_TOKEN, fetch: fakeFetch, secrets: [SECRET_TOKEN] };
    },
  };

  try {
    const deps = {
      registry: new MediaRegistry([xaiOauth]),
      generatedDir: join(root, "generated"),
      inputsDir: join(root, "inputs"),
      configFile: join(root, "no-config.json"),
      env: {},
      fetch: fakeFetch,
      sessionRuntime,
      thumbnails: false,
      sleep: async () => undefined,
    };

    // 1. xAI image generation
    const prepImg = await prepareMediaJob(deps, {
      model: "xai/grok-image-2",
      adapter: "xai-oauth",
      task: "text-to-image",
      prompt: "neon lantern",
      quality: "medium",
      inputs: [],
    });
    const imgRes = await launchMediaJob(deps, prepImg, { requestId: "sess-xai-img" }).done;
    assert.equal(imgRes.outputs.length, 1);
    assert.equal(imgRes.outputs[0]!.kind, "image");
    assert.equal(seen[0]!.url, "https://api.x.ai/v1/images/generations");
    assert.equal(seen[0]!.auth, "Bearer " + SECRET_TOKEN);

    // 2. xAI video generation
    const prepVid = await prepareMediaJob(deps, {
      model: "xai/grok-imagine-video-1.5",
      adapter: "xai-oauth",
      task: "text-to-video",
      prompt: "ocean waves",
      durationSec: 5,
      resolution: "720p",
      inputs: [],
    });
    const vidRes = await launchMediaJob(deps, prepVid, { requestId: "sess-xai-vid" }).done;
    assert.equal(vidRes.outputs.length, 1);
    assert.equal(vidRes.outputs[0]!.kind, "video");
    assert.ok(seen.some((c) => c.url === "https://api.x.ai/v1/videos/generations"));
    assert.ok(seen.some((c) => c.url === "https://api.x.ai/v1/videos/xai-vid-1"));

    // 3. Token redaction on upstream 401 failure
    failAuth = true;
    const events: { jobId: string; event: string; data: Record<string, unknown> }[] = [];
    const unsub = subscribe((ev) => events.push({ jobId: ev.jobId, event: ev.event, data: ev.data }));
    try {
      const prepFail = await prepareMediaJob(deps, {
        model: "xai/grok-image",
        adapter: "xai-oauth",
        task: "text-to-image",
        prompt: "storm clouds",
        inputs: [],
      });
      await assert.rejects(launchMediaJob(deps, prepFail, { requestId: "sess-xai-fail" }).done);
      const errEvent = events.find((e) => e.jobId === "sess-xai-fail" && e.event === "error");
      assert.ok(errEvent, "error event emitted");
      assert.equal(errEvent.data.category, "auth");
      assert.ok(!JSON.stringify(events).includes(SECRET_TOKEN), "bearer token must never appear in events");
    } finally {
      unsub();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("createMediaSessionRuntime.snapshot inspects isolated session files without network I/O", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-session-snap-"));
  try {
    const emptyCtx = {
      oauthTransport: "proxy" as const,
      oauthReadyState: "starting" as const,
      grokAuthHomeDir: root,
      config: { ...config, storage: { ...config.storage, configDir: root } },
    } as never;
    const emptySnap = createMediaSessionRuntime(emptyCtx).snapshot();
    assert.equal(emptySnap["openai-oauth"]!.ready, false);
    assert.equal(emptySnap["xai-oauth"]!.ready, false);

    // Ready proxy GPT + stored Grok OAuth credentials
    await mkdir(join(root, ".progrok"), { recursive: true });
    await writeFile(
      join(root, ".progrok", "auth.json"),
      JSON.stringify({ accessToken: "grok-tok-1234567890", refreshToken: "grok-ref-1234567890", expiresAt: Date.now() + 60_000 }),
    );
    const readyCtx = {
      oauthTransport: "proxy" as const,
      oauthReadyState: "ready" as const,
      grokAuthHomeDir: root,
      config: { ...config, storage: { ...config.storage, configDir: root } },
    } as never;
    const readySnap = createMediaSessionRuntime(readyCtx).snapshot();
    assert.equal(readySnap["openai-oauth"]!.ready, true);
    assert.equal(readySnap["openai-oauth"]!.state, "ready");
    assert.equal(readySnap["xai-oauth"]!.ready, true);
    assert.equal(readySnap["xai-oauth"]!.state, "ready");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("xai-oauth redacts refreshed bearer tokens after a 401 refresh followed by an error", async () => {
  const root = await mkdtemp(join(tmpdir(), "ima2-xai-refresh-redact-"));
  const INITIAL_TOKEN = "grok-initial-bearer-token-1111111111";
  const REFRESHED_TOKEN = "grok-refreshed-bearer-token-2222222222";
  try {
    const authFile = join(root, ".progrok", "auth.json");
    await mkdir(join(root, ".progrok"), { recursive: true });
    await writeFile(
      authFile,
      JSON.stringify({ accessToken: INITIAL_TOKEN, refreshToken: "grok-ref-1", expiresAt: Date.now() + 3_600_000 }),
    );

    const seenAuth: Array<string | null> = [];
    const baseFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      seenAuth.push(auth);
      if (seenAuth.length === 1) {
        // Simulate refreshed credentials landing on disk before resolveGrokCredential runs forceRefresh.
        await writeFile(
          authFile,
          JSON.stringify({ accessToken: REFRESHED_TOKEN, refreshToken: "grok-ref-2", expiresAt: Date.now() + 3_600_000 }),
        );
        return new Response(JSON.stringify({ error: `expired ${INITIAL_TOKEN}` }), { status: 401 });
      }
      return new Response(
        JSON.stringify({ error: `upstream rejected ${REFRESHED_TOKEN} after ${INITIAL_TOKEN}` }),
        { status: 500 },
      );
    }) as typeof fetch;

    const runtimeCtx = {
      oauthTransport: "proxy" as const,
      oauthReadyState: "ready" as const,
      grokAuthHomeDir: root,
      config: { ...config, storage: { ...config.storage, configDir: root } },
    } as never;
    const sessionRuntime = createMediaSessionRuntime(runtimeCtx, baseFetch);
    const deps = {
      registry: new MediaRegistry([xaiOauth]),
      generatedDir: join(root, "generated"),
      inputsDir: join(root, "inputs"),
      configFile: join(root, "no-config.json"),
      env: {},
      fetch: baseFetch,
      sessionRuntime,
      thumbnails: false,
      sleep: async () => undefined,
    };

    const events: { jobId: string; event: string; data: Record<string, unknown> }[] = [];
    const unsub = subscribe((ev) => events.push({ jobId: ev.jobId, event: ev.event, data: ev.data }));
    try {
      const prepared = await prepareMediaJob(deps, {
        model: "xai/grok-image",
        adapter: "xai-oauth",
        task: "text-to-image",
        prompt: "aurora over mountains",
        inputs: [],
      });
      let caught: Error | undefined;
      try {
        await launchMediaJob(deps, prepared, { requestId: "sess-xai-refresh-fail" }).done;
      } catch (err) {
        caught = err as Error;
      }
      assert.ok(caught, "expected job to fail after replay 500");
      assert.deepEqual(seenAuth, [`Bearer ${INITIAL_TOKEN}`, `Bearer ${REFRESHED_TOKEN}`]);
      assert.equal(caught.message.includes(INITIAL_TOKEN), false, "initial token leaked in error message");
      assert.equal(caught.message.includes(REFRESHED_TOKEN), false, "refreshed token leaked in error message");

      const errEvent = events.find((e) => e.jobId === "sess-xai-refresh-fail" && e.event === "error");
      assert.ok(errEvent, "error SSE event emitted");
      const serialized = JSON.stringify(events);
      assert.equal(serialized.includes(INITIAL_TOKEN), false, "initial token leaked in SSE events");
      assert.equal(serialized.includes(REFRESHED_TOKEN), false, "refreshed token leaked in SSE events");
    } finally {
      unsub();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
