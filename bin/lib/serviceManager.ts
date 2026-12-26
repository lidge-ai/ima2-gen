/**
 * Is the running server owned by the login service (launchd / systemd / Task Scheduler)?
 *
 * The answer has three values on purpose. "absent" means no service is
 * installed or registered; "bound" carries what the manager reports; and
 * "unknown" means the manager could not be asked. Treating a failed query as
 * "no service" is how a stop ends up killing a process that KeepAlive then
 * restarts, so callers refuse destructive work on "unknown".
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LAUNCHD_LABEL, SYSTEMD_UNIT, WINDOWS_TASK } from "./serviceTemplates.js";

export type ManagerState =
  | { state: "absent" }
  | { state: "bound"; kind: "launchd" | "systemd" | "task-scheduler"; pid: number | null; active: boolean; configDir: string | null }
  | { state: "unknown"; reason: string };

export type ServiceOwnership = "managed" | "unmanaged" | "unknown";

export interface RunResult { ok: boolean; stdout: string; stderr: string }
export type Runner = (cmd: string, args: string[]) => RunResult;

export function launchdPlistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function systemdUnitPath(): string {
  return join(homedir(), ".config", "systemd", "user", SYSTEMD_UNIT);
}

/** The launcher the Windows logon task runs; one per user, like the LaunchAgent plist. */
export function windowsLauncherPath(): string {
  return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "ima2", "ima2-service.js");
}

export function guiDomain(): string {
  return `gui/${process.getuid?.() ?? 501}`;
}

export const defaultRunner: Runner = (cmd, args) => {
  try {
    const timeout = cmd === "powershell.exe" || cmd === "schtasks.exe" ? 10_000 : undefined;
    const stdout = execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout });
    return { ok: true, stdout, stderr: "" };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: err.stdout ?? "", stderr: err.stderr ?? err.message ?? "" };
  }
};

/** `launchctl print gui/<uid>/<label>` output → pid and whether it runs. */
export function parseLaunchctlPrint(text: string): { pid: number | null; active: boolean } | null {
  const state = /^\s*state = (\S+)/m.exec(text)?.[1];
  if (!state) return null;
  const pid = Number(/^\s*pid = (\d+)/m.exec(text)?.[1]);
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, active: state === "running" };
}

/** `systemctl --user show <unit> -p MainPID -p ActiveState` output. */
export function parseSystemctlShow(text: string): { pid: number | null; active: boolean } | null {
  const active = /^ActiveState=(\S*)/m.exec(text)?.[1];
  const pidText = /^MainPID=(\d+)/m.exec(text)?.[1];
  if (active === undefined || pidText === undefined) return null;
  const pid = Number(pidText);
  return { pid: pid > 0 ? pid : null, active: active === "active" };
}

/**
 * Asks Task Scheduler for the logon task's state and the server its launcher
 * runs: the task's engine process is wscript.exe, its child cmd.exe, and that
 * shell's only child besides conhost.exe is the server. Prints Registered=0
 * when the task does not exist, so a missing task is never confused with a
 * query that failed.
 */
export const WINDOWS_TASK_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "$scheduler = New-Object -ComObject Schedule.Service",
  "$scheduler.Connect()",
  `try { $task = $scheduler.GetFolder('\\').GetTask('${WINDOWS_TASK}') } catch [System.IO.FileNotFoundException] { 'Registered=0'; exit 0 }`,
  "$actions = $task.Definition.Actions",
  "$expected = Join-Path $env:LOCALAPPDATA 'ima2\\ima2-service.js'",
  "$hostPath = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
  "$argsExpected = '//B //Nologo //E:jscript \"' + $expected + '\"'",
  "if ($actions.Count -ne 1 -or [Environment]::ExpandEnvironmentVariables($actions.Item(1).Path) -ne $hostPath -or $actions.Item(1).Arguments -ne $argsExpected) { 'ForeignTask=1'; exit 0 }",
  '"State=$($task.State)"',
  "foreach ($instance in $task.GetInstances(0)) {",
  `  foreach ($shell in Get-CimInstance Win32_Process -Filter "ParentProcessId=$($instance.EnginePID) AND Name='cmd.exe'") {`,
  `    Get-CimInstance Win32_Process -Filter "ParentProcessId=$($shell.ProcessId) AND Name<>'conhost.exe'" | ForEach-Object { "ServerPID=$($_.ProcessId)" }`,
  "  }",
  "}",
].join("\n");

/** WINDOWS_TASK_QUERY output: State=<n> (4 is running) and ServerPID=<n> while a server runs. */
export function parseTaskQuery(text: string): { pid: number | null; active: boolean } | null {
  const state = /^State=(\d+)\r?$/m.exec(text)?.[1];
  if (!state || !/^[1-4]$/.test(state) || (text.match(/^ServerPID=/gm)?.length ?? 0) > 1) return null;
  const pid = Number(/^ServerPID=(\d+)\r?$/m.exec(text)?.[1]);
  return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, active: state === "4" };
}

