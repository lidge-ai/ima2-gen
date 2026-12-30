import test from "node:test";
import assert from "node:assert/strict";
import { adapter } from "../lib/providers/media/aggregator/lxmone.ts";
import { BUILTIN_MEDIA_ADAPTERS } from "../lib/providers/media/adapters.ts";
import { MediaRegistry, selectMediaRoute } from "../lib/providers/media/registry.ts";
import { MediaKeySnapshot } from "../lib/providers/media/credentials.ts";
import type { MediaAdapterContext, MediaSubmitRequest } from "../lib/providers/media/contract.ts";

const KEY = "sk-lxmone-secret-test-key-0123456789";
const API = "https://lxmone.xyz/v1";
const PNG = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
const MP4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
  body: unknown;
}

function makeFakeFetch(handlers: Array<(url: string, init: RequestInit) => Response | Promise<Response>>) {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init: RequestInit = {}) => {
    const url = String(input);
    const hdrs: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
    calls.push({
      url,
      method: (init.method ?? "GET").toUpperCase(),
      headers: hdrs,
      redirect: init.redirect,
      body: init.body,
    });
    const handler = handlers.shift();
    assert.ok(handler, `unexpected fetch to ${url}`);
    return await handler(url, init);
  };
  return { calls, ctx: { apiKey: KEY, fetch: fetchImpl } satisfies MediaAdapterContext };
}

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function videoReq(overrides: Partial<MediaSubmitRequest> = {}): MediaSubmitRequest {
  return {
    model: "bytedance/seedance-2.6-flash",
    task: "text-to-video",
    prompt: "ocean waves at golden hour",
    inputs: [],
    ...overrides,
  };
}

function imageReq(overrides: Partial<MediaSubmitRequest> = {}): MediaSubmitRequest {
  return {
    model: "bytedance/seedream-5.5",
    task: "text-to-image",
    prompt: "minimal ceramic vase on linen",
    inputs: [],
    ...overrides,
  };
}

test("lxmone catalog exposes verified per-second video and image models with clean URLs", () => {
  assert.equal(adapter.id, "lxmone");
  assert.equal(adapter.label, "lxmone.xyz");
  assert.equal(adapter.route, "aggregator");
  assert.equal(adapter.errorPrefix, "LXMONE");
  assert.deepEqual(adapter.credential.envVars, ["LXMONE_API_KEY"]);
  assert.equal(adapter.credential.configKey, "lxmoneApiKey");
  assert.equal(adapter.credential.consoleUrl, "https://lxmone.xyz/docs/");

  const specs = adapter.listModels();
  const upstreams = specs.map((s) => s.upstreamId);
  assert.deepEqual(upstreams, [
    "seedance-2.6-flash",
    "seedance-2.6",
    "wan3.0-video",
    "kling-4.5-preview",
    "pixverse-v7",
    "happywan",
    "seedream-5.5",
    "nano-banana-3",
    "gpt-image-2.6",
  ]);
  assert.equal(upstreams.some((u) => u.endsWith("-fixed")), false);
  for (const spec of specs) {
    assert.equal(spec.docsUrl, "https://lxmone.xyz/docs/");
    assert.ok(!spec.docsUrl.includes("utm_"));
    for (const p of spec.pricing) {
      assert.equal(p.unit, spec.kind === "video" ? "second" : "image");
      assert.ok(p.usd > 0);
      assert.equal(p.source, "https://lxmone.xyz/api/v1/docs/model-catalog?lang=en");
      assert.ok(!p.source.includes("utm_"));
    }
  }
});

