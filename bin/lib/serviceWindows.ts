/**
 * The Task Scheduler half of `ima2 service` on Windows: a per-user logon task
 * that registers without admin rights and runs the launcher rendered by
 * serviceTemplates (hidden window, restart loop, logs in the config dir).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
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
