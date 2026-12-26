import assert from "node:assert/strict";
import processes from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { service } from "../bin/commands/service.ts";
import { windowsLauncherPath } from "../bin/lib/serviceManager.ts";
import { renderWindowsLauncher } from "../bin/lib/serviceTemplates.ts";

const child = { pid: 4242, launcher: "service", bootId: "boot-a", port: 3333, adminNonce: "fixture" };
const starting = "State=4";
const running = "State=4\nServerPID=4242";
const ready = "State=3";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ima2-stop-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const env = process.env;
  const code = process.exitCode;
  const file = join(dir, "server.json");
  process.env = { ...env, LOCALAPPDATA: dir, IMA2_CONFIG_DIR: dir, IMA2_ADVERTISE_FILE: file };
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", platform);
    process.env = env;
    process.exitCode = code;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const launcher = windowsLauncherPath();
  mkdirSync(dirname(launcher), { recursive: true });
  const files = [launcher, join(dirname(launcher), "ima2-service.xml"), join(dir, "service-state.json")];
  const render = (configDir: string) => renderWindowsLauncher({
    configDir, nodePath: "node.exe", serverJs: "server.js", rootDir: dir, logDir: dir, pathEnv: "",
  });
  for (const f of files) writeFileSync(f, f === launcher ? render(dir) : "original");
  const fx = {
    file, files, launcher, render, calls: [] as string[], alive: false, ended: false, queries: 0,
    advertise: (entry = child) => { fx.alive = true; writeFileSync(file, JSON.stringify(entry)); },
    query: () => running, afterEnd: () => ready, health: child, exits: true, denied: false, probeDenied: false,
  };
  mockWindows(t, fx);
  return fx;
}

function mockWindows(t: TestContext, fx: ReturnType<typeof fixture>) {
  t.mock.method(processes, "execFileSync", (cmd: string, args: string[]) => {
    if (cmd === "powershell.exe") {
      fx.queries++;
      return fx.ended ? fx.afterEnd() : fx.query();
    }
    assert.equal(cmd, "schtasks.exe");
    fx.calls.push(args[0]);
    if (args[0] === "/End") {
      if (fx.denied) throw new Error("Access denied");
      fx.ended = true;
    }
    return "";
  });
  syncBuiltinESMExports();
  t.mock.method(process, "kill", (pid: number, signal: unknown) => {
    if (signal !== 0) fx.calls.push(String(signal) + ":" + pid);
    if (fx.probeDenied) throw Object.assign(new Error("Access denied"), { code: "EPERM" });
    if (!fx.alive) throw Object.assign(new Error("exited"), { code: "ESRCH" });
    return true;
  });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/api/health")) return Response.json({ ok: true, ...fx.health });
    fx.calls.push(new URL(url).pathname);
    if (fx.exits) fx.alive = false;
    return new Response(null, { status: 202 });
  });
  // Advance bounded retries without waiting for a real scheduler or process.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (cb: () => void, ms: number) => {
    if (ms <= 500) { now += ms; queueMicrotask(cb); }
    return 0;
  });
}

async function invoke(command: string) {
  process.exitCode = 0;
  try { await service([command]); }
  catch (error) {
    // dieWithError unwinds the CLI with an exit marker.
    if (typeof error !== "symbol" || !Number(process.exitCode)) throw error;
  }
  return Number(process.exitCode);
}

for (const command of ["stop", "uninstall"]) {
  const deleting = command === "uninstall";
  for (const timing of ["already advertised", "spawned after query"]) {
    test(command + " waits for the scheduler to identify a child " + timing, async (t) => {
      const fx = fixture(t);
      if (timing === "already advertised") fx.advertise();
      fx.query = () => {
        if (fx.queries === 1) {
          // The first snapshot predates the spawn, even if no second query is made.
          fx.alive = true;
          return starting;
        }
        if (timing === "spawned after query" && fx.queries === 2) return running;
        fx.advertise();
        return running;
      };
      assert.equal(await invoke(command), 0);
      assert.equal(fx.alive, false, "reported success with a live child");
      assert.deepEqual(fx.calls, ["/End", "/api/admin/stop", ...(deleting ? ["/Delete"] : [])]);
      for (const file of fx.files) assert.equal(existsSync(file), !deleting);
    });
  }

  for (const scenario of ["no PID", "no child yet", "wrong PID", "desktop", "wrong profile", "other boot",
    "query failed", "PID changed", "task still running", "child still running", "orphan", "new boot after end",
    "end denied", "probe denied", "foreign PID during end", "respawned"]) {
    test(command + " preserves registration and files on uncertainty: " + scenario, async (t) => {
      const fx = fixture(t);
      if (scenario !== "no child yet") fx.advertise();
      if (scenario === "no PID" || scenario === "no child yet") fx.query = () => starting;
      if (scenario === "wrong PID") fx.query = () => "State=4\nServerPID=5151";
      if (scenario === "desktop") fx.advertise({ ...child, launcher: "desktop" });
      if (scenario === "wrong profile") writeFileSync(fx.launcher, fx.render(join(dirname(fx.file), "other")));
      if (scenario === "other boot") fx.health = { ...child, bootId: "boot-b" };
      if (scenario === "query failed") fx.query = () => fx.queries === 1 ? starting : "ForeignTask=1";
      if (scenario === "PID changed") fx.query = () => fx.queries === 1 ? running : "State=4\nServerPID=5151";
      if (scenario === "orphan") fx.query = () => ready;
      if (scenario === "new boot after end") fx.afterEnd = () => {
        fx.health = { ...child, bootId: "boot-b" };
        return ready;
      };
      if (scenario === "task still running") fx.afterEnd = () => running;
      if (scenario === "end denied") fx.denied = true;
      if (scenario === "probe denied") fx.probeDenied = true;
      if (scenario === "foreign PID during end") fx.afterEnd = () => "State=4\nServerPID=5151";
      if (scenario === "respawned") fx.afterEnd = () => fx.alive ? ready : running;
      if (scenario === "child still running") fx.exits = false;
      const originals = fx.files.map(f => readFileSync(f, "utf8"));
      assert.notEqual(await invoke(command), 0);
      assert.deepEqual(fx.files.map(f => readFileSync(f, "utf8")), originals);
      assert.ok(fx.queries <= 40, "bounded scheduler retries");
      if (scenario === "no PID") assert.ok(fx.queries > 2, "wait for a late manager PID");
      if (scenario === "child still running" || scenario === "respawned") assert.deepEqual(fx.calls.slice(0, 2), ["/End", "/api/admin/stop"]);
      else assert.deepEqual(fx.calls, ["task still running", "new boot after end", "end denied", "foreign PID during end"].includes(scenario) ? ["/End"] : []);
      assert.ok(!fx.calls.includes("/Delete"));
    });
  }

  test(command + " handles an idle registration without a server", async (t) => {
    const fx = fixture(t);
    fx.query = () => ready;
    assert.equal(await invoke(command), 0);
    assert.deepEqual(fx.calls, deleting ? ["/Delete"] : []);
    for (const file of fx.files) assert.equal(existsSync(file), !deleting);
  });

  test(command + " remains idempotent for a ready task beside a desktop server", async (t) => {
    const fx = fixture(t);
    fx.query = () => ready;
    fx.advertise({ ...child, launcher: "desktop" });
    assert.equal(await invoke(command), 0);
    assert.deepEqual(fx.calls, deleting ? ["/Delete"] : []);
    assert.ok(existsSync(fx.file));
  });
}
