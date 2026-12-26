import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  inspectManager,
  parseLaunchctlPrint,
  parseServiceConfigDir,
  parseSystemctlShow,
  parseTaskQuery,
  serviceOwnership,
  WINDOWS_TASK_QUERY,
  windowsLauncherPath,
  type ManagerState,
} from "../bin/lib/serviceManager.ts";
import { renderWindowsLauncher } from "../bin/lib/serviceTemplates.ts";

// devlog/_plan/260929_background_runtime/000 C1: a failed manager query is
// "unknown", never "no service" — otherwise stop kills what KeepAlive restarts.

const LAUNCHCTL = `gui/501/com.ima2.server = {
	active count = 1
	path = /Users/me/Library/LaunchAgents/com.ima2.server.plist
	state = running
	program = /usr/local/bin/node
	pid = 4242
}`;

test("launchctl print output yields pid and running state", () => {
  assert.deepEqual(parseLaunchctlPrint(LAUNCHCTL), { pid: 4242, active: true });
  assert.deepEqual(parseLaunchctlPrint("\tstate = not running\n"), { pid: null, active: false });
  assert.equal(parseLaunchctlPrint("garbage"), null);
});

test("systemctl show output yields MainPID and ActiveState", () => {
  assert.deepEqual(parseSystemctlShow("MainPID=77\nActiveState=active\n"), { pid: 77, active: true });
  assert.deepEqual(parseSystemctlShow("MainPID=0\nActiveState=inactive\n"), { pid: null, active: false });
  assert.equal(parseSystemctlShow("nothing"), null);
});

test("inspectManager distinguishes absent, bound and unknown", () => {
  const ok = (stdout: string) => () => ({ ok: true, stdout, stderr: "" });
  const fail = (stderr: string) => () => ({ ok: false, stdout: "", stderr });
  assert.deepEqual(inspectManager({ platform: "darwin", exists: () => false }), { state: "absent" });
  assert.deepEqual(inspectManager({ platform: "darwin", exists: () => true, run: fail("Could not find service") }), { state: "absent" });
  assert.equal(inspectManager({ platform: "darwin", exists: () => true, run: fail("Operation not permitted") }).state, "unknown");
  const readFile = () => "Environment=IMA2_CONFIG_DIR=/srv/ima2\n";
  assert.deepEqual(inspectManager({ platform: "darwin", exists: () => true, run: ok(LAUNCHCTL), readFile }), { state: "bound", kind: "launchd", pid: 4242, active: true, configDir: "/srv/ima2" });
  assert.deepEqual(inspectManager({ platform: "linux", exists: () => true, run: ok("MainPID=9\nActiveState=active"), readFile: () => { throw new Error("EACCES"); } }), { state: "bound", kind: "systemd", pid: 9, active: true, configDir: null });
  assert.equal(inspectManager({ platform: "linux", exists: () => true, run: fail("Failed to connect to bus") }).state, "unknown");
  assert.deepEqual(inspectManager({ platform: "win32", exists: () => false }), { state: "absent" });
});

const LAUNCHER_INPUT = {
  nodePath: "C:\\Program Files\\nodejs\\node.exe",
  serverJs: "C:\\ima2\\server.js",
  rootDir: "C:\\ima2",
  pathEnv: "C:\\Windows",
  logDir: "D:\\설정 & 100%\\logs",
};

test("the Task Scheduler query output yields the server pid and running state", () => {
  assert.deepEqual(parseTaskQuery("State=4\r\nServerPID=4242\r\n"), { pid: 4242, active: true });
  assert.deepEqual(parseTaskQuery("State=3\r\n"), { pid: null, active: false });
  assert.equal(parseTaskQuery("garbage"), null);
});

