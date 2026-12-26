import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAUNCHD_LABEL,
  launchctlOutputIndicatesFailure,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsLauncher,
  renderWindowsTask,
  serviceStateStale,
  type ServiceState,
} from "../bin/lib/serviceTemplates.js";

// devlog/_plan/260821_260821c-stop-service-commands/020: the service artifacts
// must bake PATH (launchd/systemd hand children a minimal environment that
// silently kills the grok/oauth proxies) and IMA2_SERVICE=1, escape XML, and
// the launchctl stderr trap ("Load failed" with exit 0) must be detected.

const input = {
  nodePath: "/usr/local/bin/node",
  serverJs: "/opt/ima2 & co/server.js",
  rootDir: "/opt/ima2 & co",
  pathEnv: "/usr/local/bin:/usr/bin:/bin",
  logDir: "/home/u/.ima2/logs",
  configDir: undefined,
};

describe("renderLaunchdPlist", () => {
  const plist = renderLaunchdPlist(input);

  test("bakes PATH and IMA2_SERVICE into EnvironmentVariables", () => {
    assert.match(plist, /<key>PATH<\/key><string>\/usr\/local\/bin:\/usr\/bin:\/bin<\/string>/);
    assert.match(plist, /<key>IMA2_SERVICE<\/key><string>1<\/string>/);
  });

  test("keeps RunAtLoad + KeepAlive and the stable label", () => {
    assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
    assert.ok(plist.includes(`<string>${LAUNCHD_LABEL}</string>`));
  });

  test("XML-escapes paths with ampersands", () => {
    assert.ok(plist.includes("/opt/ima2 &amp; co/server.js"));
    assert.ok(!plist.includes("/opt/ima2 & co/server.js"));
  });

  test("carries IMA2_CONFIG_DIR only when set", () => {
    assert.ok(!plist.includes("IMA2_CONFIG_DIR"));
    const withDir = renderLaunchdPlist({ ...input, configDir: "/custom/.ima2" });
    assert.match(withDir, /<key>IMA2_CONFIG_DIR<\/key><string>\/custom\/.ima2<\/string>/);
  });
});

describe("renderSystemdUnit", () => {
  const unit = renderSystemdUnit(input);

  test("bakes PATH + IMA2_SERVICE and always restarts", () => {
    assert.match(unit, /Environment=PATH=\/usr\/local\/bin:\/usr\/bin:\/bin/);
    assert.match(unit, /Environment=IMA2_SERVICE=1/);
    assert.match(unit, /Restart=always/);
  });

  test("ExecStart pins the recorded node and server.js", () => {
    assert.match(unit, /ExecStart=\/usr\/local\/bin\/node \/opt\/ima2 & co\/server\.js/);
  });
});

describe("renderWindowsLauncher", () => {
  const winInput = {
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    serverJs: "C:\\ima2 & co\\server.js",
    rootDir: "C:\\ima2 & co",
    pathEnv: "C:\\Windows;C:\\npm",
    logDir: "C:\\Users\\jun\\.ima2\\logs",
    configDir: undefined,
  };
  const launcher = renderWindowsLauncher(winInput);

  test("bakes PATH and IMA2_SERVICE, and IMA2_CONFIG_DIR only when set", () => {
    assert.ok(launcher.includes('env("IMA2_SERVICE") = "1";'));
    assert.ok(launcher.includes('env("PATH") = "C:\\\\Windows;C:\\\\npm";'));
    assert.ok(!launcher.includes("IMA2_CONFIG_DIR"));
    const withDir = renderWindowsLauncher({ ...winInput, configDir: "D:\\설정 \u2028" });
    assert.ok(withDir.includes('env("IMA2_CONFIG_DIR") = "D:\\\\\\uc124\\uc815 \\u2028";'));
  });

  test("stays ASCII so wscript reads it the same under every code page", () => {
    assert.match(renderWindowsLauncher({ ...winInput, configDir: "D:\\설정" }), /^[\x00-\x7f]*$/);
  });

  test("hands paths to cmd.exe only through delayed expansion and logs to the config dir", () => {
    const command = /^var command = (.*)$/m.exec(launcher)?.[1] ?? "";
    assert.match(command, /\/d \/v:on \/c/);
    assert.match(command, /!IMA2_SERVICE_NODE!.*!IMA2_SERVICE_SERVER!.*1>>.*!IMA2_SERVICE_OUT!.*2>>.*!IMA2_SERVICE_ERR!/);
    assert.ok(!command.includes("ima2 & co"));
    assert.ok(launcher.includes('env("IMA2_SERVICE_OUT") = "C:\\\\Users\\\\jun\\\\.ima2\\\\logs\\\\service.out.log";'));
  });

  test("runs the server again 2 s after it exits", () => {
    assert.match(launcher, /for \(;;\) \{\r\n  shell\.Run\(command, 0, true\);\r\n  WScript\.Sleep\(2000\);\r\n\}/);
  });
});

