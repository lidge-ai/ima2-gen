import type { Express, Request, Response } from "express";
import { CUSTOM_BYOK_PRESETS } from "../lib/providers/media/custom/presets.js";
import { testCustomByokProvider } from "../lib/providers/media/custom/openaiCompat.js";
import type { DnsLookupFn } from "../lib/providers/media/custom/ssrf.js";
import {
  createCustomByokProvider,
  deleteCustomByokProvider,
  listCustomByokProviders,
  sanitizeCustomByokProvider,
  updateCustomByokProvider,
} from "../lib/providers/media/custom/store.js";
import { CustomByokValidationError } from "../lib/providers/media/custom/types.js";
import { requireRuntimeContext, type RouteRuntimeContext } from "../lib/runtimeContext.js";

export interface MediaProviderRouteOptions {
  fetch?: typeof fetch | undefined;
  dnsLookup?: DnsLookupFn | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof CustomByokValidationError) {
    res.status(error.status).json({ ok: false, code: error.code, error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : "Internal error";
  res.status(500).json({ ok: false, code: "CUSTOM_PROVIDER_INTERNAL", error: message });
}

function denyWebAccess(res: Response): void {
  res.status(403).json({
    ok: false,
    code: "WEB_ROUTE_DISABLED",
    error: "Custom media providers are not available on the shared web instance.",
  });
}

export function registerMediaProviderRoutes(
  app: Express,
  ctxRaw: RouteRuntimeContext,
  options: MediaProviderRouteOptions = {},
): void {
  const ctx = requireRuntimeContext(ctxRaw);
  const env = options.env ?? process.env;

  app.get("/api/media/providers", async (_req: Request, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const list = await listCustomByokProviders(ctx.config.storage.configFile);
      res.json({
        ok: true,
        presets: CUSTOM_BYOK_PRESETS,
        providers: list.map((item) => sanitizeCustomByokProvider(item, env)),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/media/providers", async (req: Request, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const created = await createCustomByokProvider(ctx.config.storage.configFile, req.body, {
        dnsLookup: options.dnsLookup,
      });
      res.status(201).json({ ok: true, provider: sanitizeCustomByokProvider(created, env) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.put("/api/media/providers/:id", async (req: Request<{ id: string }>, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const updated = await updateCustomByokProvider(ctx.config.storage.configFile, req.params.id, req.body, {
        dnsLookup: options.dnsLookup,
      });
      res.json({ ok: true, provider: sanitizeCustomByokProvider(updated, env) });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.delete("/api/media/providers/:id", async (req: Request<{ id: string }>, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const id = req.params.id;
      await deleteCustomByokProvider(ctx.config.storage.configFile, id);
      res.json({ ok: true, id });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post("/api/media/providers/:id/test", async (req: Request<{ id: string }>, res: Response) => {
    if (ctx.webAccess) { denyWebAccess(res); return; }
    try {
      const list = await listCustomByokProviders(ctx.config.storage.configFile);
      const provider = list.find((item) => item.id === req.params.id);
      if (!provider) {
        res.status(404).json({ ok: false, code: "CUSTOM_PROVIDER_NOT_FOUND", error: `Custom provider "${req.params.id}" not found` });
        return;
      }
      const result = await testCustomByokProvider(provider, {
        fetch: options.fetch,
        dnsLookup: options.dnsLookup,
        env,
      });
      res.json(result);
    } catch (error) {
      sendError(res, error);
    }
  });
}