test("inspectManager on win32 reads the logon task through the encoded query", () => {
  const ok = (stdout: string) => () => ({ ok: true, stdout, stderr: "" });
  const checked: string[] = [];
  assert.deepEqual(inspectManager({ platform: "win32", exists: (p) => { checked.push(p); return false; } }), { state: "absent" });
  assert.deepEqual(checked, [windowsLauncherPath()]);
  // A launcher whose task was deleted is a dormant registration.
  assert.deepEqual(inspectManager({ platform: "win32", exists: () => true, run: ok("Registered=0\r\n") }), { state: "absent" });
  const failed = inspectManager({ platform: "win32", exists: () => true, run: () => ({ ok: false, stdout: "", stderr: "Access is denied" }) });
  assert.equal(failed.state, "unknown");
  assert.equal(inspectManager({ platform: "win32", exists: () => true, run: ok("") }).state, "unknown");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const launcher = renderWindowsLauncher({ ...LAUNCHER_INPUT, configDir: "D:\\설정 & 100%" });
  const run = (cmd: string, args: string[]) => { calls.push({ cmd, args }); return { ok: true, stdout: "State=4\r\nServerPID=77\r\n", stderr: "" }; };
  assert.deepEqual(inspectManager({ platform: "win32", exists: () => true, run, readFile: () => launcher }),
    { state: "bound", kind: "task-scheduler", pid: 77, active: true, configDir: "D:\\설정 & 100%" });
  assert.equal(calls[0]?.cmd, "powershell.exe");
  assert.deepEqual(calls[0]?.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  assert.equal(Buffer.from(calls[0]?.args[3] ?? "", "base64").toString("utf16le"), WINDOWS_TASK_QUERY);
});

test("service ownership needs the manager to report the runtime's own pid", () => {
  const bound = (pid: number | null, active = true): ManagerState => ({ state: "bound", kind: "launchd", pid, active, configDir: null });
  assert.equal(serviceOwnership({ pid: 5 }, bound(5)), "managed");
  // A pre-upgrade service server does not report its launcher: the pid match still decides.
  assert.equal(serviceOwnership({ pid: 5, launcher: null }, bound(5)), "managed");
  // A desktop server beside a dormant or unrelated service registration is not the service's.
  assert.equal(serviceOwnership({ pid: 5, launcher: "desktop" }, bound(null, false)), "unmanaged");
  assert.equal(serviceOwnership({ pid: 5, launcher: "desktop" }, bound(9)), "unmanaged");
  // A server claiming the service launcher without a matching manager is ambiguous.
  assert.equal(serviceOwnership({ pid: 5, launcher: "service" }, bound(9)), "unknown");
  assert.equal(serviceOwnership({ pid: 5, launcher: "service" }, { state: "absent" }), "unknown");
  assert.equal(serviceOwnership({ pid: 5 }, { state: "unknown", reason: "x" }), "unknown");
  assert.equal(serviceOwnership({ pid: 5 }, { state: "absent" }), "unmanaged");
});

test("the service's config dir comes from the plist, unit or launcher, else the default", () => {
  assert.equal(parseServiceConfigDir("<key>IMA2_CONFIG_DIR</key><string>/a &amp; b</string>"), "/a & b");
  assert.equal(parseServiceConfigDir("Environment=IMA2_CONFIG_DIR=/srv/ima2\n"), "/srv/ima2");
  assert.equal(parseServiceConfigDir(renderWindowsLauncher({ ...LAUNCHER_INPUT, configDir: "D:\\설정 & 100%" })), "D:\\설정 & 100%");
  assert.equal(parseServiceConfigDir(renderWindowsLauncher(LAUNCHER_INPUT), "C:\\Users\\me"), join("C:\\Users\\me", ".ima2"));
  assert.equal(parseServiceConfigDir("<key>IMA2_SERVICE</key><string>1</string>", "/home/me"), join("/home/me", ".ima2"));
});

test("Windows uninstall preserves both artifacts when Task Scheduler refuses deletion", async (t) => {
  const { default: processes } = await import("node:child_process");
  const { syncBuiltinESMExports } = await import("node:module");
  const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ima2-task-"));
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = dir;
  const calls: string[] = [];
  const fake = t.mock.method(processes, "execFileSync", (_cmd: string, args: string[]) => {
    calls.push(args[0]!);
    if (args[0] === "/Delete") throw new Error("Access denied");
    return "";
  });
  syncBuiltinESMExports();
  try {
    const { deleteTask } = await import("../bin/lib/serviceWindows.js");
    const launcher = windowsLauncherPath();
    const xml = join(dirname(launcher), "ima2-service.xml");
    mkdirSync(dirname(launcher), { recursive: true });
    for (const file of [launcher, xml]) writeFileSync(file, "original");
    assert.throws(() => deleteTask(), /Access denied/);
    assert.ok(existsSync(launcher) && existsSync(xml));
    assert.deepEqual(calls, ["/Delete"]);
    deleteTask((_cmd, args) => {
      assert.deepEqual(args, ["/Delete", "/F", "/TN", "ima2-server"]);
      return { ok: true, stdout: "", stderr: "" };
    });
    assert.ok(!existsSync(launcher) && !existsSync(xml));
  } finally {
    fake.mock.restore();
    syncBuiltinESMExports();
    if (old === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = old;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Windows mutations reject a name collision, an unreadable query and a different profile", async () => {
  const { checkedTask } = await import("../bin/lib/serviceWindows.js");
  const { queryWindowsTask } = await import("../bin/lib/serviceManager.js");
  const launcher = renderWindowsLauncher({ ...LAUNCHER_INPUT, configDir: "/mine" });
  const query = (stdout: string) => queryWindowsTask(() => ({ ok: true, stdout, stderr: "" }), () => launcher);
  assert.throws(() => checkedTask("/mine", query("ForeignTask=1"), launcher), /another launcher/);
  assert.throws(() => checkedTask("/mine", query("State=0"), launcher), /no task state/);
  assert.throws(() => checkedTask("/mine", query("State=4\nServerPID=1\nServerPID=2"), launcher), /no task state/);
  assert.throws(() => checkedTask("/other", query("State=3"), launcher), /config directory/);
  assert.throws(() => checkedTask("/mine", query("State=3"), "garbage"), /config directory/);
  assert.equal(checkedTask("/mine", query("State=3"), launcher).state, "bound");
  assert.equal(checkedTask("/mine", query("Registered=0"), launcher).state, "absent");
});
