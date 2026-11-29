// 040 — provider model catalog resolver: fixture projection, pagination,
// read-only single-tool guard, cache, and abort/timeout threading.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runwayAdapter } from "../lib/mcp/adapters/runway.js";
import { supportsHiggsfieldVideoReference } from "../lib/mcp/adapters/higgsfield.js";
import {
  clearModelsCatalogCache,
  getProviderModels,
  parseModelsExploreItems,
  READONLY_CATALOG_TOOL,
  type CatalogToolCaller,
} from "../lib/mcp/modelsCatalog.js";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/mcp/higgsfield-models.sanitized.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

type Call = { provider: string; name: string; args: Record<string, unknown>; options?: { signal?: AbortSignal; timeoutMs?: number } };

function page(items: Array<{ id: string; name?: string }>, next?: string): Record<string, unknown> {
  return {
    structuredContent: {
      items,
      has_more: Boolean(next),
      ...(next ? { next_page_token: next } : {}),
    },
  };
}

function makeCaller(pages: Record<string, Record<string, unknown>[]>): { caller: CatalogToolCaller; calls: Call[] } {
  const calls: Call[] = [];
  const cursors: Record<string, number> = {};
  const caller: CatalogToolCaller = async (provider, name, args, options) => {
    calls.push({ provider, name, args, options });
    const kind = String(args.type);
    const index = cursors[kind] ?? 0;
    cursors[kind] = index + 1;
    const kindPages = pages[kind] ?? [page([])];
    return kindPages[Math.min(index, kindPages.length - 1)];
  };
  return { caller, calls };
}

beforeEach(() => clearModelsCatalogCache());

describe("parseModelsExploreItems", () => {
  it("preserves bounded provider-declared presets from the captured fixture", () => {
    const entries = parseModelsExploreItems(fixture);
    assert.equal(entries.length, 20);
    const nano = entries.find((entry) => entry.id === "nano_banana_pro");
    assert.equal(nano?.label, "Nano Banana Pro");
    assert.equal(nano?.description, "Ultimate quality, text and diagrams");
    assert.equal(nano?.capabilities.source, "provider-declared");
    assert.ok(nano?.capabilities.aspectRatios.includes("21:9"));
    assert.deepEqual(nano?.capabilities.parameters.find((parameter) => parameter.name === "resolution"), {
      name: "resolution", type: "string", description: "Output resolution",
      default: "1k", options: ["1k", "2k", "4k"],
    });
    // Provider-declared `image` role projects to the canonical image_references;
    // `text` is implied for every higgsfield model (prompt always applies).
    assert.deepEqual(nano?.capabilities.inputRoles, ["text", "image_references"]);
    const cinematic = entries.find((entry) => entry.id === "cinematic_studio_3_0");
    assert.deepEqual(cinematic?.capabilities.inputRoles, ["text", "image_references", "start_image", "end_image"]);
  });

  it("skips malformed items and falls back to id as label", () => {
    const entries = parseModelsExploreItems(page([
      { id: "soul_2" },
      { id: "" },
      { name: "no-id" } as never,
    ]));
    assert.deepEqual(entries, [{
      id: "soul_2", label: "soul_2",
      capabilities: { source: "provider-declared", aspectRatios: [], parameters: [], inputRoles: ["text"] },
    }]);
  });

  it("synthesizes duration ranges and drops malformed capability fields", () => {
    const entries = parseModelsExploreItems(page([{
      id: "video_1",
      aspect_ratios: ["16:9", "x".repeat(30), 9],
      duration_range: { min: 4, max: 15 },
      parameters: [
        { name: "resolution", type: "string", options: ["720p", {}, "1080p"], default: "720p" },
        { name: "bad key!", type: "string", options: ["x"] },
      ],
      medias: [{ roles: ["start_image", "start_image", 7] }],
    } as never]));
    assert.deepEqual(entries[0].capabilities.aspectRatios, ["16:9"]);
    assert.deepEqual(entries[0].capabilities.inputRoles, ["text", "start_image"]);
    assert.deepEqual(entries[0].capabilities.parameters.map((parameter) => parameter.name), ["resolution", "duration"]);
    assert.deepEqual(entries[0].capabilities.parameters[1], { name: "duration", type: "number", min: 4, max: 15 });
  });
});

