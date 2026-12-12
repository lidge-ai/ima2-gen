/**
 * Pure renderers for background-service artifacts. Kept free of process/fs so
 * contract tests can snapshot them (adversarial audit 260821c: PATH must be
 * baked — launchd/systemd/Task Scheduler hand jobs a minimal environment and the grok/oauth
 *  proxies spawn bare binaries that silently die without the user's PATH).
 */

export const LAUNCHD_LABEL = "com.ima2.server";
export const SYSTEMD_UNIT = "ima2.service";
export const WINDOWS_TASK = "ima2-server";

export interface ServiceRenderInput {
  nodePath: string;
  serverJs: string;
  rootDir: string;
  pathEnv: string;
  logDir: string;
  configDir?: string | undefined;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function renderLaunchdPlist(input: ServiceRenderInput): string {
  const env: Array<[string, string]> = [
    ["IMA2_SERVICE", "1"],
    ["PATH", input.pathEnv],
  ];
  if (input.configDir) env.push(["IMA2_CONFIG_DIR", input.configDir]);
  const envXml = env
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(input.nodePath)}</string>
    <string>${xmlEscape(input.serverJs)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(input.rootDir)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(input.logDir)}/service.out.log</string>
  <key>StandardErrorPath</key><string>${xmlEscape(input.logDir)}/service.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
</dict>
</plist>
`;
}

export function renderSystemdUnit(input: ServiceRenderInput): string {
  const lines = [
    "[Unit]",
    "Description=ima2-gen local generation server",
    "After=network.target",
    "",
    "[Service]",
    `ExecStart=${input.nodePath} ${input.serverJs}`,
    `WorkingDirectory=${input.rootDir}`,
    "Restart=always",
    "RestartSec=2",
    "Environment=IMA2_SERVICE=1",
    `Environment=PATH=${input.pathEnv}`,
  ];
  if (input.configDir) lines.push(`Environment=IMA2_CONFIG_DIR=${input.configDir}`);
  lines.push("", "[Install]", "WantedBy=default.target", "");
  return lines.join("\n");
}

/**
 * An ASCII-only JScript string literal: wscript.exe reads the launcher in the
 * ANSI code page, and a raw U+2028/U+2029 would end the literal.
 */
function jscriptString(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/**
 * The Windows launcher Task Scheduler runs with wscript.exe at logon. It sets
 * the service environment, then keeps the server alive the way KeepAlive and
 * Restart=always do: run it hidden, wait for it to exit, run it again 2 s later.
 * cmd.exe only adds the log redirection, and every path reaches it through
 * !VAR! delayed expansion, so no path character (&, %, ^, !, quotes) is ever
 * parsed as cmd syntax.
 */
export function renderWindowsLauncher(input: ServiceRenderInput): string {
  const env: Array<[string, string]> = [
    ["IMA2_SERVICE", "1"],
    ["PATH", input.pathEnv],
  ];
  if (input.configDir) env.push(["IMA2_CONFIG_DIR", input.configDir]);
  env.push(
    ["IMA2_SERVICE_NODE", input.nodePath],
    ["IMA2_SERVICE_SERVER", input.serverJs],
    ["IMA2_SERVICE_OUT", `${input.logDir}\\service.out.log`],
    ["IMA2_SERVICE_ERR", `${input.logDir}\\service.err.log`],
  );
  return [
    "// ima2 login service launcher. Task Scheduler runs it with wscript.exe at logon.",
    'var shell = new ActiveXObject("WScript.Shell");',
    'var env = shell.Environment("PROCESS");',
    ...env.map(([name, value]) => `env("${name}") = ${jscriptString(value)};`),
    `shell.CurrentDirectory = ${jscriptString(input.rootDir)};`,
    'var command = "\\"" + env("ComSpec") + "\\" /d /v:on /c \\"\\"!IMA2_SERVICE_NODE!\\" \\"!IMA2_SERVICE_SERVER!\\" 1>>\\"!IMA2_SERVICE_OUT!\\" 2>>\\"!IMA2_SERVICE_ERR!\\"\\"";',
    "for (;;) {",
    "  shell.Run(command, 0, true);",
    "  WScript.Sleep(2000);",
    "}",
    "",
  ].join("\r\n");
}

/**
 * The per-user logon task. InteractiveToken with LeastPrivilege registers
 * without admin rights and runs in the user's own session; no execution time
 * limit (the default 72 h would kill the server), and batteries never stop it.
 */
export function renderWindowsTask(input: { launcherPath: string; userId: string }): string {
  const user = xmlEscape(input.userId);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>ima2-gen local generation server (ima2 service)</Description></RegistrationInfo>
  <Triggers><LogonTrigger><UserId>${user}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>%SystemRoot%\\System32\\wscript.exe</Command><Arguments>//B //Nologo //E:jscript "${xmlEscape(input.launcherPath)}"</Arguments></Exec></Actions>
</Task>
`;
}

/**
 * launchctl's trap: `load` can exit 0 while writing "Load failed: ..." to
 * stderr (opencodex hit this in production). Treat that stderr shape as a
 * failure regardless of exit status.
 */
export function launchctlOutputIndicatesFailure(stderr: string): boolean {
  const s = (stderr || "").toLowerCase();
  return s.includes("load failed") || s.includes("bootstrap failed") || s.includes("input/output error");
}

export interface ServiceState {
  version: 1;
  platform: NodeJS.Platform;
  nodePath: string;
  serverJs: string;
  configDir: string;
  installedAt: number;
}

/** Paths drifted (nvm/prefix/config-dir move) since install? repair re-renders. */
export function serviceStateStale(
  state: ServiceState,
  current: { nodePath: string; serverJs: string; configDir?: string },
): string[] {
  const issues: string[] = [];
  if (state.nodePath !== current.nodePath) issues.push(`node moved: ${state.nodePath} -> ${current.nodePath}`);
  if (state.serverJs !== current.serverJs) issues.push(`server.js moved: ${state.serverJs} -> ${current.serverJs}`);
  if (current.configDir !== undefined && state.configDir !== current.configDir) {
    issues.push(`config dir moved: ${state.configDir} -> ${current.configDir}`);
  }
  return issues;
}
