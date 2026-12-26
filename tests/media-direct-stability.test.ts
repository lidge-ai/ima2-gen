import test from "node:test";
import assert from "node:assert/strict";
import { adapter, STABILITY_IMAGE_SUNSET } from "../lib/providers/media/direct/stability.ts";
import type { MediaAdapterContext, MediaSubmitRequest } from "../lib/providers/media/contract.ts";

const KEY = "stability_secret_key_123";
const req = (p: Partial<MediaSubmitRequest> = {}): MediaSubmitRequest => ({ model: "stability/stable-audio-3", task: "text-to-audio", prompt: "a cinematic score", durationSec: 30, inputs: [], ...p });

function fake(responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const response = responses.shift();
    assert.ok(response, `unexpected fetch ${String(url)}`);
    return response;
  }) as typeof fetch;
  return { calls, ctx: { apiKey: KEY, fetch: fetcher } satisfies MediaAdapterContext };
}

const bytes = (type: string, finish = "SUCCESS") =>
  new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": type, "finish-reason": finish } });
const accept = (init: RequestInit) => (init.headers as Record<string, string>)["accept"];

test("retired image APIs are removed from the executable catalog", async () => {
  assert.equal(adapter.listModels().some((model) => model.kind === "image"), false);
  const f = fake([]);
  for (const id of ["stable-image-core", "stable-image-ultra", "sd3.5-large", "upscale-fast", "upscale-creative"]) {
    await assert.rejects(() => adapter.submit(f.ctx, req({ model: "stability/" + id, task: "image-to-image",
      inputs: [{ role: "source-image", url: "https://cdn.example/in.png", mimeType: "image/png" }] })), /Unknown model/);
  }
  assert.equal(f.calls.length, 0);
});

test("Stable Audio 3 submits asynchronously and polls audio bytes", async () => {
  const f = fake([Response.json({ id: "def" }, { status: 202 }), bytes("audio/mpeg")]);
  const b = await adapter.submit(f.ctx, req());
  assert.equal(f.calls[0]!.url, "https://api.stability.ai/v2beta/audio/stable-audio/text-to-audio");
  assert.equal((f.calls[0]!.init.body as FormData).get("duration"), "30");
  const audio = await adapter.poll(f.ctx, b);
  assert.equal(f.calls[1]!.url, "https://api.stability.ai/v2beta/audio/results/def");
  assert.equal(audio.status === "succeeded" && audio.outputs[0]?.kind, "audio");
});

test("Stable Audio 2.5 is synchronous and asks for audio bytes", async () => {
  const f = fake([bytes("audio/wav")]);
  const job = await adapter.submit(f.ctx, req({ model: "stability/stable-audio-2.5", vendorOptions: { output_format: "wav" } }));
  assert.equal(f.calls[0]!.url, "https://api.stability.ai/v2beta/audio/stable-audio-2/text-to-audio");
  assert.equal(accept(f.calls[0]!.init), "audio/*");
  const state = await adapter.poll(f.ctx, job);
  assert.equal(state.status === "succeeded" && state.outputs[0]?.mimeType, "audio/wav");
});

test("invalid requests and retired image models are refused before any upstream call", async () => {
  const f = fake([]);
  for (const [p, code] of [
    [{ vendorOptions: { surprise: true } }, "STABILITY_UNKNOWN_OPTION"],
    [{ durationSec: 0 }, "STABILITY_UNSUPPORTED_PARAM"],
    [{ model: "stability/stable-image-core", task: "text-to-image" }, "STABILITY_UNKNOWN_MODEL"],
  ] as Array<[Partial<MediaSubmitRequest>, string]>) {
    await assert.rejects(() => adapter.submit(f.ctx, req(p)), (e) => adapter.normalizeError(e).code === code);
  }
  assert.equal(f.calls.length, 0);
});

test("moderation, credit and malformed results are reported without the key", async () => {
  const f = fake([
    Response.json({ errors: [`echo ${KEY}`] }, { status: 403 }),
    Response.json({ errors: [`echo ${KEY}`] }, { status: 402 }),
    bytes("audio/wav", "CONTENT_FILTERED"),
    Response.json({ image: "AQID" }),
  ]);
  for (const [category, code] of [["moderation", "STABILITY_MODERATED"], ["quota", "STABILITY_INSUFFICIENT_CREDIT"], ["moderation", "STABILITY_MODERATED"], ["upstream", "STABILITY_BAD_RESPONSE"]]) {
    await assert.rejects(() => adapter.submit(f.ctx, req({ model: "stability/stable-audio-2.5" })), (e) => {
      const error = adapter.normalizeError(e);
      assert.equal(error.category, category);
      assert.equal(error.code, code);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  }
});

test("polling fails closed on unknown HTTP status and bad job references; validateKey redacts", async () => {
  const weird = fake([new Response(null, { status: 204 })]);
  const unexpected = await adapter.poll(weird.ctx, { providerJobId: "x", resume: { kind: "image" } });
  assert.equal(unexpected.status === "failed" && unexpected.error.code, "STABILITY_UNEXPECTED_STATUS");
  await assert.rejects(() => adapter.poll(weird.ctx, { providerJobId: "..", resume: { kind: "image" } }),
    (error) => adapter.normalizeError(error).code === "STABILITY_BAD_JOB_REF");
  const f = fake([Response.json({ errors: [KEY] }, { status: 401 })]);
  const result = await adapter.validateKey(f.ctx);
  assert.equal(f.calls[0]!.url, "https://api.stability.ai/v1/user/balance");
  assert.equal(result.ok, false);
  assert.ok(!result.reason?.includes(KEY));
});

test("network failures stay retryable", async () => {
  const f = { ctx: { apiKey: KEY, fetch: (async () => { throw new TypeError(`fetch failed ${KEY}`); }) as typeof fetch } };
  await assert.rejects(() => adapter.submit(f.ctx, req()), (e) => {
    const error = adapter.normalizeError(e);
    return error.code === "STABILITY_NETWORK" && error.retryable && !error.message.includes(KEY);
  });
});

test("catalog prices are sourced and the image sunset is exported", () => {
  assert.equal(STABILITY_IMAGE_SUNSET, "2026-12-10");
  assert.equal(adapter.listModels().length, 2);
  for (const model of adapter.listModels()) {
    assert.ok(model.pricing.length > 0, model.id);
    for (const price of model.pricing) {
      assert.equal(price.source, "https://docs.stability.ai/pricing.md");
      assert.equal(price.checkedAt, "2026-12-26");
    }
  }
  assert.deepEqual(adapter.listModels().find((m) => m.id === "stability/stable-audio-3")?.pricing.map((p) => [p.unit, p.usd]), [["request", 0.08]]);
});
