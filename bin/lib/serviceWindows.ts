/**
 * The Task Scheduler half of `ima2 service` on Windows: a per-user logon task
 * that registers without admin rights and runs the launcher rendered by
 * serviceTemplates (hidden window, restart loop, logs in the config dir).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { escalateKill, gracefulStop, waitForExit, type AdvertiseEntry } from "../../lib/processControl.js";
import { probeHealth } from "./runtime.js";
import { WINDOWS_TASK, renderWindowsLauncher, renderWindowsTask, type ServiceRenderInput } from "./serviceTemplates.js";
import { defaultRunner as run, parseLauncherEnv, parseServiceConfigDir, queryWindowsTask, windowsLauncherPath, type ManagerState, type RunResult, type Runner } from "./serviceManager.js";

function taskXmlPath(): string {
  return join(dirname(windowsLauncherPath()), "ima2-service.xml");
}

function schtasks(...args: string[]): RunResult {
  return run("schtasks.exe", [...args, "/TN", WINDOWS_TASK]);
}

/** Writes the launcher and the task definition, registers the task and runs it now. */
export function registerTask(input: ServiceRenderInput, replace: boolean): RunResult {
  mkdirSync(dirname(windowsLauncherPath()), { recursive: true });
  writeFileSync(windowsLauncherPath(), renderWindowsLauncher(input));
  const domain = process.env.USERDOMAIN;
  const userId = domain ? `${domain}\\${userInfo().username}` : userInfo().username;
  // schtasks reads /XML as UTF-16; the byte-order mark says so.
  writeFileSync(taskXmlPath(), `\ufeff${renderWindowsTask({ launcherPath: windowsLauncherPath(), userId })}`, "utf16le");
  const created = schtasks("/Create", "/XML", taskXmlPath(), ...(replace ? ["/F"] : []));
  return created.ok ? runTask() : created;
}

export function runTask(): RunResult {
  return schtasks("/Run");
}

/**
 * Ends the launcher's restart loop. The server it started is a separate
 * process and keeps running until it is stopped itself.
 */
export function endTask(): RunResult {
  return schtasks("/End");
}

export function deleteTask(execute: Runner = run): void {
  const result = execute("schtasks.exe", ["/Delete", "/F", "/TN", WINDOWS_TASK]);
  if (!result.ok) throw new Error("schtasks /Delete failed: " + (result.stderr || result.stdout || "unknown error").trim());
  removeWindowsArtifacts();
}

export function removeWindowsArtifacts(): void {
  for (const file of [windowsLauncherPath(), taskXmlPath()]) rmSync(file, { force: true });
}

/** Refuse to operate on another profile, a different task or an unreadable launcher. */
export function checkedTask(configDir: string, manager = queryWindowsTask(),
  launcher = existsSync(windowsLauncherPath()) ? readFileSync(windowsLauncherPath(), "utf8") : undefined,
): Exclude<ManagerState, { state: "unknown" }> {
  if (manager.state === "unknown") throw new Error(manager.reason);
  if (launcher === undefined) {
    if (manager.state === "bound") throw new Error("Missing Windows service launcher.");
    return manager;
  }
  if (parseLauncherEnv(launcher, "IMA2_SERVICE") !== "1" || !parseLauncherEnv(launcher, "IMA2_SERVICE_SERVER")
    || (launcher.includes("IMA2_CONFIG_DIR") && !parseLauncherEnv(launcher, "IMA2_CONFIG_DIR"))
    || relative(configDir, parseServiceConfigDir(launcher)) !== "") {
    throw new Error("Cannot verify the Windows service launcher for this config directory.");
  }
  return manager;
}

type BoundTask = Extract<ManagerState, { state: "bound" }>;
type Child = AdvertiseEntry & { pid: number };

function advertisedChild(file: string): Child | null {
  try {
    const entry = JSON.parse(readFileSync(file, "utf8")) as Child;
    if (!Number.isSafeInteger(entry?.pid) || entry.pid <= 0) throw new Error("Invalid advertised PID.");
    return entry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// A denied probe is not evidence of exit.
function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function requireStopped(task: ReturnType<typeof checkedTask>, entry: Child | null): void {
  if ((task.state === "bound" && (task.active || task.pid)) || (entry?.launcher === "service" && alive(entry.pid))) {
    throw new Error("Cannot confirm the Windows service stopped.");
  }
}

async function verifyChild(entry: Child): Promise<void> {
  const base = entry.url ?? (entry.port ? "http://127.0.0.1:" + entry.port : "");
  const probe = base && await probeHealth(base, fetch, 1500);
  if (!probe || probe.kind !== "ima2" || probe.health.pid !== entry.pid ||
    (entry.launcher != null && entry.launcher !== "service") ||
    (probe.health.launcher != null && probe.health.launcher !== "service") ||
    (entry.bootId != null && entry.bootId !== probe.health.bootId) ||
    (entry.startedAt != null && entry.startedAt !== probe.health.startedAt)) {
    throw new Error("Cannot verify the Windows service identity.");
  }
}

const pause = () => new Promise<void>(resolve => setTimeout(resolve, 250));

/** Get the scheduler's proof of parentage BEFORE /End destroys the process tree link. */
async function waitForChild(dir: string, file: string, task: BoundTask): Promise<Child> {
  const deadline = Date.now() + 5000;
  while (true) {
    const entry = advertisedChild(file);
    // The launcher field alone cannot distinguish this task from another service.
    if (task.pid && entry?.pid === task.pid && alive(task.pid)) {
      await verifyChild(entry);
      return entry;
    }
    if (Date.now() >= deadline) throw new Error("Cannot confirm the Windows service PID. Retry once startup completes.");
    await pause();
    const next = checkedTask(dir);
    if (next.state !== "bound" || !next.active) throw new Error("Windows task changed during startup.");
    task = next;
  }
}

async function waitForTaskEnd(dir: string, pid: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (true) {
    const task = checkedTask(dir);
    if (task.state !== "bound" || (task.pid && task.pid !== pid)) throw new Error("Windows task changed during stop.");
    if (!task.active && !task.pid) return;
    if (Date.now() >= deadline) throw new Error("The Windows service task is still running.");
    await pause();
  }
}

async function stopChild(entry: Child): Promise<void> {
  if (!alive(entry.pid)) return;
  await verifyChild(entry);
  if (await gracefulStop(entry)) await waitForExit(entry.pid, 8000);
  if (!alive(entry.pid)) return;
  // The graceful wait may have outlived this boot. Recheck before sending a signal.
  await verifyChild(entry);
  await escalateKill(entry.pid);
  if (alive(entry.pid)) throw new Error("The Windows service process is still running.");
}

export async function stopWindowsTask(dir: string, file: string): Promise<boolean> {
  const task = checkedTask(dir);
  if (task.state === "absent" || !task.active) {
    requireStopped(task, advertisedChild(file));
    return task.state === "bound";
  }
  const entry = await waitForChild(dir, file, task);
  const current = checkedTask(dir);
  if (current.state !== "bound" || !current.active || current.pid !== entry.pid) {
    throw new Error("Windows task changed before stop.");
  }
  const result = endTask();
  if (!result.ok) throw new Error("schtasks /End failed: " + (result.stderr || result.stdout || "unknown error").trim());
  await waitForTaskEnd(dir, entry.pid);
  await stopChild(entry);
  const final = checkedTask(dir);
  if (final.state !== "bound") throw new Error("Windows task disappeared during stop.");
  const remaining = advertisedChild(file);
  requireStopped(final, remaining);
  if (remaining?.pid === entry.pid && remaining.bootId === entry.bootId) rmSync(file, { force: true });
  return true;
}