test("lxmone is strictly opt-in and never overrides direct-first routing defaults", () => {
  const registry = new MediaRegistry(BUILTIN_MEDIA_ADAPTERS);
  const noKeys = new MediaKeySnapshot({ env: {}, fileConfig: {} });
  const seedance = registry.getModel("bytedance/seedance-2.6-flash")!;
  assert.equal(seedance.candidates.some((c) => c.adapter.id === "lxmone"), true);
  assert.equal(
    selectMediaRoute(seedance, { modelId: seedance.id, task: "text-to-video", hasKey: (a) => noKeys.hasKey(a) }).ok,
    false,
  );

  // When both direct (byteplus) and lxmone are keyed, default direct-first still picks byteplus.
  const bothKeys = new MediaKeySnapshot({
    env: { ARK_API_KEY: "ark-key-123456", LXMONE_API_KEY: KEY },
    fileConfig: {},
  });
  const directFirst = selectMediaRoute(seedance, {
    modelId: seedance.id,
    task: "text-to-video",
    hasKey: (a) => bothKeys.hasKey(a),
    policy: "direct-first",
  });
  assert.equal(directFirst.ok, true);
  if (directFirst.ok) assert.equal(directFirst.adapter.id, "byteplus");

  // Explicit adapter selection routes to lxmone when keyed.
  const explicit = selectMediaRoute(seedance, {
    modelId: seedance.id,
    adapterId: "lxmone",
    task: "text-to-video",
    hasKey: (a) => bothKeys.hasKey(a),
  });
  assert.equal(explicit.ok, true);
  if (explicit.ok) assert.equal(explicit.adapter.id, "lxmone");
});

test("validateKey probes GET /v1/models with redirect error and redacts secrets", async () => {
  const ok = makeFakeFetch([() => jsonResp({ object: "list", data: [{ id: "seedance-2.6-flash" }] }, 200)]);
  assert.deepEqual(await adapter.validateKey(ok.ctx), { ok: true });
  assert.equal(ok.calls[0]?.url, `${API}/models`);
  assert.equal(ok.calls[0]?.method, "GET");
  assert.equal(ok.calls[0]?.redirect, "error");
  assert.equal(ok.calls[0]?.headers.authorization, `Bearer ${KEY}`);

  const unauth = makeFakeFetch([() => jsonResp({ error: { message: `invalid token ${KEY}` } }, 401)]);
  const bad = await adapter.validateKey(unauth.ctx);
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes(KEY));

  const redir = makeFakeFetch([() => new Response("", { status: 302, headers: { location: "https://evil.test/steal" } })]);
  const blocked = await adapter.validateKey(redir.ctx);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason ?? "", /Redirect/i);

  const emptyObj = makeFakeFetch([() => jsonResp({}, 200)]);
  assert.equal((await adapter.validateKey(emptyObj.ctx)).ok, false);

  assert.equal((await adapter.validateKey({ apiKey: "  ", fetch: ok.ctx.fetch })).ok, false);
});

test("rejects cross-host or insecure baseUrl overrides before touching network", async () => {
  const { ctx, calls } = makeFakeFetch([]);
  for (const badBase of ["http://lxmone.xyz/v1", "https://evil.example/v1", "https://lxmone.xyz/v2", "https://user:pass@lxmone.xyz/v1"]) {
    await assert.rejects(
      () => adapter.submit({ ...ctx, baseUrl: badBase }, videoReq()),
      (err: unknown) => adapter.normalizeError(err).code === "LXMONE_INVALID_BASE_URL",
    );
  }
  assert.equal(calls.length, 0);
});

