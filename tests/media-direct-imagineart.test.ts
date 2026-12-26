import test from "node:test";
import assert from "node:assert/strict";
import { adapter } from "../lib/providers/media/direct/imagineart.ts";
import type { MediaAdapterContext, MediaSubmitRequest } from "../lib/providers/media/contract.ts";

const KEY = "secret_imagineart_test_key";
const request = (overrides: Partial<MediaSubmitRequest> = {}): MediaSubmitRequest => ({
  model: "imagineart/imagineart-2.0", task: "text-to-image", prompt: "a cat", inputs: [], ...overrides,
});
function fake(responses: { status?: number; body: unknown }[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    const item = responses.shift();
    assert.ok(item);
    return new Response(JSON.stringify(item.body), { status: item.status ?? 200 });
  };
  return { calls, ctx: { apiKey: KEY, fetch: fetcher } satisfies MediaAdapterContext };
}

test("submit posts the documented body with bearer auth and returns the generation id", async () => {
  const { ctx, calls } = fake([{ status: 202, body: { status: "success", data: { id: "gen_1", status: "pending" } } }]);
  const job = await adapter.submit(ctx, request({ aspectRatio: "16:9" }));
  assert.equal(job.providerJobId, "gen_1");
  assert.equal(calls[0]?.url, "https://api.imagine.art/v1/image/generate");
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal((calls[0]?.init.headers as Record<string, string>)["authorization"], `Bearer ${KEY}`);
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    model: "imagineart-2.0",
    input: { prompt: "a cat", aspect_ratio: "16:9" },
  });
});

test("poll maps pending, processing, completed and failed states", async () => {
  const { ctx, calls } = fake([
    { body: { status: "success", data: { id: "gen_1", status: "pending" } } },
    { body: { status: "success", data: { id: "gen_1", status: "processing" } } },
    { body: { status: "success", data: { id: "gen_1", status: "completed", images: [{ url: "https://cdn.imagine.art/a.png" }] } } },
    { body: { status: "success", data: { id: "gen_1", status: "failed", error: `bad ${KEY}` } } },
    { body: { status: "success", data: { id: "gen_1", status: "mystery" } } },
  ]);
  const job = { providerJobId: "gen_1" };
  assert.equal((await adapter.poll(ctx, job)).status, "running");
  assert.equal((await adapter.poll(ctx, job)).status, "running");
  const ready = await adapter.poll(ctx, job);
  assert.equal(ready.status, "succeeded");
  if (ready.status === "succeeded") assert.equal(ready.outputs[0]?.url, "https://cdn.imagine.art/a.png");
  if (ready.status === "succeeded") {
    assert.equal(ready.outputs[0]?.downloadPolicy?.enforceSsrf, true);
    assert.equal(ready.outputs[0]?.expiresAt, undefined);
  }
  for (const expected of ["IMAGINEART_GENERATION_FAILED", "IMAGINEART_UNEXPECTED_STATUS"]) {
    const result = await adapter.poll(ctx, job);
    assert.equal(result.status, "failed");
    if (result.status === "failed") {
      assert.equal(result.error.code, expected);
      assert.ok(!JSON.stringify(result).includes(KEY));
    }
  }
  assert.equal(calls[0]?.url, "https://api.imagine.art/v1/generations/gen_1/status");
  assert.equal(calls[0]?.init.method, "GET");
});

test("rejects unsupported fields, inputs and options without fetching", async () => {
  const { ctx, calls } = fake([]);
  for (const req of [
    request({ vendorOptions: { surprise: true } }),
    request({ aspectRatio: "7:5" }),
    request({ count: 2 }),
    request({ seed: 4 }),
    request({ inputs: [{ role: "source-image", url: "https://cdn.example/a.png", mimeType: "image/png" }] }),
    request({ prompt: "  " }),
  ]) {
    await assert.rejects(adapter.submit(ctx, req));
  }
  assert.equal(calls.length, 0);
});

test("HTTP errors classify and redact; 422 is moderation; key validation is a free read", async () => {
  for (const [status, category] of [[401, "auth"], [402, "quota"], [429, "rate-limit"], [422, "moderation"]] as const) {
    const { ctx } = fake([{ status, body: { status: "error", code: 1000, message: KEY } }]);
    await assert.rejects(adapter.submit(ctx, request()), (err: unknown) => {
      const e = adapter.normalizeError(err);
      assert.equal(e.category, category);
      assert.ok(!e.message.includes(KEY));
      return true;
    });
  }
  const { ctx, calls } = fake([{ body: { status: "success", data: { credits: 100 } } }]);
  assert.deepEqual(await adapter.validateKey(ctx), { ok: true });
  assert.equal(calls[0]?.url, "https://api.imagine.art/v1/usage/balance");
  assert.equal(calls[0]?.init.method, "GET");
});

test("the catalog lists imagineart-2.0 as a direct text-to-image route", () => {
  assert.equal(adapter.id, "imagineart");
  assert.equal(adapter.route, "direct");
  assert.deepEqual(adapter.credential.envVars, ["IMAGINE_API_KEY"]);
  const models = adapter.listModels();
  assert.equal(models.length, 1);
  assert.equal(models[0]?.id, "imagineart/imagineart-2.0");
  assert.deepEqual(models[0]?.tasks, ["text-to-image"]);
});

test("balance requires a successful envelope and never generates", async () => {
  for (const body of [null, {}, { status: "error", message: KEY }, { status: "success", data: null }]) {
    const { ctx, calls } = fake([{ body }]);
    const verdict = await adapter.validateKey(ctx);
    assert.equal(verdict.ok, false);
    assert.ok(!JSON.stringify(verdict).includes(KEY));
    assert.equal(calls[0]?.init.redirect, "error");
    assert.equal(calls[0]?.init.method, "GET");
  }
});

test("poll rejects mismatched jobs, credential echoes and unusable output URLs", async () => {
  for (const data of [
    { id: "other", status: "processing" }, { id: "gen", status: KEY },
    ...["http://example.org/out", "https://u:p@example.org/out", "https://example.org/" + KEY].map(
      url => ({ id: "gen", status: "completed", images: [{ url }] })),
  ]) {
    const { ctx } = fake([{ body: { status: "success", data } }]);
    const state = await adapter.poll(ctx, { providerJobId: "gen" });
    assert.equal(state.status, "failed");
    assert.ok(!JSON.stringify(state).includes(KEY));
  }
});

test("refuse invalid IDs, oversized prompts and missing credentials before network", async () => {
  const { ctx, calls } = fake([]);
  await assert.rejects(adapter.poll(ctx, { providerJobId: "../other" }));
  await assert.rejects(adapter.submit(ctx, request({ prompt: "a".repeat(2001) })));
  await assert.rejects(adapter.submit({ ...ctx, apiKey: "" }, request()));
  assert.equal(calls.length, 0);
});
