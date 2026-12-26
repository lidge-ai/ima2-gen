import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clearServerBinding, fetchServerUrl, resolveServer } from "../lib/client.js";
import { dieWithError } from "../lib/output.js";
import {
  LAUNCHD_LABEL,
  SYSTEMD_UNIT,
  WINDOWS_TASK,
  launchctlOutputIndicatesFailure,
  renderLaunchdPlist,
  renderSystemdUnit,
  serviceStateStale,
  type ServiceState,
} from "../lib/serviceTemplates.js";
import {
  defaultRunner as run,
  guiDomain,
  inspectManager,
  launchdPlistPath as plistPath,
  systemdUnitPath as unitPath,
  windowsLauncherPath as launcherPath,
  type ManagerState,
  type RunResult,
} from "../lib/serviceManager.js";
import { checkedTask, deleteTask, endTask, registerTask, removeWindowsArtifacts, runTask } from "../lib/serviceWindows.js";
import {
  corroborateByStartTime,
  escalateKill,
  gracefulStop,
  isProcessAlive,
  verifyServerIdentity,
  waitForExit,
  type AdvertiseEntry,
} from "../../lib/processControl.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");
const MANAGER_NAME: Partial<Record<NodeJS.Platform, string>> = { darwin: "launchd", win32: "Task Scheduler logon task" };

function configDir(): string {
  return process.env.IMA2_CONFIG_DIR || join(homedir(), ".ima2");
}
function stateFile(): string {
  return join(configDir(), "service-state.json");
}
function logDir(): string {
  return join(configDir(), "logs");
}
function advertisePath(): string {
  return process.env.IMA2_ADVERTISE_FILE || join(configDir(), "server.json");
}

function readState(): ServiceState | null {
  try {
    return JSON.parse(readFileSync(stateFile(), "utf-8")) as ServiceState;
  } catch {
    return null;
  }
}

function currentPaths() {
  return { nodePath: process.execPath, serverJs: join(ROOT, "server.js") };
}

function renderInput() {
  const cur = currentPaths();
  return {
    nodePath: cur.nodePath,
    serverJs: cur.serverJs,
    rootDir: ROOT,
    pathEnv: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    logDir: logDir(),
    configDir: process.env.IMA2_CONFIG_DIR,
  };
}

function writeState(): void {
  const cur = currentPaths();
  const state: ServiceState = {
    version: 1,
    platform: process.platform,
    nodePath: cur.nodePath,
    serverJs: cur.serverJs,
    configDir: configDir(),
    installedAt: Date.now(),
  };
  mkdirSync(dirname(stateFile()), { recursive: true });
  writeFileSync(stateFile(), JSON.stringify(state, null, 2));
}

function readAdvertise(): AdvertiseEntry | null {
  try {
    return JSON.parse(readFileSync(advertisePath(), "utf-8")) as AdvertiseEntry;
  } catch {
    return null;
  }
}

async function waitForHealth(timeoutMs: number): Promise<{ ok: boolean; entry: AdvertiseEntry | null }> {
  clearServerBinding();
  const explicitTarget = process.env.IMA2_SERVER;
  let lastSelectionError: unknown;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entry = readAdvertise();
    try {
      if (explicitTarget !== undefined) {
        const selected = await resolveServer({ serverFlag: explicitTarget });
        // Only a matching advertisement can describe the selected service.
        return { ok: true, entry: entry?.url?.replace(/\/$/, "") === selected.base ? entry : { url: selected.base } };
      }
      if (entry?.url) {
        const r = await fetchServerUrl(`${String(entry.url).replace(/\/$/, "")}/api/health`, { headers: { connection: "close" } });
        if (r.ok) return { ok: true, entry };
      }
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code !== "NETWORK_FAILED" && code !== "SERVER_UNREACHABLE") throw error;
      if (explicitTarget !== undefined) lastSelectionError = error;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (lastSelectionError) throw lastSelectionError;
  return { ok: false, entry: readAdvertise() };
}

