// MCP provider connection routes (030 WP3) + custom MCP provider CRUD.
// Secret-free responses only. GET /api/mcp/oauth/callback is exempted from the
// LAN token guard in server.ts; its security boundary is the single-use OAuth state.
import { readFileSync } from "node:fs";
import type { Express, Request, Response } from "express";
import { updateConfigFileAtomic } from "../lib/configFileStore.js";
import { McpConnectionManager } from "../lib/mcp/connectionManager.js";
import {
  listProviders,
  readCustomMcpProvidersFromConfig,
  resolveProviderDescriptor,
  sanitizeCustomMcpProvider,
  validateCustomMcpProviderInput,
  type CustomMcpProviderConfig,
} from "../lib/mcp/providerRegistry.js";
import { clearModelsCatalogCache, getProviderModels } from "../lib/mcp/modelsCatalog.js";
import { ingestLiveTools } from "../lib/mcp/snapshotPipeline.js";
import type { DnsLookupFn } from "../lib/providers/media/custom/ssrf.js";
import { CustomByokValidationError } from "../lib/providers/media/custom/types.js";
import { requireRuntimeContext, type RouteRuntimeContext } from "../lib/runtimeContext.js";

export interface McpConnectionRouteOptions {
  dnsLookup?: DnsLookupFn | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

function typedError(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({ error: { code, message } });
}

function errorCode(error: unknown): string {
  return String((error as Error)?.message ?? error).split(":")[0] ?? "UNKNOWN";
}

function readCustomMcpSync(configFile: string | undefined): CustomMcpProviderConfig[] {
  if (!configFile) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(configFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    return readCustomMcpProvidersFromConfig(parsed as Record<string, unknown>);
  } catch {
    return [];
  }
}

/** Connect/refresh success path (040): capture live tools -> snapshot ingest ->
 *  attach the diff summary to the connection status. Failures degrade to a
 *  detail-free status (ingest is best-effort; connection stays usable). */
async function ingestAfterConnect(
  manager: McpConnectionManager,
  ctx: ReturnType<typeof requireRuntimeContext>,
  provider: string,
  customProviders: readonly CustomMcpProviderConfig[],
): Promise<void> {
  try {
    const identity = manager.connectionIdentity(provider);
    const listing = await manager.listTools(provider);
    const descriptor = resolveProviderDescriptor(provider, ctx.config.mcp.enabledProviders, customProviders);
    if (descriptor.custom) return;
    const { diff } = await ingestLiveTools({
      listing,
      endpoint: descriptor.endpoint,
      entitlementTag: "user-oauth-account",
      snapshotDir: ctx.config.mcp.snapshotDir,
      packageRoot: ctx.config.storage.packageRoot,
      isCurrent: () => {
        const current = manager.connectionIdentity(provider);
        return Boolean(identity && current && identity.generation === current.generation && identity.epoch === current.epoch);
      },
    });
    manager.attachSnapshotDiff(provider, identity, diff);
  } catch {
    /* snapshot ingest is best-effort; connection status remains authoritative */
  }
}

function httpForState(state: ReturnType<McpConnectionManager["status"]>["state"]): number {
  const codes = { connected: 200, auth_required: 202, connecting: 202, disconnected: 409, offline: 503, error: 502 } as const;
  return codes[state];
}

function sendConnectionStatus(res: Response, status: ReturnType<McpConnectionManager["status"]>) {
  return res.status(httpForState(status.state)).json({ ok: status.state === "connected", status });
}

function denyWebAccess(res: Response): void {
  res.status(403).json({
    ok: false,
    code: "WEB_ROUTE_DISABLED",
    error: "MCP provider connections are not available on the shared web instance.",
  });
}

function sendCustomMcpError(res: Response, error: unknown): void {
  if (error instanceof CustomByokValidationError) {
    typedError(res, error.status, error.code, error.message);
    return;
  }
  typedError(res, 500, "MCP_CUSTOM_INTERNAL", error instanceof Error ? error.message : "Internal error");
}

function writeCustomProvidersToConfig(existing: Record<string, unknown>, next: CustomMcpProviderConfig[]): void {
  const mcpObj = existing.mcp && typeof existing.mcp === "object" && !Array.isArray(existing.mcp)
    ? { ...(existing.mcp as Record<string, unknown>) }
    : {};
  mcpObj.customProviders = next;
  existing.mcp = mcpObj;
}

export function registerMcpConnectionRoutes(
  app: Express,
  ctxRaw: RouteRuntimeContext,
  options: McpConnectionRouteOptions = {},
) {
  // Capture explicit storage configFile BEFORE requireRuntimeContext fills defaults, so unit tests
  // omitting config.storage.configFile never touch the real ~/.ima2/config.json.
  const customConfigFile = ctxRaw?.config?.storage?.configFile;
  const ctx = requireRuntimeContext(ctxRaw);
  const env = options.env ?? process.env;
  const loadCustom = () => readCustomMcpSync(customConfigFile);

  const manager = (ctx.mcpConnectionManager ??= new McpConnectionManager({
    enabledProviders: ctx.config.mcp.enabledProviders,
    tokenDir: ctx.config.mcp.tokenDir,
    getOrigin: () => `http://localhost:${ctx.serverActualPort ?? ctx.serverConfiguredPort}`,
    getCustomProviders: loadCustom,
    ...(options.env ? { env: options.env } : {}),
    ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
  }));

  app.get("/api/mcp/providers", (_req: Request, res: Response) => {
    const customProviders = loadCustom();
    const providers = listProviders(ctx.config.mcp.enabledProviders, customProviders)
      .map(({ id, endpoint, enabled, executable, lockReason, custom, label, transport, authMode }) => ({
        id,
        endpoint,
        enabled,
        executable,
        ...(lockReason ? { lockReason } : {}),
        ...(custom ? { custom: true, label, transport, ...(authMode ? { authMode } : {}) } : {}),
        status: manager.status(id),
      }));
    res.json({ ok: true, providers });
  });

  app.get("/api/mcp/providers/:id/status", (req: Request, res: Response) => {
    const id = String(req.params.id);
    const descriptor = listProviders(ctx.config.mcp.enabledProviders, loadCustom()).find((entry) => entry.id === id);
    if (!descriptor) return typedError(res, 404, "MCP_PROVIDER_UNKNOWN", "Unknown MCP provider");
    if (!descriptor.enabled) return typedError(res, 409, "MCP_PROVIDER_DISABLED", "MCP provider is disabled");
    res.json({ ok: true, status: manager.status(id) });
  });

  app.get("/api/mcp/providers/:id/models", async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const custom = loadCustom().find((entry) => entry.id === id);
    if (custom) {
      res.json({
        ok: true,
        models: {
          image: custom.models.filter((m) => m.kind === "image").map((m) => ({ id: m.id, label: m.label ?? m.id })),
          video: custom.models.filter((m) => m.kind === "video").map((m) => ({ id: m.id, label: m.label ?? m.id })),
          audio: custom.models.filter((m) => m.kind === "audio").map((m) => ({ id: m.id, label: m.label ?? m.id })),
        },
      });
      return;
    }
    if (!ctx.config.mcp.enabledProviders.includes(id)) {
      typedError(res, 404, "MCP_PROVIDER_UNKNOWN", `unknown provider: ${id}`);
      return;
    }
    const abort = new AbortController();
    const onClose = () => abort.abort();
    req.on("close", onClose);
    try {
      const models = await getProviderModels(
        id,
        (provider, name, args, opts) => manager.callTool(provider, name, args, opts),
        {
          signal: abort.signal,
          snapshotDir: ctx.config.mcp.snapshotDir,
          packageRoot: ctx.config.storage?.packageRoot,
        },
      );
      res.json({ ok: true, models });
    } catch (error) {
      const code = errorCode(error);
      if (code === "MCP_NOT_CONNECTED") {
        typedError(res, 409, code, "Provider is not connected");
      } else if (code === "MCP_PROVIDER_UNKNOWN") {
        typedError(res, 404, code, `unknown provider: ${id}`);
      } else {
        typedError(res, 502, "MCP_UPSTREAM_ERROR", "Model catalog fetch failed");
      }
    } finally {
      req.off("close", onClose);
    }
  });

