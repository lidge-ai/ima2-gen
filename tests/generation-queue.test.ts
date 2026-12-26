import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ima2-generation-queue-"));
process.env.IMA2_CONFIG_DIR = dir;
process.env.IMA2_DB_PATH = join(dir, "sessions.db");
const jobs = await import("../lib/inflight.js");
const db = await import("../lib/db.js");
const queue = await import("../lib/generationQueue.js");
const { resumeDelivery } = await import("../lib/jobs/recovery.js");
const { default: express } = await import("express");
const drain = await import("../lib/jobs/drain.js");
const { encodeDelivery } = await import("../lib/jobs/replayBody.js");
const refs = await import("../lib/mcpTempReferenceStore.js");
const { registerMcpMediaRoutes } = await import("../routes/mcpMedia.js");
const { subscribe } = await import("../lib/eventBus.js");
const { readTerminalJob } = await import("../lib/jobs/terminalStore.js");

beforeEach(() => jobs._resetForTests());
after(() => { db.closeDb(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const prompt = "a".repeat(3100);
const body = { prompt, async: true, apiKey: "ignored", unknown: "private", references: ["a".repeat(5000)] };
function admit(requestId = "req_1") {
  return jobs.startJob({ requestId, kind: "classic", prompt, delivery: { body, provider: "oauth" } });
}

test("durable before reply, full inputs retained without credentials across a restart", () => {
  assert.ok(admit()?.ok);
  db.closeDb();
  const row = db.getDb().prepare("SELECT * FROM generation_queue").get() as { state: string; payload: string };
  assert.ok(row);
  assert.equal(row.state, "queued");
  assert.deepEqual(JSON.parse(row.payload), { prompt, provider: "oauth", references: body.references });
  assert.doesNotMatch(JSON.stringify(row), /ignored|private/);
});

test("a signed URL or nested credential never enters a replay body", () => {
  for (const extra of [{ parameters: { accessToken: "hidden" } }, { providerUrl: "https://example.invalid/?signature=hidden" },
    { references: [{ filename: "file.jpg", authorization: "hidden" }] }, { comfyParams: { password: "hidden" } }]) {
    assert.equal(encodeDelivery({ body: { prompt, ...extra }, provider: "oauth" }), null);
  }
});

test("pending rows survive stale cleanup, renew, and only one owner can dispatch or settle", () => {
  const first = admit();
  assert.ok(first?.ok && first.owner);
  queue.startDelivery("req_1", first.owner);
  jobs.purgeStaleJobs(Date.now() + 24 * 3600_000);
  assert.equal(jobs.listJobs().length, 1);
  queue.renewDeliveries(() => assert.fail("lease was lost"));
  assert.equal(queue.claimNext(), undefined);
  const next = queue.claimNext(Date.now() + 60_000);
  assert.equal(next?.attempts, 2);
  assert.equal(queue.claimNext(Date.now() + 60_000), undefined);
  assert.throws(() => queue.beforeDispatch("req_1", first.owner), /lease lost/);
  jobs.finishJob("req_1", { owner: first.owner });
  assert.equal(jobs.listJobs().length, 1);
  queue.beforeDispatch("req_1", next.owner_id);
  assert.throws(() => queue.beforeDispatch("req_1", next.owner_id), /lease lost/);
  jobs.abortJob("req_1");
  assert.equal(jobs.listTerminalJobs()[0].status, "canceled");
  assert.equal(queue.claimNext(Date.now() + 3600_000), undefined);
});

for (const outcome of ["done", "error", "done-after-recovery"]) {
  test(`stale MCP ${outcome} cannot settle or publish after another server claims the lease`, async (t) => {
    const requestId = `mcp-stale-${outcome}`;
    const app = express();
    const generatedDir = join(dir, "generated");
    mkdirSync(generatedDir, { recursive: true });
    const tempPath = join(dir, `${requestId}.png`);
    writeFileSync(tempPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"));
    let replacement: ReturnType<typeof queue.claimNext>;
    const events: string[] = [];
    t.after(subscribe(ev => {
      if (ev.jobId === requestId && (ev.event === "done" || ev.event === "error")) events.push(ev.event);
    }));
    registerMcpMediaRoutes(app, {
      config: { storage: { generatedDir } },
      mcpConnectionManager: { status: () => ({ state: "connected" }) } as never,
    }, {
      execute: async () => ({ taskId: "task-A", outputUrls: ["https://example.invalid/out.png"] }),
      download: async (url) => {
        // B takes the expired lease while A is still downloading the provider result.
        replacement = queue.claimNext(Date.now() + 60_000);
        if (outcome === "error") throw new Error("DOWNLOAD_FAILED");
        if (outcome === "done-after-recovery" && replacement) await resumeDelivery(app, replacement);
        return { tempPath, contentType: "image/png", bytes: 68, sanitizedUrl: url,
          cleanup: async () => rmSync(tempPath) };
      },
    });
    const started = jobs.startJob({ requestId, kind: "mcp-image", delivery: {
      body: { prompt: "fox", kind: "image" }, provider: "runway" } });
    assert.ok(started?.ok && started.owner);
    queue.releaseDeliveries();
    const serverA = queue.claimNext();
    assert.ok(serverA);
    await resumeDelivery(app, serverA);
    assert.ok(replacement && replacement.request_id === requestId && replacement.dispatched);
    assert.notEqual(replacement.owner_id, serverA.owner_id);
    if (outcome !== "error") assert.equal(existsSync(tempPath), false);
    if (outcome !== "done-after-recovery") {
      assert.equal(queue.ownsClaim(requestId, replacement.owner_id), true);
      assert.equal(jobs.listJobs().length, 1);
      assert.equal(readTerminalJob(requestId, 0), null);
      assert.deepEqual(events, []);
      await resumeDelivery(app, replacement);
    }
    assert.equal(readTerminalJob(requestId, 0)?.errorCode, "GENERATION_OUTCOME_UNKNOWN");
    assert.equal(jobs.listJobs().length, 0);
    assert.deepEqual(events, ["error"]);
  });
}

test("terminal write failure rolls back queue transition, reference release and inflight deletion", async () => {
  const filename = "tmpref_0123456789abcdef_1.png";
  writeFileSync(join(dir, filename), "reference");
  jobs.startJob({ requestId: "m", kind: "mcp-image", delivery: { body: { references: [{ filename }] }, provider: "runway" } });
  assert.equal(await refs.cleanupExpiredMcpTempReferences(dir, Date.now() + 7200_000), 0);
  assert.equal(await refs.deleteMcpTempReferenceBatch(dir, "0123456789abcdef"), 0);
  db.getDb().exec("CREATE TEMP TRIGGER rollback_finish BEFORE DELETE ON inflight BEGIN SELECT RAISE(ABORT,'rollback'); END");
  try { assert.throws(() => jobs.finishJob("m"), /rollback/); }
  finally { db.getDb().exec("DROP TRIGGER rollback_finish"); }
  assert.equal(jobs.listJobs().length, 1);
  assert.equal(jobs.listTerminalJobs().length, 0);
  assert.equal(queue.isGenerationReferenceRetained(filename), true);
  jobs.abortJob("m");
  assert.equal(await refs.cleanupExpiredMcpTempReferences(dir, Date.now() + 7200_000), 1);
  assert.deepEqual(db.getDb().prepare("SELECT state,payload FROM generation_queue").get(), { state: "terminal", payload: null });
});

test("exhausted pre-dispatch attempts stop before execution", async () => {
  admit();
  db.getDb().exec("UPDATE generation_queue SET attempts=3,lease_until=0");
  await resumeDelivery(express(), queue.claimNext()!);
  assert.equal(jobs.listTerminalJobs()[0].errorCode, "GENERATION_RECOVERY_EXHAUSTED");
  assert.equal(jobs.listJobs().length, 0);
});

test("drain rejects new jobs, waits for every local job and leaves timeout recoverable", async () => {
  admit("a"); admit("b");
  drain.beginGenerationDrain();
  assert.deepEqual(admit("c"), { ok: false, code: "SERVER_DRAINING" });
  const waiting = drain.waitForGenerationDrain(5);
  jobs.finishJob("b");
  assert.equal(await waiting, false);
  queue.releaseDeliveries();
  assert.equal(queue.claimNext()?.request_id, "a");
  const finished = drain.waitForGenerationDrain(1000);
  jobs.finishJob("a");
  assert.equal(await finished, true);
});

test("a missing reference ends recovery before any provider submission", async () => {
  const requestId = "missing";
  jobs.startJob({ requestId, kind: "mcp-image", delivery: { provider: "runway",
    body: { referenceFilenames: ["tmpref_0123456789abcdef_1.png"] } } });
  queue.releaseDeliveries();
  assert.equal(queue.claimNext(Date.now(), false), undefined);
  await resumeDelivery(express(), queue.claimNext()!);
  assert.equal(jobs.listTerminalJobs()[0].errorCode, "GENERATION_REFERENCE_MISSING");
  assert.equal(jobs.listTerminalJobs()[0].httpStatus, 410);
  assert.equal(jobs.listJobs().length, 0);
});

test("drain timeout revokes MCP ownership before transport shutdown rejects a pending call", async () => {
  const { shutdownServerAndMcp } = await import("../lib/mcp/shutdown.js");
  const requestId = "timeout-mcp";
  const app = express();
  const deferred = <T>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
  const entered = deferred<void>();
  const pending = deferred<never>();
  registerMcpMediaRoutes(app, {
    config: { storage: { generatedDir: join(dir, "generated") } },
    mcpConnectionManager: { status: () => ({ state: "connected" }) } as never,
  }, { execute: () => { entered.resolve(); return pending.promise; } });
  jobs.startJob({ requestId, kind: "mcp-image", delivery: { body: { prompt: "tree", kind: "image" }, provider: "runway" } });
  queue.releaseDeliveries();
  const row = queue.claimNext();
  const running = resumeDelivery(app, row);
  await entered.promise;
  drain.beginGenerationDrain();
  assert.equal(await drain.waitForGenerationDrain(1), false);
  queue.releaseDeliveries();
  await shutdownServerAndMcp({ closeServer: async () => {}, shutdownMcp: async () => {
    pending.reject(new Error("TRANSPORT_CLOSED"));
    await running;
  } });
  assert.equal(readTerminalJob(requestId, 0), null);
  const replacement = queue.claimNext();
  assert.ok(replacement?.dispatched);
  await resumeDelivery(app, replacement);
  assert.equal(readTerminalJob(requestId, 0)?.errorCode, "GENERATION_OUTCOME_UNKNOWN");
});

for (const path of ["/api/generate", "/api/generate/multimode", "/api/node/generate", "/api/video/generate", "/api/mcp/generate"]) {
  test(`preflight drain: ${path} returns retryable 503 without retaining a new key`, async () => {
    const app = express();
    app.use(express.json());
    const ctx = { apiKey: "fixture", xaiApiKey: "fixture",
      mcpConnectionManager: { status: () => ({ state: "connected" }) } as never };
    (await import("../routes/generate.js")).registerGenerateRoutes(app, ctx);
    (await import("../routes/multimode.js")).registerMultimodeRoutes(app, ctx);
    (await import("../routes/nodes.js")).registerNodeRoutes(app, ctx);
    (await import("../routes/video.js")).registerVideoRoutes(app, ctx);
    registerMcpMediaRoutes(app, ctx);
    drain.beginGenerationDrain();
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const { port } = server.address() as import("node:net").AddressInfo;
      const provider = path.includes("video") ? "grok-api" : path.includes("mcp") ? "runway" : "api";
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST", headers: { "content-type": "application/json", "idempotency-key": "drain-key" },
        body: JSON.stringify({ prompt: "fox", provider, async: true, kind: "image", requestId: "drain-test" }),
      });
      const result = await response.json() as { code?: string; error?: { code?: string } };
      assert.equal(response.status, 503, JSON.stringify(result));
      assert.equal(result.code ?? result.error?.code, "SERVER_DRAINING");
      assert.equal((await import("../lib/jobs/idempotency.js")).lookupIdempotencyKey("drain-key"), null);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