describe("renderWindowsTask", () => {
  const xml = renderWindowsTask({ launcherPath: "C:\\Users\\a&b\\AppData\\Local\\ima2\\ima2-service.js", userId: "PC\\a&b" });

  test("starts at the user's own logon without admin rights", () => {
    assert.match(xml, /<LogonTrigger><UserId>PC\\a&amp;b<\/UserId><\/LogonTrigger>/);
    assert.match(xml, /<UserId>PC\\a&amp;b<\/UserId><LogonType>InteractiveToken<\/LogonType><RunLevel>LeastPrivilege<\/RunLevel>/);
  });

  test("has no time limit and keeps running on battery", () => {
    assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
    assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
    assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  });

  test("runs the launcher with wscript and XML-escapes its path", () => {
    assert.ok(xml.includes('<Command>%SystemRoot%\\System32\\wscript.exe</Command><Arguments>//B //Nologo //E:jscript "C:\\Users\\a&amp;b\\AppData\\Local\\ima2\\ima2-service.js"</Arguments>'));
    assert.ok(!xml.includes("a&b"));
  });
});

async function waitForLines(file: string, count: number, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lines = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : [];
    if (lines.length >= count) return lines;
    if (Date.now() > deadline) throw new Error(`${file} held ${lines.length} of ${count} server runs after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("the Windows launcher, run by cscript", { skip: process.platform !== "win32" && "needs Windows Script Host" }, () => {
  test("runs the server with the service env and cwd, logs both streams, and restarts it", async () => {
    // Every character cmd.exe or a JScript literal could misread is in the path.
    const dir = mkdtempSync(join(tmpdir(), "ima2 svc & 100%PATH% !x! ^ 'q' 설정 "));
    const server = join(dir, "server.js");
    writeFileSync(server, [
      "console.log(JSON.stringify({ script: process.argv[1], cwd: process.cwd(), service: process.env.IMA2_SERVICE, config: process.env.IMA2_CONFIG_DIR }));",
      "console.error('stderr line');",
    ].join("\n"));
    const launcher = join(dir, "launcher.js");
    writeFileSync(launcher, renderWindowsLauncher({ nodePath: process.execPath, serverJs: server, rootDir: dir, pathEnv: process.env.PATH ?? "", logDir: dir, configDir: dir }));
    const host = spawn("cscript.exe", ["//Nologo", "//E:jscript", launcher], { stdio: "ignore", windowsHide: true });
    const hostExit = once(host, "exit");
    try {
      // Two runs: the second exists only because the loop restarted an exited server.
      const runs = await waitForLines(join(dir, "service.out.log"), 2, 20_000);
      for (const run of runs) assert.deepEqual(JSON.parse(run), { script: server, cwd: dir, service: "1", config: dir });
      assert.match(readFileSync(join(dir, "service.err.log"), "utf8"), /stderr line/);
    } finally {
      // Never throws: the host may have exited already, or a server child may exit mid-kill.
      spawnSync("taskkill", ["/PID", String(host.pid), "/T", "/F"], { stdio: "ignore" });
      // Until the killed host is gone its cwd still holds the dir, and removing it fails with EPERM.
      await hostExit;
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});

describe("launchctlOutputIndicatesFailure", () => {
  test("detects the exit-0 'Load failed' trap", () => {
    assert.equal(launchctlOutputIndicatesFailure("Load failed: 5: Input/output error"), true);
    assert.equal(launchctlOutputIndicatesFailure("Bootstrap failed: 125"), true);
    assert.equal(launchctlOutputIndicatesFailure(""), false);
    assert.equal(launchctlOutputIndicatesFailure("service loaded"), false);
  });
});

describe("serviceStateStale", () => {
  const state: ServiceState = {
    version: 1,
    platform: "darwin",
    nodePath: "/old/node",
    serverJs: "/old/server.js",
    configDir: "/home/u/.ima2",
    installedAt: 0,
  };

  test("reports both drifted paths for repair", () => {
    const issues = serviceStateStale(state, { nodePath: "/new/node", serverJs: "/new/server.js" });
    assert.equal(issues.length, 2);
    assert.match(issues[0]!, /node moved/);
  });

  test("clean when paths match", () => {
    assert.deepEqual(serviceStateStale(state, { nodePath: "/old/node", serverJs: "/old/server.js" }), []);
  });
});