function reportProviderLiveness(entry: AdvertiseEntry | null): void {
  if (!entry) return;
  const oauth = (entry as { oauth?: { status?: string } }).oauth;
  const grok = (entry as { grok?: { auth?: string } }).grok;
  if (oauth?.status && oauth.status !== "ready" && oauth.status !== "disabled") {
    console.log(`  Warning: GPT OAuth status is "${oauth.status}" — check 'ima2 service logs'.`);
  }
  // The service runs under its own HOME, so it can read a different
  // ~/.progrok/auth.json than the terminal the user logged in from.
  if (grok?.auth === "none") {
    console.log("  Warning: Grok is not logged in under the service environment.");
    console.log("  Run: ima2 grok login");
  }
}

// ── macOS (launchd) ──

async function macInstall(): Promise<boolean> {
  mkdirSync(logDir(), { recursive: true });
  mkdirSync(dirname(plistPath()), { recursive: true });
  writeFileSync(plistPath(), renderLaunchdPlist(renderInput()));
  const boot = await macBootstrapWithRetry();
  if (!boot.ok || launchctlOutputIndicatesFailure(boot.stderr)) {
    const legacy = run("/bin/launchctl", ["load", "-w", plistPath()]);
    if (!legacy.ok || launchctlOutputIndicatesFailure(legacy.stderr)) {
      console.error(`  launchctl could not load the service: ${boot.stderr || legacy.stderr || "unknown"}`);
      return false;
    }
  }
  writeState();
  return true;
}

async function macBootout(): Promise<boolean> {
  run("/bin/launchctl", ["bootout", `${guiDomain()}/${LAUNCHD_LABEL}`]);
  // bootout is asynchronous: bootstrapping again while the old job is still
  // draining fails with "Bootstrap failed: 5: Input/output error" (hit live
  // during 040 verification — restart left the service unregistered). Wait for
  // the registration to actually disappear before letting a start proceed.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && macRegistered()) {
    await new Promise((r) => setTimeout(r, 200));
  }
  // Honest outcome: a job still registered after the drain window is a FAILED
  // bootout, not a success to report (audit P2).
  return !macRegistered();
}

async function macBootstrapWithRetry(): Promise<RunResult> {
  let last: RunResult = { ok: false, stdout: "", stderr: "never attempted" };
  for (let attempt = 0; attempt < 3; attempt++) {
    last = run("/bin/launchctl", ["bootstrap", guiDomain(), plistPath()]);
    const failed = !last.ok || launchctlOutputIndicatesFailure(last.stderr);
    if (!failed && macRegistered()) return { ...last, ok: true };
    await new Promise((r) => setTimeout(r, 1000));
    if (macRegistered()) return { ...last, ok: true };
  }
  return last;
}

function macRegistered(): boolean {
  const r = run("/bin/launchctl", ["print", `${guiDomain()}/${LAUNCHD_LABEL}`]);
  return r.ok;
}

// ── Linux (systemd user unit) ──

function linuxInstall(): boolean {
  mkdirSync(logDir(), { recursive: true });
  mkdirSync(dirname(unitPath()), { recursive: true });
  writeFileSync(unitPath(), renderSystemdUnit(renderInput()));
  const reload = run("systemctl", ["--user", "daemon-reload"]);
  if (!reload.ok) {
    console.error(`  systemctl daemon-reload failed: ${reload.stderr}`);
    return false;
  }
  const enable = run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]);
  if (!enable.ok) {
    console.error(`  systemctl enable --now failed: ${enable.stderr}`);
    return false;
  }
  writeState();
  return true;
}

// ── Windows (Task Scheduler logon task) ──

function winInstall(replace: boolean): boolean {
  mkdirSync(logDir(), { recursive: true });
  const r = registerTask(renderInput(), replace);
  if (!r.ok) {
    console.error(`  schtasks could not register or run the task: ${r.stderr.trim() || r.stdout.trim() || "unknown"}`);
    return false;
  }
  writeState();
  return true;
}

