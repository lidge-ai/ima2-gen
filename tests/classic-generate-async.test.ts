import "./helpers/isolatedConfig.ts";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { config } from "../config.js";
import { registerGenerateRoutes } from "../routes/generate.ts";
import { subscribe, _resetForTest as resetEventBus } from "../lib/eventBus.js";
import { _resetForTests as resetInflight } from "../lib/inflight.js";

import { claimNext, ownsClaim } from "../lib/generationQueue.js";
import { resumeDelivery } from "../lib/jobs/recovery.js";
import { lookupIdempotencyKey } from "../lib/jobs/idempotency.js";
import { finishJob } from "../lib/inflight.js";
import { runGeneratePipeline } from "../lib/generatePipeline.js";
import { requireRuntimeContext } from "../lib/runtimeContext.js";
import type { Request as HttpRequest, Response as HttpResponse } from "express";

const FINAL_B64 = Buffer.from("classic async image").toString("base64");

let originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetEventBus();
  resetInflight();
});

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

function imageEvents(): unknown[] {
  return [
    {
      type: "response.output_item.done",
      item: { type: "image_generation_call", result: FINAL_B64, revised_prompt: "classic revised" },
    },
    { type: "response.completed", response: { usage: { total_tokens: 3 } } },
  ];
}

async function withGenerateApp(fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const rootDir = await mkdtemp(join(tmpdir(), "ima2-classic-async-"));
  const generatedDir = join(rootDir, "generated");
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  registerGenerateRoutes(app, {
    rootDir,
    apiKey: "sk-test",
    config: {
      ...config,
      storage: { ...config.storage, generatedDir },
      log: { ...config.log, level: "silent" },
    },
    packageVersion: "test",
  });
  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address() as import("node:net").AddressInfo;
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("/api/generate async mode returns before upstream completion and publishes done", async () => {
  resetEventBus();
  resetInflight();

  let releaseUpstream: (() => void) | null = null;
  const upstreamEntered = new Promise<void>((resolve) => {
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith("http://127.0.0.1:")) {
        return originalFetch(url, init);
      }
      resolve();
      await new Promise<void>((release) => { releaseUpstream = release; });
      return sseResponse(imageEvents());
    };
  });

  const doneEvent = new Promise<Record<string, unknown>>((resolve) => {
    subscribe((ev) => {
      if (ev.jobId === "classic_async_req" && ev.event === "done") resolve(ev.data);
    });
  });

  await withGenerateApp(async (baseUrl) => {
    const startedAt = Date.now();
    const res = await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "classic async route",
        provider: "api",
        requestId: "classic_async_req",
        async: true,
      }),
    });
    const accepted = await res.json() as { requestId?: string; async?: boolean };
    assert.equal(res.status, 202);
    assert.equal(accepted.requestId, "classic_async_req");
    assert.equal(accepted.async, true);
    assert.ok(Date.now() - startedAt < 1000, "async POST must not wait for upstream image completion");

    await upstreamEntered;
    releaseUpstream?.();
    const done = await doneEvent;
    assert.equal(done.requestId, "classic_async_req");
    assert.equal(done.provider, "api");
    assert.equal(typeof done.image, "string");
    assert.equal(done.filename && typeof done.filename === "string", true);
  });
});

async function runClassic(id: string, key: string, prompt = "fox") {
  const req = { body: { prompt, provider: "api", requestId: id, async: true },
    get: (header: string) => header === "idempotency-key" ? key : undefined } as HttpRequest;
  const response = {
    statusCode: 200,
    headersSent: false,
    body: undefined as unknown,
    status(code: number) { response.statusCode = code; return response; },
    json(value: unknown) { response.headersSent = true; response.body = value; return response; },
  };
  const res = response as unknown as HttpResponse;
  const ctx = requireRuntimeContext({ apiKey: "fixture", config: { storage: {
    generatedDir: join(config.storage.configDir, "generated"),
  } } });
  await runGeneratePipeline(req, res, ctx);
  return res.statusCode;
}

for (const timing of ["before", "before-settled", "late-error", "late-success"]) {
  test(`classic lease loss: ${timing} preserves the replacement's key and terminal event`, async () => {
    const id = "lease-" + timing;
    const events: string[] = [];
    let next: ReturnType<typeof claimNext>;
    let calls = 0;
    subscribe(ev => {
      if (ev.jobId !== id) return;
      if (ev.event === "done" || ev.event === "error") events.push(ev.event);
      if (timing.startsWith("before") && ev.event === "phase" && !next) {
        next = claimNext(Date.now() + 60_000);
        if (timing === "before-settled") finishJob(id, { owner: next.owner_id, meta: { filename: "B.png" } });
      }
    });
    globalThis.fetch = async () => {
      calls++;
      next = claimNext(Date.now() + 60_000);
      await resumeDelivery(express(), next);
      return timing === "late-success" ? sseResponse(imageEvents()) : new Response("failed", { status: 400 });
    };
    assert.equal(await runClassic(id, id), 202);
    assert.ok(next);
    assert.equal(calls, timing.startsWith("before") ? 0 : 1);
    if (timing === "before") {
      assert.ok(ownsClaim(id, next.owner_id));
      assert.equal(lookupIdempotencyKey(id).terminalStatus, null);
      finishJob(id, { owner: next.owner_id, meta: { filename: "B.png" } });
    }
    const saved = lookupIdempotencyKey(id);
    if (timing.startsWith("before")) {
      assert.equal(saved.terminalStatus, "completed");
      assert.equal((saved.terminalPayload.meta as { filename: string }).filename, "B.png");
      assert.deepEqual(events, []);
    } else {
      assert.equal(saved.terminalPayload.code, "GENERATION_OUTCOME_UNKNOWN");
      assert.equal(saved.terminalPayload.status, 503);
      assert.deepEqual(events, ["error"]);
    }
  });
}

test("active and terminal replay keys bind only to the matching classic delivery", async () => {
  let calls = 0;
  let activeStatus: number;
  globalThis.fetch = async () => {
    calls++;
    activeStatus = await runClassic("aliases", "active-key");
    return sseResponse(imageEvents());
  };
  assert.equal(await runClassic("aliases", "original-key"), 202);
  assert.equal(activeStatus, 202);
  assert.equal(await runClassic("aliases", "conflicting-key", "changed"), 409);
  assert.equal(await runClassic("aliases", "terminal-key"), 200);
  const original = lookupIdempotencyKey("original-key");
  assert.equal(typeof original.terminalPayload.filename, "string");
  for (const key of ["active-key", "terminal-key"]) {
    assert.equal(await runClassic("new-id", key), 200);
    assert.deepEqual(lookupIdempotencyKey(key).terminalPayload, original.terminalPayload);
    assert.equal(await runClassic("new-id", key, "different"), 409);
  }
  assert.equal(calls, 1);
});
