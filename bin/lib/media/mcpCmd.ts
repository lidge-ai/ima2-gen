import type { ParsedArgs } from "../args.js";
import { confirmDestructiveAction } from "../destructive-confirm.js";
import { mcpConnect, mcpDisconnect, mcpModels, mcpProviders, mcpRefresh, mcpStatus } from "../mediaApi.js";
import { MediaApiError } from "../mediaErrors.js";
import { out } from "../output.js";
import { openUrl } from "../platform.js";
import { numberFlag, type Dict } from "./common.js";

function record(value: unknown): Dict {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Dict : {};
}

function isPendingState(state: unknown): boolean {
  return state === "auth_required" || state === "connecting";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectProvider(base: string, provider: string, args: ParsedArgs): Promise<Dict> {
  let result = await mcpConnect(base, provider);
  const initialStatus = record(result.status);
  if (
    initialStatus.state === "auth_required"
    && typeof initialStatus.authorizationUrl === "string"
    && args["no-open"] !== true
    && args.json !== true
  ) {
    openUrl(initialStatus.authorizationUrl);
  }
  if (!args.wait) return result;
  const timeoutSec = numberFlag(args, "timeout") ?? 120;
  if (timeoutSec <= 0) throw new Error("Invalid --timeout");
  const deadline = Date.now() + timeoutSec * 1000;
  while (isPendingState(record(result.status).state)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ...result, timedOut: true };
    await sleep(Math.min(300, remaining));
    result = await mcpStatus(base, provider);
  }
  return result;
}

async function disconnectProvider(base: string, provider: string, args: ParsedArgs): Promise<Dict> {
  if (!args.yes && !process.stdin.isTTY) {
    throw new MediaApiError("MEDIA_CONFIRM_REQUIRED", "Use --yes in non-interactive mode");
  }
  if (!await confirmDestructiveAction(`Disconnect MCP provider ${provider}?`, Boolean(args.yes))) {
    return { ok: false };
  }
  return mcpDisconnect(base, provider);
}

export async function mcpCommand(base: string, args: ParsedArgs): Promise<unknown> {
  const [, action, provider] = args.positional;
  if (!action || action === "status") {
    return provider ? mcpStatus(base, provider) : mcpProviders(base);
  }
  if (!provider) throw new Error("MCP provider required (e.g. runway, higgsfield)");
  if (action === "connect") return connectProvider(base, provider, args);
  if (action === "refresh") return mcpRefresh(base, provider);
  if (action === "disconnect") return disconnectProvider(base, provider, args);
  if (action === "models") return mcpModels(base, provider);
  throw new Error("Unknown mcp command; expected status, connect, refresh, disconnect, or models");
}

export function printMcp(data: Dict): void {
  if (Array.isArray(data.providers)) {
    out("provider  state  enabled  executable");
    for (const item of data.providers as Dict[]) {
      const state = String(record(item.status).state ?? "unknown");
      out(`${String(item.id)}  ${state}  ${item.enabled ? "yes" : "no"}  ${item.executable ? "yes" : "no"}`);
    }
    return;
  }
  if (data.status && typeof data.status === "object" && !Array.isArray(data.status)) {
    const status = record(data.status);
    out(`${String(status.provider ?? "mcp")}  state:${String(status.state ?? "unknown")}`);
    if (typeof status.authorizationUrl === "string") out(`authorizationUrl: ${status.authorizationUrl}`);
    if (typeof status.lastError === "string" && status.lastError) out(`error: ${status.lastError}`);
    if (typeof data.note === "string") out(`note: ${data.note}`);
    if (data.timedOut) out("timedOut: true");
    return;
  }
  out(JSON.stringify(data, null, 2));
}