function describeTask(m: ManagerState): string {
  if (m.state === "absent") return "✗ not registered";
  if (m.state === "unknown") return `unknown (${m.reason})`;
  return m.active ? `✓ running (server pid ${m.pid ?? "starting"})` : "registered, not running";
}

// ── shared flows ──

/**
 * Stop whatever server the advertise file names — same doctrine as
 * `ima2 stop` (audit blocker 2): graceful admin-API first, identity-verified
 * signals second, and NEVER a signal to a pid we cannot corroborate.
 */
async function stopLiveServer(entry = readAdvertise()): Promise<void> {
  if (!entry?.pid) return;
  const pid = Number(entry.pid);
  if (!isProcessAlive(pid)) {
    try { unlinkSync(advertisePath()); } catch { /* gone already */ }
    return;
  }
  const identity = await verifyServerIdentity(entry);
  if (identity === "mismatch") {
    console.log(`  Note: a different server answers where pid ${pid} was advertised; leaving it alone.`);
    try { unlinkSync(advertisePath()); } catch { /* stale */ }
    return;
  }
  if (identity === "unreachable") {
    const corroboration = corroborateByStartTime(pid, Number(entry.startedAt) || undefined);
    if (corroboration !== "corroborated") {
      console.log(`  Note: pid ${pid} could not be identified as the ima2 server; not signalling it.`);
      if (corroboration === "recycled") { try { unlinkSync(advertisePath()); } catch { /* stale */ } }
      return;
    }
  }
  if (identity === "match" && (await gracefulStop(entry)) && (await waitForExit(pid, 8000))) {
    try { unlinkSync(advertisePath()); } catch { /* server removed it */ }
    return;
  }
  await escalateKill(pid);
  try { unlinkSync(advertisePath()); } catch { /* gone */ }
}

function refuseOtherServer(ownedPid: number | null = null): void {
  const pid = Number(readAdvertise()?.pid);
  if (pid > 0 && pid !== ownedPid && isProcessAlive(pid)) throw new Error("Another server is running. Stop it before starting the service.");
}

async function install(): Promise<void> {
  const windows = process.platform === "win32";
  const replace = windows && await stopWindowsTask();
  if (windows) refuseOtherServer();
  else await stopLiveServer();
  const ok = process.platform === "darwin" ? await macInstall() : windows ? winInstall(replace) : linuxInstall();
  if (!ok) { process.exitCode = 1; return; }
  console.log(`\n  Service installed (${MANAGER_NAME[process.platform] ?? "systemd user unit"}).`);
  const health = await waitForHealth(12_000);
  if (health.ok) {
    console.log(`  Server is up at ${health.entry?.url} (pid ${health.entry?.pid}).`);
    reportProviderLiveness(health.entry);
  } else {
    console.log("  Service registered but the server has not answered /api/health yet.");
    console.log("  Inspect: ima2 service logs\n");
    process.exitCode = 1;
    return;
  }
  console.log("");
}

async function uninstall(): Promise<void> {
  if (process.platform === "darwin") {
    const drained = await macBootout();
    if (!drained) {
      console.error("  Warning: launchctl still reports the job registered; artifacts removed anyway.");
    }
    try { unlinkSync(plistPath()); } catch { /* absent is fine */ }
  } else if (process.platform === "linux") {
    run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
    try { unlinkSync(unitPath()); } catch { /* absent is fine */ }
    run("systemctl", ["--user", "daemon-reload"]);
  } else if (process.platform === "win32") {
    if (await stopWindowsTask()) deleteTask();
    else removeWindowsArtifacts();
  }
  try { unlinkSync(stateFile()); } catch { /* absent is fine */ }
  if (process.platform !== "win32") await stopLiveServer();
  console.log(process.platform === "win32" ? "\n  Windows login service removed.\n" : "\n  Service uninstalled. Server stopped.\n");
}

