/**
 * The Task Scheduler half of `ima2 service` on Windows: a per-user logon task
 * that registers without admin rights and runs the launcher rendered by
 * serviceTemplates (hidden window, restart loop, logs in the config dir).
 */
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { WINDOWS_TASK, renderWindowsLauncher, renderWindowsTask, type ServiceRenderInput } from "./serviceTemplates.js";
import { defaultRunner as run, windowsLauncherPath, type RunResult } from "./serviceManager.js";

function taskXmlPath(): string {
  return join(dirname(windowsLauncherPath()), "ima2-service.xml");
}

function schtasks(...args: string[]): RunResult {
  return run("schtasks.exe", [...args, "/TN", WINDOWS_TASK]);
}

/** Writes the launcher and the task definition, registers the task and runs it now. */
export function registerTask(input: ServiceRenderInput): RunResult {
  mkdirSync(dirname(windowsLauncherPath()), { recursive: true });
  writeFileSync(windowsLauncherPath(), renderWindowsLauncher(input));
  const domain = process.env.USERDOMAIN;
  const userId = domain ? `${domain}\\${userInfo().username}` : userInfo().username;
  // schtasks reads /XML as UTF-16; the byte-order mark says so.
  writeFileSync(taskXmlPath(), `\ufeff${renderWindowsTask({ launcherPath: windowsLauncherPath(), userId })}`, "utf16le");
  const created = schtasks("/Create", "/XML", taskXmlPath(), "/F");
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

export function deleteTask(): void {
  endTask();
  schtasks("/Delete", "/F");
  for (const file of [windowsLauncherPath(), taskXmlPath()]) {
    try { unlinkSync(file); } catch { /* absent is fine */ }
  }
}