test("video submit makes a single billable POST /v1/videos with Idempotency-Key and redirect error", async () => {
  const { ctx, calls } = makeFakeFetch([
    () => jsonResp({ id: "vid_task_001", status: "queued" }, 200),
  ]);
  const ref = await adapter.submit(ctx, videoReq({
    durationSec: 5,
    resolution: "720p",
    aspectRatio: "16:9",
  }));
  assert.equal(ref.providerJobId, "vid_task_001");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${API}/videos`);
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.redirect, "error");
  assert.equal(calls[0]?.headers.authorization, `Bearer ${KEY}`);
  assert.match(calls[0]?.headers["idempotency-key"] ?? "", /^[0-9a-f-]{36}$/);
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), {
    model: "seedance-2.6-flash",
    prompt: "ocean waves at golden hour",
    seconds: 5,
    resolution: "720p",
    aspect_ratio: "16:9",
  });

  // Billable POST never retries on 500 or 429 inside submit().
  const fail500 = makeFakeFetch([() => jsonResp({ error: { message: `upstream failure ${KEY}` } }, 500)]);
  await assert.rejects(() => adapter.submit(fail500.ctx, videoReq()), (err: unknown) => {
    const e = adapter.normalizeError(err);
    assert.equal(e.category, "upstream");
    assert.equal(e.status, 500);
    assert.ok(!e.message.includes(KEY));
    return true;
  });
  assert.equal(fail500.calls.length, 1);
});

test("video poll handles 429 Retry-After and 409 backoff without throwing", async () => {
  const { ctx, calls } = makeFakeFetch([
    () => jsonResp({ error: { message: "slow down" } }, 429, { "retry-after": "12" }),
    () => jsonResp({ error: { message: "slow down date" } }, 429, { "retry-after": new Date(Date.now() + 8_000).toUTCString() }),
    () => jsonResp({ error: { message: "conflict" } }, 409),
    () => jsonResp({ id: "vid_1", status: "in_progress", progress: 45 }, 200),
    () => jsonResp({ id: "vid_1", status: "completed", video_url: "https://cdn.example.com/out.mp4" }, 200),
  ]);
  const job = { providerJobId: "vid_1", resume: { kind: "video" } };

  const r429 = await adapter.poll(ctx, job);
  assert.equal(r429.status, "running");
  if (r429.status === "running") assert.equal(r429.pollAfterMs, 12_000);

  const r429Date = await adapter.poll(ctx, job);
  assert.equal(r429Date.status, "running");
  if (r429Date.status === "running") assert.ok((r429Date.pollAfterMs ?? 0) >= 5_000 && (r429Date.pollAfterMs ?? 0) <= 10_000);

  const r409 = await adapter.poll(ctx, job);
  assert.equal(r409.status, "running");
  if (r409.status === "running") assert.equal(r409.pollAfterMs, 5_000);

  const prog = await adapter.poll(ctx, job);
  assert.deepEqual(prog, { status: "running", pollAfterMs: 5_000, progress: 0.45 });

  const done = await adapter.poll(ctx, job);
  assert.equal(done.status, "succeeded");
  if (done.status === "succeeded") {
    assert.equal(done.outputs[0]?.url, "https://cdn.example.com/out.mp4");
    assert.equal(done.outputs[0]?.downloadHeaders, undefined);
    assert.equal(done.outputs[0]?.downloadPolicy?.enforceSsrf, true);
  }
  assert.equal(calls.every((c) => c.redirect === "error"), true);
});

test("video poll halts cleanly on all terminal failure and cancellation states with redaction", async () => {
  for (const canceledState of ["cancelled", "canceled"]) {
    const { ctx } = makeFakeFetch([() => jsonResp({ id: "v1", status: canceledState })]);
    assert.deepEqual(await adapter.poll(ctx, { providerJobId: "v1" }), { status: "canceled" });
  }
  const cases: Array<[string, string]> = [
    ["failed", "upstream"],
    ["unverified", "upstream"],
    ["expired", "not-found"],
    ["rejected", "moderation"],
    ["unexpected_state", "unknown"],
  ];
  for (const [status, category] of cases) {
    const { ctx } = makeFakeFetch([
      () => jsonResp({ id: "v1", status, error: { message: `job ${status} for ${KEY}` } }),
    ]);
    const state = await adapter.poll(ctx, { providerJobId: "v1" });
    assert.equal(state.status, "failed", status);
    if (state.status === "failed") {
      assert.equal(state.error.category, category);
      assert.equal(state.error.retryable, false);
      assert.ok(!JSON.stringify(state).includes(KEY));
    }
  }
});

test("video /content fallback uses manual redirects, strips Authorization on CDN hops, and validates MP4", async () => {
  const { ctx, calls } = makeFakeFetch([
    () => jsonResp({ id: "vid_cdn", status: "completed" }, 200),
    () => new Response("", { status: 302, headers: { location: "https://cdn.media.example/video.mp4?sig=abc" } }),
    () => new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } }),
  ]);
  const done = await adapter.poll(ctx, { providerJobId: "vid_cdn" });
  assert.equal(done.status, "succeeded");
  if (done.status === "succeeded") {
    assert.equal(done.outputs[0]?.mimeType, "video/mp4");
    assert.deepEqual(done.outputs[0]?.bytes, MP4);
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[1]?.url, `${API}/videos/vid_cdn/content`);
  assert.equal(calls[1]?.redirect, "manual");
  assert.equal(calls[1]?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(calls[2]?.url, "https://cdn.media.example/video.mp4?sig=abc");
  assert.equal(calls[2]?.redirect, "manual");
  assert.equal(calls[2]?.headers.authorization, undefined);

  // Relative /v1/videos/{id}/content and absolute https://lxmone.xyz/v1/videos/{id}/content
  // route through the authenticated /content fallback, while metadata.direct_url returns directly.
  for (const contentUrl of ["/v1/videos/vid_rel/content", "https://lxmone.xyz/v1/videos/vid_rel/content"]) {
    const rel = makeFakeFetch([
      () => jsonResp({ id: "vid_rel", status: "completed", url: contentUrl }, 200),
      () => new Response("", { status: 302, headers: { location: "https://cdn.media.example/rel.mp4" } }),
      () => new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } }),
    ]);
    const res = await adapter.poll(rel.ctx, { providerJobId: "vid_rel" });
    assert.equal(res.status, "succeeded");
    if (res.status === "succeeded") assert.deepEqual(res.outputs[0]?.bytes, MP4);
    assert.equal(rel.calls[1]?.url, `${API}/videos/vid_rel/content`);
    assert.equal(rel.calls[1]?.redirect, "manual");
    assert.equal(rel.calls[1]?.headers.authorization, `Bearer ${KEY}`);
    assert.equal(rel.calls[2]?.headers.authorization, undefined);
  }

  const metaDirect = makeFakeFetch([
    () => jsonResp({ id: "vid_meta_direct", status: "completed", metadata: { direct_url: "https://cdn.media.example/direct.mp4" } }, 200),
  ]);
  const directRes = await adapter.poll(metaDirect.ctx, { providerJobId: "vid_meta_direct" });
  assert.equal(directRes.status, "succeeded");
  if (directRes.status === "succeeded") {
    assert.equal(directRes.outputs[0]?.url, "https://cdn.media.example/direct.mp4");
    assert.equal(directRes.outputs[0]?.downloadHeaders, undefined);
    assert.equal(directRes.outputs[0]?.downloadPolicy?.enforceSsrf, true);
  }
});

test("video /content fallback rejects non-HTTPS redirects, metadata IPs, and invalid MP4 payloads", async () => {
  const httpRedirect = makeFakeFetch([
    () => jsonResp({ id: "vid_bad", status: "completed" }),
    () => new Response("", { status: 302, headers: { location: "http://cdn.example.com/v.mp4" } }),
  ]);
  await assert.rejects(
    () => adapter.poll(httpRedirect.ctx, { providerJobId: "vid_bad" }),
    (err: unknown) => adapter.normalizeError(err).code === "LXMONE_UNSAFE_URL",
  );

  const metaRedirect = makeFakeFetch([
    () => jsonResp({ id: "vid_meta", status: "completed" }),
    () => new Response("", { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data" } }),
  ]);
  await assert.rejects(
    () => adapter.poll(metaRedirect.ctx, { providerJobId: "vid_meta" }),
    (err: unknown) => adapter.normalizeError(err).code === "LXMONE_UNSAFE_URL",
  );

  const badBytes = makeFakeFetch([
    () => jsonResp({ id: "vid_not_mp4", status: "completed" }),
    () => new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), {
      status: 200,
      headers: { "content-type": "video/mp4" },
    }),
  ]);
  await assert.rejects(
    () => adapter.poll(badBytes.ctx, { providerJobId: "vid_not_mp4" }),
    (err: unknown) => adapter.normalizeError(err).code === "LXMONE_INVALID_VIDEO",
  );

  // /content 409 backoff returns running without throwing; direct 200 MP4 succeeds.
  const directContent = makeFakeFetch([
    () => jsonResp({ id: "vid_direct", status: "completed" }),
    () => jsonResp({ error: { message: "still finalizing" } }, 409),
    () => jsonResp({ id: "vid_direct", status: "completed" }),
    () => new Response(MP4, { status: 200, headers: { "content-type": "video/mp4" } }),
  ]);
  const backoff = await adapter.poll(directContent.ctx, { providerJobId: "vid_direct" });
  assert.equal(backoff.status, "running");
  const ready = await adapter.poll(directContent.ctx, { providerJobId: "vid_direct" });
  assert.equal(ready.status, "succeeded");
  if (ready.status === "succeeded") assert.deepEqual(ready.outputs[0]?.bytes, MP4);
});

test("image generations and edits work over /v1/images/generations and /v1/images/edits", async () => {
  const { ctx, calls } = makeFakeFetch([
    () => jsonResp({ data: [{ b64_json: Buffer.from(PNG).toString("base64") }, { url: "https://cdn.example.com/img.png" }] }),
    () => jsonResp({ data: [{ b64_json: Buffer.from(PNG).toString("base64") }] }),
  ]);

  const genRef = await adapter.submit(ctx, imageReq({ resolution: "2K", aspectRatio: "16:9", count: 2 }));
  assert.equal(calls[0]?.url, `${API}/images/generations`);
  assert.equal(calls[0]?.redirect, "error");
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), {
    model: "seedream-5.5",
    prompt: "minimal ceramic vase on linen",
    size: "2K",
    aspect_ratio: "16:9",
    n: 2,
  });
  const genState = await adapter.poll(ctx, genRef);
  assert.equal(genState.status, "succeeded");
  if (genState.status === "succeeded") {
    assert.equal(genState.outputs.length, 2);
    assert.ok(genState.outputs[0]?.bytes);
    assert.equal(genState.outputs[1]?.url, "https://cdn.example.com/img.png");
    assert.equal(genState.outputs[1]?.downloadPolicy?.enforceSsrf, true);
  }

  const editRef = await adapter.submit(ctx, imageReq({
    model: "openai/gpt-image-2.6",
    task: "image-to-image",
    inputs: [
      { role: "source-image", bytes: PNG, mimeType: "image/png" },
      { role: "mask", bytes: PNG, mimeType: "image/png" },
    ],
  }));
  assert.equal(calls[1]?.url, `${API}/images/edits`);
  assert.equal(calls[1]?.redirect, "error");
  assert.ok(calls[1]?.body instanceof FormData);
  const editState = await adapter.poll(ctx, editRef);
  assert.equal(editState.status, "succeeded");
});

test("rejects unsupported options, invalid parameters, non-HTTPS URLs, and bad job IDs before fetching", async () => {
  const { ctx, calls } = makeFakeFetch([]);
  const badRequests: MediaSubmitRequest[] = [
    videoReq({ model: "alibaba/unknown-flat-rate" }),
    videoReq({ durationSec: 99 }),
    videoReq({ audio: true }),
    videoReq({ vendorOptions: { extra: 1 } }),
    videoReq({ prompt: "   " }),
    videoReq({
      model: "kling/kling-4.5-preview",
      task: "image-to-video",
      inputs: [{ role: "first-frame", bytes: PNG, mimeType: "image/png" }],
    }),
    videoReq({
      model: "bytedance/seedance-2.6",
      task: "image-to-video",
      inputs: [{ role: "first-frame", url: "https://cdn.example.com/a.png", mimeType: "image/png" }],
    }),
    imageReq({
      task: "image-to-image",
      inputs: [
        { role: "source-image", bytes: PNG, mimeType: "image/png" },
        { role: "mask", bytes: PNG, mimeType: "image/png" },
      ],
    }),
  ];
  for (const req of badRequests) {
    await assert.rejects(() => adapter.submit(ctx, req));
  }
  await assert.rejects(() => adapter.poll(ctx, { providerJobId: "../other" }));
  assert.equal(calls.length, 0);
});
