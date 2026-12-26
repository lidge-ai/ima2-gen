import type { Options } from "express-rate-limit";
import { API_REQUEST_POLICY } from "../../config.js";

// The app-wide budget still runs before parsing. Keep a route-local ceiling
// when generation handlers are mounted on another Express app.
export const generationRatePolicy = {
  windowMs: API_REQUEST_POLICY.windowMs,
  limit: API_REQUEST_POLICY.mutations,
  legacyHeaders: false,
  standardHeaders: "draft-7",
  keyGenerator: req => req.socket.remoteAddress ?? "unknown-peer",
  message: { error: { code: "API_RATE_LIMITED", message: "Too many API requests; retry after the indicated delay" } },
} satisfies Partial<Options>;