  app.post("/api/mcp/providers/:id/connect", async (req: Request, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const id = String(req.params.id);
      const customProviders = loadCustom();
      const status = await manager.connect(id);
      if (status.state === "connected") await ingestAfterConnect(manager, ctx, id, customProviders);
      clearModelsCatalogCache(id);
      sendConnectionStatus(res, manager.status(id));
    } catch (error) {
      typedError(res, 400, errorCode(error), "MCP connect failed");
    }
  });

  app.get("/api/mcp/oauth/callback", async (req: Request, res: Response) => {
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || !code) return typedError(res, 400, "MCP_OAUTH_CALLBACK_INVALID", "state and code are required");
    try {
      const customProviders = loadCustom();
      const status = await manager.handleOAuthCallback(state, code);
      if (status.state === "connected") await ingestAfterConnect(manager, ctx, status.provider, customProviders);
      clearModelsCatalogCache(status.provider);
      const final = manager.status(status.provider);
      if (final.state !== "connected") return res.status(httpForState(final.state)).type("html").send(`<h2>ima2: 연결을 완료하지 못했습니다.</h2>`);
      res.type("html").send(`<h2>ima2: ${final.provider} 연결 완료. 이 창은 닫아도 됩니다.</h2>`);
    } catch (error) {
      typedError(res, 400, errorCode(error), "OAuth callback rejected");
    }
  });

  app.post("/api/mcp/providers/:id/refresh", async (req: Request, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const id = String(req.params.id);
      const customProviders = loadCustom();
      const status = await manager.refresh(id);
      if (status.state === "connected") await ingestAfterConnect(manager, ctx, id, customProviders);
      clearModelsCatalogCache(id);
      sendConnectionStatus(res, manager.status(id));
    } catch (error) {
      typedError(res, 400, errorCode(error), "MCP refresh failed");
    }
  });

  app.delete("/api/mcp/providers/:id/connection", async (req: Request, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const id = String(req.params.id);
      const status = await manager.disconnect(id);
      clearModelsCatalogCache(id);
      res.json({ ok: true, status, note: "local tokens cleared; provider-side grant is not revoked" });
    } catch (error) {
      typedError(res, 400, errorCode(error), "MCP disconnect failed");
    }
  });

  // --- Custom external MCP provider CRUD ---
  app.get("/api/mcp/custom-providers", (_req: Request, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    const list = loadCustom();
    res.json({ ok: true, providers: list.map((item) => sanitizeCustomMcpProvider(item, env)) });
  });

  app.post("/api/mcp/custom-providers", async (req: Request, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    if (!customConfigFile) {
      typedError(res, 503, "MCP_CUSTOM_STORAGE_UNAVAILABLE", "Custom MCP provider storage is not configured");
      return;
    }
    try {
      const validated = await validateCustomMcpProviderInput(req.body, { dnsLookup: options.dnsLookup });
      let nextList: CustomMcpProviderConfig[] = [];
      await updateConfigFileAtomic(customConfigFile, (existing) => {
        const list = readCustomMcpProvidersFromConfig(existing);
        if (list.some((item) => item.id === validated.id)) {
          throw new CustomByokValidationError("MCP_CUSTOM_EXISTS", `Custom MCP provider "${validated.id}" already exists`, 409);
        }
        nextList = [...list, validated];
        writeCustomProvidersToConfig(existing, nextList);
      });
      manager.setCustomProviders?.(nextList);
      res.status(201).json({ ok: true, provider: sanitizeCustomMcpProvider(validated, env) });
    } catch (error) {
      sendCustomMcpError(res, error);
    }
  });

  app.put("/api/mcp/custom-providers/:id", async (req: Request<{ id: string }>, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    if (!customConfigFile) {
      typedError(res, 503, "MCP_CUSTOM_STORAGE_UNAVAILABLE", "Custom MCP provider storage is not configured");
      return;
    }
    const id = String(req.params.id);
    try {
      const current = readCustomMcpSync(customConfigFile);
      const existingProvider = current.find((item) => item.id === id);
      if (!existingProvider) {
        typedError(res, 404, "MCP_CUSTOM_NOT_FOUND", `Custom MCP provider "${id}" not found`);
        return;
      }
      const validated = await validateCustomMcpProviderInput(req.body, {
        existingId: id,
        existingProvider,
        dnsLookup: options.dnsLookup,
      });
      await manager.disconnect(id).catch(() => undefined);
      let nextList: CustomMcpProviderConfig[] = [];
      await updateConfigFileAtomic(customConfigFile, (existing) => {
        const list = readCustomMcpProvidersFromConfig(existing);
        const idx = list.findIndex((item) => item.id === id);
        if (idx === -1) {
          throw new CustomByokValidationError("MCP_CUSTOM_NOT_FOUND", `Custom MCP provider "${id}" not found`, 404);
        }
        nextList = [...list];
        nextList[idx] = validated;
        writeCustomProvidersToConfig(existing, nextList);
      });
      manager.setCustomProviders?.(nextList);
      res.json({ ok: true, provider: sanitizeCustomMcpProvider(validated, env) });
    } catch (error) {
      sendCustomMcpError(res, error);
    }
  });

  app.delete("/api/mcp/custom-providers/:id", async (req: Request<{ id: string }>, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    if (!customConfigFile) {
      typedError(res, 503, "MCP_CUSTOM_STORAGE_UNAVAILABLE", "Custom MCP provider storage is not configured");
      return;
    }
    const id = String(req.params.id);
    try {
      await manager.disconnect(id).catch(() => undefined);
      let nextList: CustomMcpProviderConfig[] = [];
      await updateConfigFileAtomic(customConfigFile, (existing) => {
        const list = readCustomMcpProvidersFromConfig(existing);
        nextList = list.filter((item) => item.id !== id);
        if (nextList.length === list.length) {
          throw new CustomByokValidationError("MCP_CUSTOM_NOT_FOUND", `Custom MCP provider "${id}" not found`, 404);
        }
        writeCustomProvidersToConfig(existing, nextList);
      });
      manager.setCustomProviders?.(nextList);
      res.json({ ok: true, id });
    } catch (error) {
      sendCustomMcpError(res, error);
    }
  });
}
