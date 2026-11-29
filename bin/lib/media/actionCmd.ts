import { randomUUID } from "node:crypto";
import type { ParsedArgs } from "../args.js";
import { request } from "../client.js";
import { ensureRequestIdUnused, mediaActions } from "../mediaApi.js";
import { err, out } from "../output.js";
import { openSse, sseFields } from "../sse.js";
import { inputs, jsonObject, outputFiles, typedPairs, type Dict } from "./common.js";
import { createProgress } from "./progress.js";

const VALID_PROVIDERS = new Set(["runway", "higgsfield"]);

export async function actionsCommand(base: string, args: ParsedArgs): Promise<unknown> {
  const provider = args.provider === undefined ? undefined : String(args.provider);
  if (provider !== undefined && !VALID_PROVIDERS.has(provider)) {
    throw new Error("Invalid --provider; expected runway or higgsfield");
  }
  return mediaActions(base, provider);
}

export function printActions(data: Dict): void {
  if (!Array.isArray(data.actions)) {
    out(JSON.stringify(data, null, 2));
    return;
  }
  out("id  provider  mode  available  state  label");
  for (const item of data.actions as Dict[]) {
    const mode = item.readOnly ? "sync" : "async";
    const avail = item.available ? "yes" : "no";
    out(`${String(item.id)}  ${String(item.provider)}  ${mode}  ${avail}  ${String(item.state ?? "")}  ${String(item.label ?? "")}`);
  }
}

export async function actionCommand(base: string, args: ParsedArgs): Promise<unknown> {
  const actionId = args.positional[1];
  if (!actionId) throw new Error("Action id required; run ima2 media actions");
  const requestId = typeof args["request-id"] === "string" ? args["request-id"] : `media_${randomUUID()}`;
  if (args["request-id"]) await ensureRequestIdUnused(base, requestId);
  const uploaded = await inputs(base, args.input);
  const params = { ...jsonObject(args["params-json"], "--params-json"), ...typedPairs(args.param, "--param") };
  const body: Dict = {
    action: actionId,
    requestId,
    ...(uploaded.length ? { inputs: uploaded } : {}),
    ...(Object.keys(params).length ? { params } : {}),
  };
  if (args["no-wait"]) return request<Dict>(base, "/api/media/actions", { method: "POST", body });
  const stream = await openSse(new URL("/api/events", base).href);
  const cancel = () => {
    void request(base, `/api/media/${encodeURIComponent(requestId)}/cancel`, { method: "POST" }).catch((e: Error) => err(e.message));
  };
  process.once("SIGINT", cancel);
  try {
    const response = await request<Dict>(base, "/api/media/actions", { method: "POST", body });
    if (response.sync === true) return response;
    const jobId = typeof response.requestId === "string" && response.requestId ? response.requestId : requestId;
    const progress = createProgress(jobId);
    for await (const event of stream.events) {
      if (event.event === "replay-gap") throw new Error("SSE replay gap; inspect media jobs");
      const data = sseFields(event.data);
      if (data.jobId !== jobId) continue;
      if (!args.quiet) progress(event.event, data);
      if (event.event === "error") {
        throw Object.assign(new Error(String(data.error ?? "Media action failed")), { code: data.code, body: data });
      }
      if (event.event === "done") {
        const hasOutputs = Array.isArray(data.outputs) && data.outputs.length > 0;
        return hasOutputs
          ? { ...data, paths: await outputFiles(base, data, typeof args.out === "string" ? args.out : undefined) }
          : data;
      }
    }
    throw new Error("Event stream ended before action completed; inspect media jobs");
  } finally {
    process.off("SIGINT", cancel);
    stream.close();
  }
}
