import type { Express, Request, Response } from "express";
import { join } from "node:path";
import { MediaJobError } from "../lib/providers/media/errors.js";
import type { MediaInputRef } from "../lib/providers/media/inputs.js";
import { listMediaActionEntries } from "../lib/providers/media/mcp/actionSpecs.js";
import {
  executeSyncMediaAction, launchMediaAction, prepareMediaAction,
  type MediaActionBody, type MediaActionDeps,
} from "../lib/providers/media/mcp/actions.js";
import { MAX_INPUTS } from "../lib/providers/media/validate.js";
import { requireRuntimeContext, type RouteRuntimeContext, type RuntimeContext } from "../lib/runtimeContext.js";
import { readRequestId, sendMediaError } from "./media.js";

function optionalId(raw: unknown): string | null {
  return typeof raw === "string" && raw.length > 0 && raw.length <= 200 ? raw : null;
}

function parseMediaActionBody(raw: unknown): MediaActionBody {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new MediaJobError("MEDIA_ACTION_INVALID_PARAMS", "Body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;
  if (typeof body.action !== "string" || body.action.trim().length === 0 || body.action.length > 128) {
    throw new MediaJobError("MEDIA_ACTION_INVALID_PARAMS", "action is required");
  }
  let inputs: MediaInputRef[] = [];
  if (body.inputs !== undefined && body.inputs !== null) {
    if (!Array.isArray(body.inputs) || body.inputs.length > MAX_INPUTS) {
      throw new MediaJobError("MEDIA_ACTION_INVALID_PARAMS", `inputs must be an array of at most ${MAX_INPUTS}`);
    }
    inputs = body.inputs as MediaInputRef[];
  }
  let params: Record<string, unknown> = {};
  if (body.params !== undefined && body.params !== null) {
    if (typeof body.params !== "object" || Array.isArray(body.params)) {
      throw new MediaJobError("MEDIA_ACTION_INVALID_PARAMS", "params must be a JSON object");
    }
    params = body.params as Record<string, unknown>;
  }
  return {
    action: body.action.trim(),
    inputs,
    params,
    requestId: readRequestId(body.requestId),
    sessionId: optionalId(body.sessionId),
    clientNodeId: optionalId(body.clientNodeId),
  };
}

function buildActionDeps(ctx: RuntimeContext, overrides: Partial<MediaActionDeps> = {}): MediaActionDeps {
  return {
    generatedDir: ctx.config.storage.generatedDir,
    inputsDir: join(ctx.config.storage.configDir, "media-inputs"),
    snapshotDir: ctx.config.mcp.snapshotDir,
    packageRoot: ctx.config.storage.packageRoot,
    ...(!ctx.webAccess && ctx.mcpConnectionManager ? { mcpConnectionManager: ctx.mcpConnectionManager } : {}),
    ...overrides,
  };
}

export function registerMediaActionRoutes(
  app: Express,
  ctxRaw: RouteRuntimeContext,
  overrides: Partial<MediaActionDeps> = {},
): void {
  const ctx = requireRuntimeContext(ctxRaw);

  app.get("/api/media/actions", (req: Request, res: Response) => {
    const providerParam = req.query.provider;
    const provider = typeof providerParam === "string" ? providerParam.trim() : undefined;
    if (Array.isArray(providerParam) || (provider !== undefined && provider.length > 0 && provider !== "runway" && provider !== "higgsfield")) {
      res.status(400).json({
        ok: false,
        code: "MEDIA_ACTION_INVALID_PARAMS",
        error: "provider must be runway or higgsfield",
      });
      return;
    }
    if (ctx.webAccess) {
      res.json({ actions: [] });
      return;
    }
    const deps = buildActionDeps(ctx, overrides);
    const allActions = listMediaActionEntries({
      ...(deps.mcpConnectionManager ? { mcpConnectionManager: deps.mcpConnectionManager } : {}),
      ...(deps.snapshotDir ? { snapshotDir: deps.snapshotDir } : {}),
      ...(deps.packageRoot ? { packageRoot: deps.packageRoot } : {}),
    });
    const actions = provider ? allActions.filter((entry) => entry.provider === provider) : allActions;
    res.json({ actions });
  });

  app.post("/api/media/actions", async (req: Request, res: Response) => {
    if (ctx.webAccess) {
      res.status(403).json({
        ok: false,
        code: "MEDIA_ACTION_WEB_ACCESS_DENIED",
        error: "Native MCP media actions are disabled on shared web access",
      });
      return;
    }
    try {
      const body = parseMediaActionBody(req.body);
      const deps = buildActionDeps(ctx, overrides);
      const prepared = await prepareMediaAction(deps, body);
      if (prepared.spec.readOnly) {
        const result = await executeSyncMediaAction(prepared);
        res.status(200).json(result);
        return;
      }
      const { requestId, done } = launchMediaAction(deps, prepared, {
        requestId: body.requestId!,
        sessionId: body.sessionId ?? null,
        clientNodeId: body.clientNodeId ?? null,
      });
      done.catch(() => { /* terminal error published on the job */ });
      res.status(202).json({
        ok: true,
        sync: false,
        requestId,
        action: prepared.spec.id,
        adapter: prepared.spec.adapter,
      });
    } catch (error) {
      sendMediaError(res, error, "media-actions");
    }
  });
}