describe("getProviderModels", () => {
  it("returns runway static contract enums without any tool call", async () => {
    const { caller, calls } = makeCaller({});
    const models = await getProviderModels("runway", caller);
    assert.equal(calls.length, 0);
    assert.deepEqual(models.video.map((entry) => entry.id), [
      "seedance-2", "kling-o3-pro", "kling-3-pro", "gen-4.5", "veo-3.1", "gen-4-turbo",
    ]);
    assert.deepEqual(models.image.map((entry) => entry.id), [
      "nano-banana-pro", "gpt-image-2", "gen-4",
    ]);
    const seedance = models.video.find((entry) => entry.id === "seedance-2");
    assert.deepEqual(seedance?.capabilities.parameters.find((parameter) => parameter.name === "duration"), {
      name: "duration", type: "number", description: "Output duration in seconds.", min: 4, max: 15, default: 10,
    });
    assert.deepEqual(seedance?.capabilities.parameters.find((parameter) => parameter.name === "resolution")?.options, ["480p", "720p", "1080p"]);
    assert.equal(seedance?.capabilities.inputRoles.includes("audio_references"), false);
  });

  it("rejects unknown providers with the canonical code", async () => {
    const { caller } = makeCaller({});
    await assert.rejects(getProviderModels("krea", caller), /MCP_PROVIDER_UNKNOWN/);
  });

  it("calls only models_explore with kind filters and paginates with the cursor", async () => {
    const { caller, calls } = makeCaller({
      image: [
        page([{ id: "soul_2", name: "Soul 2" }, { id: "nano_banana_pro" }], "20"),
        page([{ id: "soul_2" }, { id: "gpt_image_2" }]),
      ],
      video: [page([{ id: "kling_3" }])],
    });
    const models = await getProviderModels("higgsfield", caller);
    // Every upstream call is the read-only catalog tool with list action.
    for (const call of calls) {
      assert.equal(call.provider, "higgsfield");
      assert.equal(call.name, READONLY_CATALOG_TOOL);
      assert.equal(call.args.action, "list");
      assert.equal(call.options?.timeoutMs, 20_000);
    }
    // Pagination: image fetched twice (cursor "20" passed), deduped by id.
    const imageCalls = calls.filter((call) => call.args.type === "image");
    assert.equal(imageCalls.length, 2);
    assert.equal(imageCalls[1].args.after, "20");
    assert.deepEqual(models.image.map((entry) => entry.id), ["soul_2", "nano_banana_pro", "gpt_image_2"]);
    assert.deepEqual(models.video.map((entry) => entry.id), ["kling_3"]);
  });

  it("stops on a repeated cursor instead of looping", async () => {
    const stuck = page([{ id: "soul_2" }], "same-token");
    const { caller, calls } = makeCaller({ image: [stuck, stuck, stuck, stuck], video: [page([])] });
    await getProviderModels("higgsfield", caller);
    const imageCalls = calls.filter((call) => call.args.type === "image");
    assert.equal(imageCalls.length, 2); // first page + one cursor retry, then guard stops
  });

  it("caches successful catalogs and never caches failures", async () => {
    const good = makeCaller({ image: [page([{ id: "soul_2" }])], video: [page([])] });
    await getProviderModels("higgsfield", good.caller);
    await getProviderModels("higgsfield", good.caller);
    assert.equal(good.calls.length, 2); // second call served from cache

    clearModelsCatalogCache();
    const failing: CatalogToolCaller = async () => { throw new Error("MCP_NOT_CONNECTED"); };
    await assert.rejects(getProviderModels("higgsfield", failing), /MCP_NOT_CONNECTED/);
    await assert.rejects(getProviderModels("higgsfield", failing), /MCP_NOT_CONNECTED/);
  });

  it("threads the abort signal into every call", async () => {
    const controller = new AbortController();
    const { caller, calls } = makeCaller({ image: [page([])], video: [page([])] });
    await getProviderModels("higgsfield", caller, { signal: controller.signal });
    assert.ok(calls.length >= 2);
    for (const call of calls) assert.equal(call.options?.signal, controller.signal);
  });

  it("discovers new runway enum models from local snapshot and syncs adapter validation", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ima2-runway-snap-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    writeFileSync(join(dir, "runway.json"), JSON.stringify({
      provenance: {
        provider: "runway",
        endpoint: "https://mcp.runwayml.com/mcp",
        fetchedAt: "2026-11-29T00:00:00.000Z",
        entitlementTag: "user-oauth-account",
        originalHash: "sha256:a",
        sanitizedHash: "sha256:b",
      },
      tools: [
        {
          name: "generate_image",
          inputSchema: { type: "object", properties: { model: { type: "string", enum: ["nano-banana-pro", "nano-banana-2"] } } },
        },
        {
          name: "generate_video",
          inputSchema: {
            type: "object",
            properties: {
              model: { type: "string", enum: ["seedance-2", "seedance-2.5"] },
              duration: { type: "number" },
              resolution: { type: "string" },
              generateAudio: { type: "boolean" },
            },
          },
        },
      ],
    }));

    const { caller, calls } = makeCaller({});
    const models = await getProviderModels("runway", caller, { snapshotDir: dir });
    assert.equal(calls.length, 0);
    assert.ok(models.image.some((m) => m.id === "nano-banana-2"));
    assert.ok(models.video.some((m) => m.id === "seedance-2.5"));
    const plan = runwayAdapter.buildGenerateCall({ kind: "video", prompt: "pan", model: "seedance-2.5" });
    assert.equal(plan.args.model, "seedance-2.5");
    assert.throws(() => runwayAdapter.buildGenerateCall({ kind: "video", prompt: "x", model: "sora-99" }), /MCP_MODEL_UNSUPPORTED/);

    clearModelsCatalogCache("runway");
    assert.throws(() => runwayAdapter.buildGenerateCall({ kind: "video", prompt: "x", model: "seedance-2.5" }), /MCP_MODEL_UNSUPPORTED/);
  });

  it("supports per-provider cache clearing and syncs discovered higgsfield video roles", async () => {
    const hf = makeCaller({
      image: [page([{ id: "soul_2" }])],
      video: [page([{ id: "aurora_v2v", medias: [{ roles: ["video"] }] } as never])],
    });
    await getProviderModels("higgsfield", hf.caller);
    assert.equal(supportsHiggsfieldVideoReference("aurora_v2v"), true);

    // Clearing runway only must leave higgsfield cache intact.
    clearModelsCatalogCache("runway");
    await getProviderModels("higgsfield", hf.caller);
    assert.equal(hf.calls.length, 2);

    // Clearing higgsfield invalidates its cache and discovered video roles.
    clearModelsCatalogCache("higgsfield");
    assert.equal(supportsHiggsfieldVideoReference("aurora_v2v"), false);
    await getProviderModels("higgsfield", hf.caller);
    assert.equal(hf.calls.length, 4);
  });
});
