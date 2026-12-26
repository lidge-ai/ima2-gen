import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dir = mkdtempSync(join(tmpdir(), "ima2-queue-server-"));
process.env.IMA2_CONFIG_DIR = dir;
process.env.IMA2_DB_PATH = join(dir, "sessions.db");
const db = await import("../lib/db.js");
const jobs = await import("../lib/inflight.js");
const queue = await import("../lib/generationQueue.js");
const children = new Set<ChildProcess>();
const calls: ServerResponse[] = [];
const proxy = createServer((req, res) => {
  req.resume();
  assert.equal(req.url, "/v1/images/generations");
  calls.push(res);
});
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
function respond(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ data: [{ b64_json: png }] }));
}
const body = { prompt: "a boat", async: true, provider: "oauth", mode: "direct" };
const post = (url: string, id: string, extra = {}, headers = {}) => fetch(url + "/api/generate", {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ ...body, requestId: id, ...extra }),
});

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(label);
}

async function boot(name: string, drainMs: number) {
  const port = (proxy.address() as { port: number }).port;
  const file = join(dir, name + ".json");
  const child = spawn(process.execPath, ["--import", "tsx", "server.ts"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
      IMA2_CONFIG_DIR: dir, IMA2_ADVERTISE_FILE: file, IMA2_DB_PATH: join(dir, "sessions.db"),
      IMA2_GENERATED_DIR: join(dir, "generated"), IMA2_NO_OAUTH_PROXY: "1", IMA2_OAUTH_PROXY_PORT: String(port),
      IMA2_PORT: "0", IMA2_HOST: "127.0.0.1", IMA2_DISABLE_UPDATE_CHECK: "1",
      IMA2_GENERATION_DRAIN_MS: String(drainMs), IMA2_RESET_DISPATCH_DISABLED: "1" },
  });
  children.add(child);
  child.stdout.resume();
  child.stderr.resume();
  child.once("exit", () => children.delete(child));
  let url = "";
  await until(() => {
    assert.equal(child.exitCode, null, "server exited before advertising");
    try { url = JSON.parse(readFileSync(file, "utf8")).url; } catch { return false; }
    return Boolean(url);
  }, "server did not listen", 30000);
  assert.equal((await fetch(url + "/api/health")).status, 200);
  return { child, file, url };
}

async function stop(server: Awaited<ReturnType<typeof boot>>, signal: boolean) {
  const exited = once(server.child, "exit");
  if (signal && process.platform !== "win32") server.child.kill("SIGTERM");
  else {
    const nonce = JSON.parse(readFileSync(server.file, "utf8")).adminNonce;
    const res = await fetch(server.url + "/api/admin/stop", { method: "POST", headers: { "x-ima2-admin-nonce": nonce } });
    assert.equal(res.status, 202);
  }
  assert.equal((await exited)[0], 0);
}

function seed(id: string, running: boolean) {
  const started = jobs.startJob({ requestId: id, kind: "classic", prompt: body.prompt,
    delivery: { body: { ...body, presetIds: [] }, provider: "oauth" } });
  assert.ok(started?.ok && started.owner);
  if (running) queue.startDelivery(id, started.owner);
}

test("two real servers share recovery, handle duplicate POSTs and drain admin stop and SIGTERM", { timeout: 110000 }, async () => {
  try {
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    seed("queued", false); seed("running", true);
    queue.releaseDeliveries();
    db.closeDb();
    const [one, two] = await Promise.all([boot("one", 2000), boot("two", 600)]);
    await until(() => calls.length >= 2, "both jobs must reach the local proxy");
    assert.equal(calls.length, 2);
    calls.forEach(respond);
    await until(() => jobs.listTerminalJobs().length === 2, "recovered jobs must settle");
    assert.deepEqual(jobs.listTerminalJobs().map(j => j.status), ["completed", "completed"]);
    const key = { "Idempotency-Key": "owned-queue-fixture" };
    assert.equal((await post(one.url, "drain", {}, key)).status, 202);
    await until(() => calls.length === 3, "live job");
    const replay = await post(two.url, "drain");
    assert.equal(replay.status, 202);
    assert.equal((await replay.json() as { idempotentReplay: boolean }).idempotentReplay, true);
    assert.equal((await post(two.url, "drain", { prompt: "different" })).status, 409);
    assert.equal((await post(two.url, "other", {}, key)).status, 202);
    const closing = stop(one, false);
    await delay(150);
    assert.equal((await post(one.url, "denied")).status, 503);
    respond(calls[2]);
    await closing;
    assert.equal((await post(two.url, "other", {}, key)).status, 200);
    assert.equal((await post(two.url, "drain")).status, 200);
    assert.equal(calls.length, 3);
    await verifyTimeout(two);
  } finally {
    for (const child of children) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }
    proxy.closeAllConnections();
    proxy.close();
    db.closeDb();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function verifyTimeout(two: Awaited<ReturnType<typeof boot>>) {
  assert.equal((await post(two.url, "timeout")).status, 202);
  await until(() => calls.length === 4, "blocked upstream");
  const start = Date.now();
  await stop(two, true);
  assert.ok(Date.now() - start >= 500, "must wait for the drain deadline");
  const three = await boot("three", 600);
  await until(() => jobs.listTerminalJobs().some(j => j.requestId === "timeout" &&
    j.errorCode === "GENERATION_OUTCOME_UNKNOWN"), "must mark uncertain work without charging again");
  assert.equal((await post(three.url, "timeout")).status, 200);
  assert.equal(calls.length, 4);
  await stop(three, false);
}
