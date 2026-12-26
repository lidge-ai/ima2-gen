import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { Express, Request, Response } from "express";
import express from "express";
import { config } from "../../config.js";
import { claimNext, missingTemporaryReference, ownsClaim, recovery, renewDeliveries, type Claim } from "../generationQueue.js";
import { finishJob, lostDelivery, MAX_CONCURRENT_JOBS } from "../inflight.js";
import { logError } from "../logger.js";
import { publishJobEvent } from "../ssePublish.js";
import { isDraining, trackLocal } from "./drain.js";

type Handler = (req: Request, res: Response) => Promise<unknown>;
const handlers = new WeakMap<Express, Map<string, Handler>>();

export function recoverable(app: Express, kind: string, handler: Handler) {
  const routes = handlers.get(app) ?? new Map<string, Handler>();
  handlers.set(app, routes);
  routes.set(kind, handler);
  return handler;
}

function fail(row: Claim, code: string, status = 503) {
  const requestId = row.request_id;
  if (!ownsClaim(requestId, row.owner_id)) return;
  if (!finishJob(requestId, { owner: row.owner_id, status: "error", httpStatus: status, errorCode: code })) return;
  publishJobEvent(requestId, "error", { requestId, code, status,
    error: code === "GENERATION_OUTCOME_UNKNOWN"
      ? "Upstream completion is unknown. Inspect history before retrying."
      : "Generation could not be recovered." });
}

// Re-enter a registered handler directly, never an HTTP path supplied by storage.
// Use a detached HTTP response: only the existing SSE bus receives job events.
async function invoke(app: Express, row: Claim, handler: Handler, payload: string) {
  const socket = new Socket();
  const req = new IncomingMessage(socket) as Request;
  const res = new ServerResponse(req) as Response;
  Object.setPrototypeOf(req, express.request);
  Object.setPrototypeOf(res, express.response);
  Object.assign(req, { app, res, id: row.request_id, method: "POST",
    body: { ...JSON.parse(payload), requestId: row.request_id, async: true } });
  Object.assign(res, { req, app });
  try {
    await recovery.run(row, () => handler(req, res));
    if (res.statusCode !== 202) fail(row, "GENERATION_RECOVERY_REJECTED", res.statusCode);
  } finally {
    socket.destroy();
  }
}

export async function resumeDelivery(app: Express, row: Claim) {
  trackLocal(row.request_id);
  try {
    if (row.dispatched) return fail(row, "GENERATION_OUTCOME_UNKNOWN");
    if (row.attempts > config.inflight.maxAttempts) return fail(row, "GENERATION_RECOVERY_EXHAUSTED");
    if (missingTemporaryReference(row.request_id)) return fail(row, "GENERATION_REFERENCE_MISSING", 410);
    const handler = handlers.get(app)?.get(row.kind.startsWith("mcp-") ? "mcp" : row.kind);
    if (!handler || !row.payload || row.version !== 1) return fail(row, "GENERATION_RECOVERY_UNAVAILABLE");
    await invoke(app, row, handler, row.payload);
  } catch {
    fail(row, "GENERATION_RECOVERY_FAILED");
  }
}

export function startRecovery(app: Express, ready: Promise<void>) {
  let stopped = false;
  let connected = false;
  const run = () => {
    try {
      renewDeliveries(lostDelivery);
      if (stopped || isDraining()) return;
      for (let i = 0; i < MAX_CONCURRENT_JOBS; i++) {
        const row = claimNext(Date.now(), connected);
        if (!row) break;
        void resumeDelivery(app, row).catch(err => logError("generation", "recover:error", err));
      }
    } catch (err) {
      logError("generation", "lease:error", err);
    }
  };
  run();
  void ready.then(() => { connected = true; if (!stopped) run(); });
  const timer = setInterval(run, config.inflight.leaseMs / 3);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