async function start(): Promise<void> {
  if (process.platform === "darwin") {
    if (!existsSync(plistPath())) {
      console.error("\n  No service installed. Run 'ima2 service install' first.\n");
      process.exitCode = 1;
      return;
    }
    const boot = await macBootstrapWithRetry();
    if (!boot.ok && !macRegistered()) {
      console.error(`\n  launchctl bootstrap failed: ${boot.stderr}\n`);
      process.exitCode = 1;
      return;
    }
  } else if (process.platform === "linux") {
    run("systemctl", ["--user", "start", SYSTEMD_UNIT]);
  } else if (process.platform === "win32") {
    const task = checkedTask(configDir());
    refuseOtherServer(task.state === "bound" ? task.pid : null);
    const r = task.state === "bound" ? runTask() : null;
    if (!r?.ok) {
      console.error(r ? `\n  schtasks /Run failed: ${r.stderr.trim() || "unknown"}\n` : "\n  No service installed. Run 'ima2 service install' first.\n");
      process.exitCode = 1;
      return;
    }
  }
  const health = await waitForHealth(12_000);
  if (!health.ok && process.platform === "win32") process.exitCode = 1;
  console.log(health.ok ? `\n  Service started — ${health.entry?.url}\n` : "\n  Start issued; server not answering yet. See 'ima2 service logs'.\n");
}

/** End the loop first. Only its own advertised child may be stopped. */
async function stopWindowsTask(): Promise<boolean> {
  const task = checkedTask(configDir());
  if (task.state === "absent") return false;
  if (!task.active) return true;
  const entry = readAdvertise();
  if (task.pid && Number(entry?.pid) !== task.pid) throw new Error("Cannot confirm the Windows service PID.");
  const result = endTask();
  if (!result.ok) throw new Error("schtasks /End failed: " + (result.stderr || result.stdout || "unknown error").trim());
  if (task.pid) {
    await stopLiveServer(entry);
    if (isProcessAlive(task.pid)) throw new Error("The Windows service process is still running.");
  }
  return true;
}

