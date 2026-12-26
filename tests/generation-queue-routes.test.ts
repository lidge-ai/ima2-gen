import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { createServer } from "node:http";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import sharp from "sharp";
import { executionTestProcess } from "./_executionTestProcess.ts";
import { responsesSse } from "./_executionRouteHarness.ts";
import { bounded } from "./_executionTrackedWrites.ts";
import { openVideoFixture } from "./_videoExecutionFixture.ts";
import { fakeMp4Bytes } from "./_videoStreamFixture.ts";

const paths = { multimode: "/api/generate/multimode", node: "/api/node/generate", video: "/api/video/generate" };
type Surface = keyof typeof paths;
const errorCodes = { multimode: "RESPONSES_IMAGE_ERROR", node: "INVALID_REQUEST", video: "GROK_VIDEO_DOWNLOAD_FAILED" };
const artifact = "https://video-fixture.invalid/result.mp4";

if (executionTestProcess(import.meta.url)) {
  let fixture: Awaited<ReturnType<typeof openVideoFixture>>;
  let png: string;
  before(async () => {
    fixture = await openVideoFixture({ codec: true });
    png = (await sharp({ create: { width: 8, height: 8, channels: 3, background: "#336699" } }).png().toBuffer()).toString("base64");
  });
  beforeEach(() => fixture.beginCase());
  afterEach(() => fixture.finishCase());
  after(async () => { await fixture?.close(); });

  async function setup(surface: Surface, requestId: string) {
    const { createTestRuntimeContext } = await import("../lib/runtimeContext.js");
    const generatedDir = join(fixture.root, requestId);
    await mkdir(generatedDir);
    const ctx = createTestRuntimeContext({ rootDir: fixture.root, apiKey: "sk-execution-fixture",
      grokAuthHomeDir: fixture.grokAuthHomeDir,
      config: { ...fixture.config, storage: { ...fixture.config.storage, generatedDir } } });
    const app = express();
    fixture.trackApp(app);
    app.use(express.json());
    if (surface === "video") (await import("../routes/video.js")).registerVideoRoutes(app, ctx);
    if (surface === "node") (await import("../routes/nodes.js")).registerNodeRoutes(app, ctx);
    if (surface === "multimode") (await import("../routes/multimode.js")).registerMultimodeRoutes(app, ctx);
    const url = await fixture.listen(createServer(app), "app");
    const body = { requestId, prompt: "queue test", async: true, webSearchEnabled: false,
      ...(surface === "video" ? { provider: "grok", model: "grok-imagine-video", duration: 1, planner: "off" }
        : { provider: "api", model: "gpt-6.1-terra", mode: "direct", searchMode: "off", maxImages: 1 }) };
    const post = (extra = {}) => fixture.fetchApp(url + paths[surface], { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, ...extra }) });
    return { app, body, generatedDir, post };
  }

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }

  function holdProvider(failure: boolean) {
    const entered = deferred();
    const release = deferred();
    let starts = 0;
    fixture.respond(async call => {
      if (call.url.endsWith("/videos/generations")) {
        starts++;
        return Response.json({ request_id: "held" });
      }
      if (call.url.endsWith("/videos/held")) return Response.json({ status: "done", video: { url: artifact } });
      if (call.url !== artifact) {
        assert.equal(call.url, "https://api.openai.com/v1/responses");
        starts++;
      }
      entered.resolve();
      await release.promise;
      if (failure) return Response.json({ error: { message: "invalid input" } }, { status: 400 });
      if (call.url === artifact) return new Response(new Uint8Array(fakeMp4Bytes()), { headers: { "content-type": "video/mp4" } });
      return responsesSse([
        { type: "response.output_item.done", item: { type: "image_generation_call", result: png } },
        { type: "response.completed", response: { usage: { total_tokens: 17 } } },
      ]);
    });
    return { entered: entered.promise, release: release.resolve, starts: () => starts };
  }

  for (const surface of ["multimode", "node", "video"] as const) {
    for (const scenario of ["success", "failure", "resumed", "takeover-success", "takeover-failure", "pending-owner"] as const) {
      test(`${surface} ${scenario} publishes only the committed terminal and never resubmits`, async t => {
        const requestId = `${surface}-${scenario}`;
        const { app, body, generatedDir, post } = await setup(surface, requestId);
        const queue = await import("../lib/generationQueue.js");
        const { startJob } = await import("../lib/inflight.js");
        const { resumeDelivery } = await import("../lib/jobs/recovery.js");
        const { readTerminalJob } = await import("../lib/jobs/terminalStore.js");
        const { subscribe } = await import("../lib/eventBus.js");
        const snapshot = () => readTerminalJob(requestId, 0);
        const terminals: unknown[] = [];
        const images: unknown[] = [];
        t.after(subscribe(ev => {
          if (ev.jobId !== requestId) return;
          if (ev.event === "image") images.push(ev.data.filename);
          if (ev.event === "done" || ev.event === "error") {
            terminals.push([ev.event, ev.data.code, snapshot()?.status, snapshot()?.errorCode]);
          }
        }));
        const failure = scenario.endsWith("failure");
        const takeover = scenario.startsWith("takeover") || scenario === "pending-owner";
        const provider = holdProvider(failure);
        let resumed: Promise<void> | undefined;
        try {
          if (scenario === "resumed") {
            assert.ok(startJob({ requestId, kind: surface, delivery: { body, provider: body.provider } })?.ok);
            queue.releaseDeliveries();
            resumed = resumeDelivery(app, queue.claimNext()!);
          } else assert.equal((await post()).status, 202);
          await bounded(provider.entered);
          const duplicate = await post();
          assert.equal(duplicate.status, 202);
          assert.equal((await duplicate.json()).idempotentReplay, true);
          const conflict = await post({ prompt: "conflict" });
          assert.equal(conflict.status, 409);
          assert.deepEqual(terminals, [], "rejected admission must not terminate the active job");
          const replacement = takeover ? queue.claimNext(Date.now() + 60_000) : undefined;
          if (takeover) {
            assert.equal(replacement?.request_id, requestId);
            assert.equal(replacement?.dispatched, 1);
            if (scenario !== "pending-owner") await resumeDelivery(app, replacement!);
          }
          provider.release();
          await resumed;
          await fixture.drain();
          if (scenario === "pending-owner") {
            assert.equal(snapshot(), null);
            assert.deepEqual(terminals, []);
            await resumeDelivery(app, replacement!);
          }
          const code = takeover ? "GENERATION_OUTCOME_UNKNOWN" : failure ? errorCodes[surface] : undefined;
          assert.equal(snapshot()?.status, code ? "error" : "completed");
          assert.equal(snapshot()?.errorCode, code);
          const result = await post();
          assert.equal(result.status, 200);
          assert.equal((await result.json()).state, "terminal");
          assert.deepEqual(terminals, [[code ? "error" : "done", code, code ? "error" : "completed", code]]);
          assert.equal(provider.starts(), 1);
          if (takeover) {
            assert.deepEqual(images, []);
            assert.deepEqual(await readdir(generatedDir), []);
          }
          assert.equal((await post({ prompt: "different" })).status, 409);
          assert.equal(terminals.length, 1, "conflict cannot publish on another request's channel");
        } finally {
          provider.release();
          await resumed;
        }
      });
    }
  }
}