/** A value the Windows launcher sets with env("NAME") = "<JSON string>"; */
export function parseLauncherEnv(text: string, name: string): string | undefined {
  const literal = new RegExp(`^env\\("${name}"\\) = ("(?:[^"\\\\\\r\\n]|\\\\.)*");\\r?$`, "m").exec(text)?.[1];
  if (literal === undefined) return undefined;
  try {
    return JSON.parse(literal) as string;
  } catch {
    return undefined;
  }
}

/**
 * Which config dir the installed service serves: the IMA2_CONFIG_DIR baked into
 * the plist, unit or launcher, else the default ~/.ima2. The single login service may
 * belong to a different config dir than the desktop or CLI asking about it.
 */
export function parseServiceConfigDir(text: string, home: string = homedir()): string {
  const plist = /<key>IMA2_CONFIG_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
  if (plist !== undefined) return plist.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  const launcher = parseLauncherEnv(text, "IMA2_CONFIG_DIR");
  if (launcher !== undefined) return launcher;
  const unit = /^Environment=IMA2_CONFIG_DIR=(.*)$/m.exec(text)?.[1];
  return unit !== undefined ? unit.trim() : join(home, ".ima2");
}

export interface InspectOptions {
  platform?: NodeJS.Platform;
  run?: Runner;
  exists?: (path: string) => boolean;
  readFile?: (path: string) => string;
}

function readConfigDir(path: string, readFile: (p: string) => string): string | null {
  try {
    return parseServiceConfigDir(readFile(path));
  } catch {
    return null;
  }
}

export function inspectManager(opts: InspectOptions = {}): ManagerState {
  const platform = opts.platform ?? process.platform;
  const run = opts.run ?? defaultRunner;
  const exists = opts.exists ?? existsSync;
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, "utf-8"));
  if (platform === "darwin") return inspectLaunchd(run, exists, readFile);
  if (platform === "linux") return inspectSystemd(run, exists, readFile);
  if (platform === "win32") return inspectTaskScheduler(run, exists, readFile);
  return { state: "absent" };
}

function inspectLaunchd(run: Runner, exists: (p: string) => boolean, readFile: (p: string) => string): ManagerState {
  if (!exists(launchdPlistPath())) return { state: "absent" };
  const r = run("/bin/launchctl", ["print", `${guiDomain()}/${LAUNCHD_LABEL}`]);
  if (!r.ok) {
    // An installed plist whose job is not loaded is a dormant registration.
    if (/could not find service|not find/i.test(r.stderr + r.stdout)) return { state: "absent" };
    return { state: "unknown", reason: `launchctl print failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
  }
  const parsed = parseLaunchctlPrint(r.stdout);
  if (!parsed) return { state: "unknown", reason: "launchctl print output had no state line" };
  return { state: "bound", kind: "launchd", ...parsed, configDir: readConfigDir(launchdPlistPath(), readFile) };
}

function inspectSystemd(run: Runner, exists: (p: string) => boolean, readFile: (p: string) => string): ManagerState {
  if (!exists(systemdUnitPath())) return { state: "absent" };
  const r = run("systemctl", ["--user", "show", SYSTEMD_UNIT, "-p", "MainPID", "-p", "ActiveState"]);
  if (!r.ok) return { state: "unknown", reason: `systemctl show failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
  const parsed = parseSystemctlShow(r.stdout);
  if (!parsed) return { state: "unknown", reason: "systemctl show output had no MainPID/ActiveState" };
  return { state: "bound", kind: "systemd", ...parsed, configDir: readConfigDir(systemdUnitPath(), readFile) };
}

function inspectTaskScheduler(run: Runner, exists: (p: string) => boolean, readFile: (p: string) => string): ManagerState {
  if (!exists(windowsLauncherPath())) return { state: "absent" };
  return queryWindowsTask(run, readFile);
}

/** Mutating commands must check for a name collision even without a local launcher. */
export function queryWindowsTask(run: Runner = defaultRunner, readFile = (p: string) => readFileSync(p, "utf8")): ManagerState {
  const script = Buffer.from(WINDOWS_TASK_QUERY, "utf16le").toString("base64");
  const r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", script]);
  if (!r.ok) return { state: "unknown", reason: `Task Scheduler query failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}` };
  // A launcher whose task was deleted is a dormant registration.
  if (/^Registered=0\r?$/m.test(r.stdout)) return { state: "absent" };
  if (r.stdout.trim() === "ForeignTask=1") return { state: "unknown", reason: "ima2-server points to another launcher" };
  const parsed = parseTaskQuery(r.stdout);
  if (!parsed) return { state: "unknown", reason: "Task Scheduler query printed no task state" };
  return { state: "bound", kind: "task-scheduler", ...parsed, configDir: readConfigDir(windowsLauncherPath(), readFile) };
}

/**
 * The service owns a runtime only when the manager is active and reports that
 * runtime's pid. A server that says it came from the service but has no
 * matching manager is ambiguous and stays "unknown".
 */
export function serviceOwnership(
  runtime: { pid: number; launcher?: string | null } | null,
  manager: ManagerState,
): ServiceOwnership {
  if (manager.state === "unknown") return "unknown";
  if (runtime && manager.state === "bound" && manager.active && manager.pid === runtime.pid) return "managed";
  if (runtime?.launcher === "service") return "unknown";
  return "unmanaged";
}