/** Stop the manager for the CLI and desktop takeover. Windows also needs to stop its child. */
export async function stopServiceManager(): Promise<{ ok: boolean; message: string }> {
  if (process.platform === "win32") {
    try {
      if (!await stopWindowsTask()) return { ok: false, message: "No Windows service is registered." };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    return { ok: true, message: "Service stopped (the logon task stays registered; 'ima2 service start' runs it again)." };
  }
  if (process.platform === "darwin") {
    if (!(await macBootout())) {
      return {
        ok: false,
        message: `launchctl bootout did not take — the job is still registered. Inspect: launchctl print gui/$UID/${LAUNCHD_LABEL}`,
      };
    }
  } else if (process.platform === "linux") {
    const r = run("systemctl", ["--user", "stop", SYSTEMD_UNIT]);
    if (!r.ok) return { ok: false, message: `systemctl --user stop failed: ${r.stderr.trim() || "unknown error"}` };
  }
  return { ok: true, message: "Service stopped (registration removed until 'ima2 service start')." };
}

async function stopSvc(): Promise<void> {
  const result = await stopServiceManager();
  if (!result.ok) {
    console.error(`\n  ${result.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (process.platform !== "win32") await stopLiveServer();
  console.log(`\n  ${result.message}\n`);
}

async function status(): Promise<void> {
  const state = readState();
  const installedArtifact = process.platform === "darwin" ? plistPath() : process.platform === "win32" ? launcherPath() : unitPath();
  const artifactExists = existsSync(installedArtifact);
  console.log("\n  ima2 service status\n");
  console.log(`  Artifact: ${installedArtifact} ${artifactExists ? "✓" : "✗ (not installed)"}`);
  if (process.platform === "darwin") {
    console.log(`  launchd registration: ${macRegistered() ? "✓ loaded" : "✗ not loaded"}`);
  } else if (process.platform === "linux") {
    const st = run("systemctl", ["--user", "is-active", SYSTEMD_UNIT]);
    console.log(`  systemd unit: ${st.stdout.trim() || st.stderr.trim()}`);
    const linger = run("loginctl", ["show-user", process.env.USER || "", "--property=Linger"]);
    if (linger.ok && linger.stdout.includes("Linger=no")) {
      console.log("  Note: lingering is off — the service stops when you log out.");
      console.log("  Enable with: loginctl enable-linger $USER");
    }
  } else if (process.platform === "win32") {
    console.log(`  Task Scheduler (${WINDOWS_TASK}): ${describeTask(inspectManager())}`);
  }
  if (state) {
    const stale = serviceStateStale(state, { ...currentPaths(), configDir: configDir() });
    console.log(`  Installed: ${new Date(state.installedAt).toLocaleString()} (node ${state.nodePath})`);
    for (const issue of stale) console.log(`  Stale: ${issue} — run 'ima2 service repair'`);
  } else {
    console.log("  State file: none");
  }
  const entry = readAdvertise();
  if (entry?.pid && isProcessAlive(Number(entry.pid))) {
    console.log(`  Live server: pid ${entry.pid} at ${entry.url}`);
    reportProviderLiveness(entry);
  } else {
    console.log("  Live server: none");
  }
  console.log("");
}

function logs(args: string[]): void {
  const nFlag = args.indexOf("-n");
  const n = Math.max(1, (nFlag >= 0 ? Number(args[nFlag + 1]) : NaN) || 50);
  if (process.platform === "linux") {
    const r = run("journalctl", ["--user", "-u", SYSTEMD_UNIT, "-n", String(n), "--no-pager"]);
    console.log(r.stdout || r.stderr);
    return;
  }
  for (const f of ["service.out.log", "service.err.log"]) {
    const p = join(logDir(), f);
    if (!existsSync(p)) continue;
    console.log(`\n── ${p} (last ${n} lines) ──`);
    const lines = readFileSync(p, "utf-8").split("\n");
    console.log(lines.slice(-n).join("\n"));
  }
  console.log("");
}

async function repair(): Promise<void> {
  if (!readState() && !existsSync(plistPath()) && !existsSync(unitPath()) && !existsSync(launcherPath())) {
    console.error("\n  Nothing to repair — no service installed.\n");
    process.exitCode = 1;
    return;
  }
  console.log("\n  Re-rendering service artifacts for the current paths...");
  if (process.platform === "darwin") await macBootout();
  else if (process.platform === "linux") run("systemctl", ["--user", "stop", SYSTEMD_UNIT]);
  await install();
}

const HELP = `
  ima2 service — run the server as a background service

  Subcommands:
    install     Register (launchd/systemd/Task Scheduler), start now + on login, auto-restart
    uninstall   Deregister, remove artifacts, stop the server
    start       Re-register a stopped service
    stop        Stop the service (Windows keeps the logon task registered)
    restart     stop + start
    status      Artifact / registration / state / live-server report
    logs [-n N] Show service logs (default 50 lines)
    repair      Re-render artifacts after node/npm path moves
`;

export async function service(args: string[] = []): Promise<void> {
  try { await dispatchService(args); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    dieWithError(error);
  }
}

async function dispatchService(args: string[]): Promise<void> {
  const sub = args[0];
  switch (sub) {
    case "install": await install(); break;
    case "uninstall": await uninstall(); break;
    case "start": await start(); break;
    case "stop": await stopSvc(); break;
    case "restart": await stopSvc(); if (!process.exitCode) await start(); break;
    case "status": await status(); break;
    case "logs": logs(args.slice(1)); break;
    case "repair": await repair(); break;
    default:
      console.log(HELP);
      if (sub && sub !== "-h" && sub !== "--help") process.exitCode = 1;
  }
}
