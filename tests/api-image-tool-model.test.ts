import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { executionTestProcess } from "./_executionTestProcess.ts";
import { openRouteHarness, responsesSse, type RouteHarness } from "./_executionRouteHarness.ts";
import { imagesJson, plannerSse } from "./_oauthNativeFixture.ts";

const BASE = { prompt: "Image tool selection fixture", model: "gpt-6.1-terra", quality: "high",
  size: "1024x1024", webSearchEnabled: false, sizeNudge: false };
const MODELS = ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst"];
const SURFACES = ["classic", "edit", "node", "multimode"] as const;

if (executionTestProcess(import.meta.url)) describe("API image tool model contract", { concurrency: false }, () => {
  let harness: RouteHarness;
  let source: string;
  before(async () => {
    harness = await openRouteHarness();
    source = (await sharp({ create: { width: 8, height: 8, channels: 3, background: "#456789" } })
      .png().toBuffer()).toString("base64");
  });
  after(async () => { await harness?.close(); });
  const success = () => responsesSse([
    { type: "response.output_item.done", item: { type: "image_generation_call", result: source } },
    { type: "response.completed", response: {} },
  ]);
  const IMAGES_API = "https://api.openai.com/v1/images/";
  const isImagesApi = (call: { url: string }) => call.url.startsWith(IMAGES_API);
  // 2.6 tool models go to the Image API by default; everything else stays on Responses.
  const apiSuccess = (call: { url: string }) => (isImagesApi(call) ? imagesJson(source) : success());
  const is26 = (model: string) => model.startsWith("gpt-image-2.6-");
  // GPT OAuth plans with GPT-6 on /v1/responses and renders with gpt-image-2 on /v1/images/*.
  const oauthSuccess = (call: { url: string }) => (
    call.url.endsWith("/v1/responses") ? plannerSse(["fixture plan"]) : imagesJson(source)
  );
  const renderFields = async (call: { url: string; headers: Headers; body: string }) => {
    if (call.url.endsWith("/v1/images/generations")) return JSON.parse(call.body) as Record<string, unknown>;
    const form = await new Request(call.url, { method: "POST", headers: call.headers, body: call.body }).formData();
    const fields: Record<string, unknown> = {};
    form.forEach((value, key) => { if (key !== "image") fields[key] = value; });
    return fields;
  };

  for (const surface of SURFACES) for (const [index, imageToolModel] of MODELS.entries()) {
    it(`${surface} serializes ${imageToolModel} without replacing the reasoning model`, async () => {
      const quality = index % 2 === 0 ? "xhigh" : "max";
      await harness.run(surface, { upstream: apiSuccess }, async (f) => {
        const response = await f.post({ ...BASE, provider: "api", imageToolModel, quality,
          ...(surface === "edit" ? { image: source } : {}),
          ...(surface === "multimode" ? { async: true, maxImages: 1 } : {}) });
        assert.equal(response.status, surface === "multimode" ? 202 : 200);
        const result = surface === "multimode" ? (await f.waitTerminal()).data : await response.json();
        await f.waitSettled();
        assert.equal(f.calls.length, 1);
        const body = JSON.parse(f.calls[0]!.body);
        if (is26(imageToolModel)) {
          const kind = surface === "edit" ? "edits" : "generations";
          assert.equal(f.calls[0]!.url, `${IMAGES_API}${kind}`);
          assert.equal(f.calls[0]!.headers.get("authorization")?.startsWith("Bearer "), true);
          const { prompt, safety_identifier: safetyIdentifier, images, ...fields } = body;
          assert.equal(typeof prompt, "string");
          assert.match(safetyIdentifier, /^[0-9a-f]{64}$/);
          assert.deepEqual(fields, { model: imageToolModel, quality, size: "1024x1024", moderation: "low" });
          if (kind === "edits") assert.match(images[0].image_url, /^data:image\/png;base64,/);
          else assert.equal(images, undefined);
        } else {
          assert.equal(f.calls[0]!.url, "https://api.openai.com/v1/responses");
          assert.equal(body.model, "gpt-6.1-terra");
          assert.deepEqual(body.tools, [{ type: "image_generation", model: imageToolModel,
            quality, size: "1024x1024", moderation: "low" }]);
        }
        assert.equal(result.imageToolModel, imageToolModel);
        const image = surface === "multimode" ? f.events.find((event) => event.event === "image")!.data : result;
        const saved = JSON.parse(await readFile(join(f.generatedDir, `${image.filename}.json`), "utf8"));
        assert.equal(saved.imageToolModel, imageToolModel);
        assert.equal(saved.quality, quality);
        assert.equal(saved.model, "gpt-6.1-terra");
        const { readEmbeddedImageMetadataFromFile } = await import("../lib/imageMetadataStore.ts");
        const embedded = await readEmbeddedImageMetadataFromFile(join(f.generatedDir, image.filename));
        // Edit preserves the upstream bytes and records metadata in its sidecar.
        if (surface === "edit") assert.equal(embedded.metadata, null);
        else {
          assert.equal(embedded.metadata!.imageToolModel, imageToolModel);
          assert.equal(embedded.metadata!.quality, quality);
        }
        const { listHistoryRows } = await import("../lib/historyList.ts");
        const history = await listHistoryRows(f.generatedDir);
        assert.equal(history[0]!.imageToolModel, imageToolModel);
      });
    });
  }

  for (const surface of SURFACES) {
    it(`${surface} sends complexity only with a 2.6 image model and records it`, async () => {
      for (const [imageToolModel, expected] of [["gpt-image-2.6-flare", "low"], ["gpt-image-2.5-flare", undefined]] as const) {
        await harness.run(surface, { upstream: apiSuccess }, async (f) => {
          const response = await f.post({ ...BASE, provider: "api", imageToolModel, complexity: "low",
            ...(surface === "edit" ? { image: source } : {}),
            ...(surface === "multimode" ? { async: true, maxImages: 1 } : {}) });
          assert.equal(response.status, surface === "multimode" ? 202 : 200);
          const result = surface === "multimode" ? (await f.waitTerminal()).data : await response.json();
          await f.waitSettled();
          assert.equal(f.calls.length, 1);
          const body = JSON.parse(f.calls[0]!.body);
          const fields = isImagesApi(f.calls[0]!) ? body : body.tools[0];
          assert.equal(fields.complexity, expected);
          assert.equal("input_fidelity" in fields, false);
          assert.equal(result.complexity, expected);
          const image = surface === "multimode" ? f.events.find((event) => event.event === "image")!.data : result;
          const saved = JSON.parse(await readFile(join(f.generatedDir, `${image.filename}.json`), "utf8"));
          assert.equal(saved.complexity, expected);
        });
      }
    });

    it(`${surface} rejects an invalid complexity before upstream`, async () => {
      await harness.run(surface, { upstream: () => { throw new Error("Unexpected upstream"); } }, async (f) => {
        for (const complexity of ["extreme", 3, {}]) {
          const response = await f.post({ ...BASE, provider: "api", imageToolModel: "gpt-image-2.6-sunburst", complexity,
            ...(surface === "multimode" ? { async: true } : {}),
            ...(surface === "edit" ? { image: source } : {}) });
          assert.equal(response.status, 400);
          const result = await response.json();
          assert.equal(result.code ?? result.error?.code, "INVALID_IMAGE_COMPLEXITY");
        }
        await f.waitSettled();
        assert.equal(f.calls.length, 0);
      });
    });
  }

  it("IMA2_API_IMAGE_TRANSPORT=responses keeps 2.6 on the Responses tool; =images moves 2.5 to the Image API", async () => {
    for (const [transport, imageToolModel, images] of [["responses", "gpt-image-2.6-sunburst", false], ["images", "gpt-image-2.5-flare", true]] as const) {
      await harness.run("classic", { upstream: apiSuccess }, async (f) => {
        const apiProvider = f.ctx.config.apiProvider as { imageTransport?: string };
        const previous = apiProvider.imageTransport;
        apiProvider.imageTransport = transport;
        try {
          const response = await f.post({ ...BASE, provider: "api", imageToolModel, complexity: "medium" });
          assert.equal(response.status, 200);
          await f.waitSettled();
        } finally {
          apiProvider.imageTransport = previous;
        }
        assert.equal(isImagesApi(f.calls[0]!), images);
        const body = JSON.parse(f.calls[0]!.body);
        if (images) assert.equal(body.complexity, undefined); // 2.5 never takes complexity
        else assert.equal(body.tools[0].complexity, "medium");
      });
    }
  });

  it("multimode asks the Image API for n images and saves each", async () => {
    await harness.run("multimode", { upstream: () => new Response(JSON.stringify({ data: [{ b64_json: source }, { b64_json: source }] }),
      { status: 200, headers: { "content-type": "application/json" } }) }, async (f) => {
      const response = await f.post({ ...BASE, provider: "api", imageToolModel: "gpt-image-2.6-flare", async: true, maxImages: 2 });
      assert.equal(response.status, 202);
      await f.waitTerminal();
      await f.waitSettled();
      assert.equal(JSON.parse(f.calls[0]!.body).n, 2);
      assert.equal(f.events.filter((event) => event.event === "image").length, 2);
    });
  });

  it("an org/project gate on a 2.6 field surfaces IMAGE_FEATURE_NOT_ENABLED", async () => {
    const gated = () => new Response(JSON.stringify({ error: {
      message: "Complexity is not enabled for this organization.", type: "invalid_request_error", param: "complexity", code: null } }),
    { status: 400, headers: { "content-type": "application/json" } });
    await harness.run("classic", { upstream: gated }, async (f) => {
      const response = await f.post({ ...BASE, provider: "api", imageToolModel: "gpt-image-2.6-flare", complexity: "low" });
      const result = await response.json();
      await f.waitSettled();
      assert.equal(response.status, 400);
      assert.equal(result.code ?? result.error?.code, "IMAGE_FEATURE_NOT_ENABLED");
      assert.match(JSON.stringify(result), /has not enabled the complexity setting/);
      assert.equal(f.calls.length, 1); // a gate is not retried
    });
  });

  for (const [transport, rejection, expected] of [
    ["auto", "user", "INVALID_REQUEST"],
    ["responses", "user", "INVALID_REQUEST"],
    ["responses", "stream", "INVALID_REQUEST"],
    ["responses", "json", "INVALID_REQUEST"],
    ["responses", "event", "INVALID_REQUEST"],
    ["auto", "moderation", "SAFETY_REFUSAL"],
    ["responses", "gate", "IMAGE_FEATURE_NOT_ENABLED"],
  ] as const) {
    it(`handles a 2.6 ${rejection} rejection on ${transport} without replay or provider prose`, async () => {
      const error = {
        message: rejection === "gate" ? "Complexity is not enabled for this project. Private text" : "Private text",
        type: rejection === "gate" ? "invalid_request_error" : "image_generation_user_error",
        code: rejection === "moderation" ? "moderation_blocked" : null,
        param: transport === "responses" ? "tools[0].complexity" : "complexity",
      };
      const upstream = () => {
        if (rejection === "stream") return responsesSse([{ type: "response.failed", response: { error } }]);
        if (rejection === "event") return responsesSse([{ type: "error", code: error.type, param: error.param }]);
        return Response.json({ error }, { status: rejection === "json" ? 200 : 400 });
      };
      await harness.run("classic", { upstream }, async (f) => {
        const cfg = f.ctx.config.apiProvider as { imageTransport: string };
        const previous = cfg.imageTransport;
        cfg.imageTransport = transport;
        try {
          const response = await f.post({ ...BASE, provider: "api", imageToolModel: "gpt-image-2.6-flare",
            quality: "low", complexity: "low" });
          const result = await response.json();
          await f.waitSettled();
          assert.equal(f.calls.length, 1);
          assert.equal(f.calls[0]!.url, transport === "auto" ? IMAGES_API + "generations" : "https://api.openai.com/v1/responses");
          const body = JSON.parse(f.calls[0]!.body);
          const image = transport === "auto" ? body : body.tools[0];
          assert.equal(image.complexity, "low");
          assert.equal(image.model, "gpt-image-2.6-flare");
          assert.equal(response.status, rejection === "moderation" ? 422 : 400);
          assert.equal(result.code ?? result.error?.code, expected);
          if (expected === "INVALID_REQUEST") assert.match(JSON.stringify(result), /complexity/);
          assert.doesNotMatch(JSON.stringify(result), /Private text/);
        } finally {
          cfg.imageTransport = previous;
        }
      });
    });
  }

  it("API requests carry a stable hashed safety_identifier; OAuth requests do not", async () => {
    await harness.run("classic", { upstream: (call) => (new URL(call.url).host === "api.openai.com" ? success() : oauthSuccess(call)) }, async (f) => {
      for (const provider of ["api", "api", "oauth"] as const) {
        const response = await f.post({ ...BASE, provider });
        assert.equal(response.status, 200);
        await f.waitSettled();
      }
      const apiBodies = f.calls.filter((call) => new URL(call.url).host === "api.openai.com").map((call) => JSON.parse(call.body));
      assert.equal(apiBodies.length, 2);
      assert.match(apiBodies[0].safety_identifier, /^[0-9a-f]{64}$/);
      assert.equal(apiBodies[1].safety_identifier, apiBodies[0].safety_identifier);
      assert.equal("user" in apiBodies[0], false);
      for (const call of f.calls.filter((c) => new URL(c.url).host !== "api.openai.com")) {
        if (call.url.endsWith("/v1/images/generations") || call.url.endsWith("/v1/responses")) {
          assert.equal(call.body.includes("safety_identifier"), false);
        }
      }
    });
  });

  for (const surface of SURFACES) {
    it(`${surface} rejects invalid API image tool models before upstream`, async () => {
      await harness.run(surface, { upstream: () => { throw new Error("Unexpected upstream"); } }, async (f) => {
        for (const imageToolModel of ["gpt-image-2.5", "gpt-6.1-terra", 25, {}]) {
          const response = await f.post({ ...BASE, provider: "api", imageToolModel,
            ...(surface === "multimode" ? { async: true } : {}),
            ...(surface === "edit" ? { image: source } : {}) });
          assert.equal(response.status, 400);
          const result = await response.json();
          assert.equal(result.code ?? result.error?.code, "INVALID_IMAGE_TOOL_MODEL");
        }
        await f.waitSettled();
        assert.equal(f.calls.length, 0);
      });
    });
  }

  for (const provider of ["api", "oauth"] as const) for (const quality of ["low", "medium", "high", "xhigh", "max"]) {
    it(`${provider} default tool preserves legacy quality scope: ${quality}`, async () => {
      await harness.run("classic", { upstream: provider === "oauth" ? oauthSuccess : success }, async (f) => {
        const response = await f.post({ ...BASE, provider, quality,
          ...(provider === "oauth" ? { imageToolModel: MODELS[0] } : {}) });
        assert.equal(response.status, 200);
        const result = await response.json();
        await f.waitSettled();
        const expected = quality === "xhigh" || quality === "max" ? "medium" : quality;
        assert.equal(result.quality, expected);
        assert.equal(result.imageToolModel, undefined);
        if (provider === "oauth") {
          // The stale API tool model never reaches GPT OAuth; the legacy id plans on its GPT-6 tier.
          assert.equal(JSON.parse(f.calls[0]!.body).model, "gpt-6.1-terra");
          const render = await renderFields(f.calls[1]!);
          assert.equal(render.model, "gpt-image-2");
          assert.equal(render.quality, expected);
          return;
        }
        const body = JSON.parse(f.calls[0]!.body);
        assert.equal(body.model, "gpt-6.1-terra");
        assert.deepEqual(body.tools, [{ type: "image_generation", quality: expected,
          size: "1024x1024", moderation: "low" }]);
      });
    });
  }

  it("direct adapters omit tool model and absent quality on legacy API/OAuth calls", async () => {
    const isApi = (call: { url: string }) => new URL(call.url).host === "api.openai.com";
    await harness.run("classic", { upstream: (call) => (isApi(call) ? success() : oauthSuccess(call)) }, async (f) => {
      const { generateViaResponses, editViaResponses } = await import("../lib/responsesImageAdapter.ts");
      for (const provider of ["api", "oauth"]) {
        const options = { model: "gpt-6.1-terra", webSearchEnabled: false };
        await generateViaResponses(provider, "fixture", undefined, "1024x1024", "low", [], null, "auto", f.ctx, options);
        await editViaResponses(provider, "fixture", source, undefined, "1024x1024", "low", "auto", f.ctx, null, options);
      }
      const api = f.calls.filter(isApi);
      assert.equal(api.length, 2);
      for (const call of api) {
        const body = JSON.parse(call.body);
        assert.equal(body.model, "gpt-6.1-terra");
        assert.deepEqual(body.tools, [{ type: "image_generation", size: "1024x1024", moderation: "low" }]);
      }
      const renders = f.calls.filter((call) => /\/v1\/images\//.test(call.url));
      assert.equal(renders.length, 2);
      for (const call of renders) {
        assert.deepEqual(await renderFields(call), { model: "gpt-image-2", prompt: "fixture plan", size: "1024x1024", moderation: "low",
          ...(call.url.endsWith("/generations") ? { n: 1 } : {}) });
      }
    });
  });

  it("non-API provider options ignore even stale invalid tool selections", async () => {
    const { resolveProviderOptions } = await import("../lib/providerOptions.ts");
    const { normalizeOAuthParams } = await import("../lib/oauthNormalize.ts");
    for (const provider of ["oauth", "grok", "grok-api", "agy", "gemini-api", "minimax", "nai", "atlascloud"]) {
      const options = resolveProviderOptions(null, { provider, rawImageToolModel: "stale-tool-model" });
      assert.equal(options.error, undefined);
      assert.equal(options.imageToolModel, undefined);
      assert.equal(normalizeOAuthParams({ provider, imageToolModel: MODELS[0], quality: "max" }).quality, "medium");
    }
  });

  it("capabilities separate API tool models and scoped quality from legacy quality", async () => {
    const { buildIma2Capabilities } = await import("../lib/capabilities.ts");
    const result = buildIma2Capabilities({ packageVersion: "fixture", source: "local" });
    assert.deepEqual(result.valid.imageToolModels, {
      api: ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare", "gpt-image-2.5-sunburst", "gpt-image-2.5-flare"],
      qualities: ["low", "medium", "high", "xhigh", "max"],
      complexity: { models: ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"], values: ["low", "medium", "high"] },
      transport: "auto",
    });
    assert.deepEqual(result.valid.imageOutput, {
      provider: "api", models: ["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"], transport: "images",
      svg: { transparent: true, maxImages: 1, references: false },
      gif: { transparent: false, frameCount: { min: 2, max: 16, default: 9 },
        frameDurationMs: { min: 20, max: 2000, default: 200 } },
    });
    assert.deepEqual(result.valid.quality, ["low", "medium", "high"]);
  });
});
