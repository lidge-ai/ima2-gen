import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { mimeFromName } from "../../lib/providers/media/mime.js";
import { fetchServer, request, type RequestOptions } from "./client.js";
import { MediaApiError, scrub, toMediaApiError } from "./mediaErrors.js";
import { openMediaSse, waitForJob, type WaitOptions } from "./mediaWait.js";
export { waitForJob } from "./mediaWait.js";
type Dict = Record<string, unknown>;
type Input = Dict & { role?: string; path?: string };
type Cursor = { before: string | number; beforeFilename: string };
type Catalog = { adapters: Dict[]; models: (Dict & { routes: Dict[] })[]; routingPolicy?: string };
type Filters = { kind?: string; vendor?: string; task?: string; model?: string; adapter?: string; keyed?: boolean; maxUsd?: number; policy?: string };
async function call<T>(base: string, path: string, options?: RequestOptions, secrets: string[] = []): Promise<T> {
  try { return await request<T>(base, path, options); } catch (error) { throw toMediaApiError(error, secrets); }
}
const post = <T>(base: string, path: string, body: unknown) => call<T>(base, path, { method: "POST", body });
const enc = encodeURIComponent;
const INPUT_FIELDS = ["ref", "url", "filename", "path", "dataUrl", "mimeType"];
export function normalizeMediaBody(body: Dict): Dict {
  return Object.fromEntries(Object.entries(body).flatMap(([key, value]) => {
    if (key !== "model" && key !== "task" && (value === null || value === "")) return [];
    if (key === "inputs" && Array.isArray(value)) return [[key, value.map((entry: Dict) => Object.fromEntries(Object.entries(entry).filter(([k, v]) => !INPUT_FIELDS.includes(k) || (v !== "" && v !== null))))]];
    return [[key, value]];
  }));
}
export function filterCatalog<T extends Catalog>(data: T, filters: Filters): T {
  const models = data.models.filter((m) => (!filters.kind || m.kind === filters.kind) && (!filters.vendor || m.vendor === filters.vendor) && (!filters.model || m.id === filters.model) && (!filters.task || (Array.isArray(m.tasks) && m.tasks.includes(filters.task)))).map((m) => ({ ...m, routes: m.routes.filter((r) => {
    if (filters.adapter && r.adapter !== filters.adapter) return false;
    if (filters.keyed !== undefined && Boolean(r.hasKey) !== filters.keyed) return false;
    if (filters.maxUsd !== undefined) {
      const prices = (Array.isArray(r.pricing) ? r.pricing as Dict[] : []).map((p) => p.usd).filter((n): n is number => typeof n === "number");
      if (!prices.length || Math.min(...prices) > filters.maxUsd) return false;
    }
    return true;
  }) })).filter((m) => m.routes.length > 0);
  return { ...data, models };
}
function redactAdapter(adapter: Dict): Dict {
  const { maskedKey: _maskedKey, ...rest } = adapter;
  if (Array.isArray(rest.extraFields)) rest.extraFields = (rest.extraFields as Dict[]).map(({ value: _value, ...field }) => field);
  if (rest.status && typeof rest.status === "object") { const { maskedKey: _key, ...status } = rest.status as Dict; rest.status = status; }
  return rest;
}
export function publicCatalog<T extends Catalog>(data: T): T { return { ...data, adapters: data.adapters.map(redactAdapter) }; }
export async function catalog(base: string, filters: Filters = {}) {
  const qs = new URLSearchParams();
  if (filters.kind) qs.set("kind", filters.kind);
  if (filters.policy) qs.set("policy", filters.policy);
  const query = qs.toString();
  const data = await call<Catalog>(base, `/api/media/catalog${query ? `?${query}` : ""}`);
  return filterCatalog(data, filters);
}
export async function keyStatus(base: string, options: { redact?: boolean } = {}) {
  const [vocab, status] = await Promise.all([call<{ vocabularies: Dict[] }>(base, "/api/keys/vocabulary"), call<Dict>(base, "/api/keys/status")]);
  return { vocabularies: vocab.vocabularies.map((v) => {
    const state = status[String(v.vocabulary)] as Dict | undefined;
    const item = { ...v, status: state ? { configured: state.configured, source: state.source, valid: state.valid, maskedKey: state.maskedKey } : null };
    return options.redact ? redactAdapter(item) : item;
  }) };
}
function scrubResult(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return scrub(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => scrubResult(entry, secrets));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrubResult(entry, secrets)]));
  return value;
}
export async function validateKey(base: string, vocab: string, body: { apiKey?: string; extra?: Record<string, string> }) {
  const secrets = [body.apiKey ?? "", ...Object.values(body.extra ?? {})];
  const response = await call<Dict>(base, `/api/keys/${enc(vocab)}/validate`, { method: "POST", body }, secrets);
  return scrubResult(response, secrets) as Dict;
}
export function deleteKey(base: string, vocab: string) { return call<Dict>(base, `/api/keys/${enc(vocab)}`, { method: "DELETE" }); }
function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new MediaApiError("MEDIA_WAIT_ABORTED", "If you cancel after the job was submitted, it keeps running; check media_job_status with your requestId.");
}
export async function uploadInputs(base: string, inputs: Input[], signal?: AbortSignal): Promise<Input[]> {
  checkAbort(signal);
  for (const input of inputs) if (input.path && !existsSync(input.path)) throw new MediaApiError("MEDIA_INPUT_NOT_FOUND", `Input file not found: ${input.path}`);
  const result = await Promise.all(inputs.map(async (input) => {
    checkAbort(signal);
    if (!input.path) return input;
    const mime = mimeFromName(input.path);
    if (!mime) throw new MediaApiError("MEDIA_INPUT_INVALID", `Unknown input MIME type: ${input.path}`);
    const body = await readFile(input.path);
    checkAbort(signal);
    const uploaded = await call<{ ref: string }>(base, "/api/media/inputs", { method: "POST", raw: true, body, headers: { "Content-Type": mime } });
    checkAbort(signal);
    const { path: _path, ...rest } = input;
    return { ...rest, ref: uploaded.ref };
  }));
  checkAbort(signal);
  return result;
}
export function estimate(base: string, body: Dict) { return post<Dict>(base, "/api/media/estimate", normalizeMediaBody(body)); }
function terminal(status: unknown): boolean { return ["completed", "done", "error", "failed", "canceled", "cancelled"].includes(String(status)); }
export async function jobStatus(base: string, id: string) {
  const response = await call<Dict>(base, `/api/media/jobs/${enc(id)}`);
  const job = (response.job && typeof response.job === "object" ? response.job : response) as Dict;
  return { ...response, pollAfterSeconds: terminal(job.status) ? 0 : 5 };
}
export function jobs(base: string, all = false) { return call<Dict>(base, `/api/media/jobs${all ? "?status=all" : ""}`); }
export function cancel(base: string, id: string) { return post<Dict>(base, `/api/media/${enc(id)}/cancel`, {}); }
export async function ensureRequestIdUnused(base: string, id: string, signal?: AbortSignal): Promise<void> {
  checkAbort(signal);
  let found = false;
  try { await jobStatus(base, id); found = true; }
  catch (error) { checkAbort(signal); const e = toMediaApiError(error); if (e.code !== "MEDIA_JOB_UNKNOWN" || e.status !== 404) throw e; }
  checkAbort(signal);
  if (!found) {
    const history = await call<{ items: Dict[] }>(base, `/api/history?requestId=${enc(id)}&includeAudio=true`);
    checkAbort(signal);
    found = history.items.length > 0;
  }
  if (found) throw new MediaApiError("REQUEST_ID_IN_USE", `requestId ${id} was already submitted; check media_job_status / media_result`, { category: "invalid-request" });
}
type SubmitOptions = WaitOptions & { requestId?: string; wait: boolean };
async function submit(base: string, path: string, body: Dict, options: SubmitOptions, checked = false): Promise<Dict> {
  const id = options.requestId ?? `media_${randomUUID()}`;
  checkAbort(options.signal);
  if (options.requestId && !checked) await ensureRequestIdUnused(base, id, options.signal);
  checkAbort(options.signal);
  if (!options.wait) {
    const response = await post<Dict>(base, path, { ...body, requestId: id });
    checkAbort(options.signal);
    return response;
  }
  let stream: Awaited<ReturnType<typeof openMediaSse>>;
  try { stream = await openMediaSse(base, options.signal); } catch (error) { checkAbort(options.signal); throw error; }
  try { checkAbort(options.signal); await post(base, path, { ...body, requestId: id }); checkAbort(options.signal); return await waitForJob(stream, id, options); }
  finally { stream.close(); }
}
export async function submitMedia(base: string, body: Dict, options: SubmitOptions) {
  checkAbort(options.signal);
  if (options.requestId) await ensureRequestIdUnused(base, options.requestId, options.signal);
  checkAbort(options.signal);
  const normalized = normalizeMediaBody(body);
  if (Array.isArray(normalized.inputs)) normalized.inputs = await uploadInputs(base, normalized.inputs as Input[], options.signal);
  checkAbort(options.signal);
  return submit(base, "/api/media", normalized, options, true);
}
/** Waits up to timeoutMs (max 60 s) and returns the job status; timedOut marks a job that is still running. */
export async function waitJob(base: string, id: string, options: WaitOptions): Promise<Dict & { pollAfterSeconds: number; timedOut?: boolean }> {
  const stream = await openMediaSse(base, options.signal);
  try {
    const status = await jobStatus(base, id);
    if (status.pollAfterSeconds === 0) return status;
    try {
      await waitForJob(stream, id, { ...options, timeoutMs: Math.min(options.timeoutMs, 60000) });
    } catch (error) {
      const code = (error as MediaApiError).code;
      if (code === "MEDIA_WAIT_TIMEOUT") return { ...await jobStatus(base, id), timedOut: true };
      if (code === "MEDIA_WAIT_ABORTED" || code === "MEDIA_EVENTS_GAP" || code === "SERVER_UNREACHABLE") throw error;
    }
    return await jobStatus(base, id);
  } finally { stream.close(); }
}
export async function result(base: string, id: string) {
  const data = await call<{ items: Dict[] }>(base, `/api/history?requestId=${enc(id)}&includeAudio=true`);
  const outputs = data.items.map(({ filename, url, mediaType, mimeType }) => ({ filename, url, mediaType, ...(mimeType !== undefined && { mimeType }) }));
  if (outputs.length) return { requestId: id, outputs };
  const status = await jobStatus(base, id);
  throw new MediaApiError(status.pollAfterSeconds ? "MEDIA_RESULT_PENDING" : "MEDIA_RESULT_MISSING", status.pollAfterSeconds ? "Job is still running" : "No saved outputs found");
}
export async function saveOutputs(base: string, outputs: Dict[], dir: string): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const paths: string[] = [];
  for (const output of outputs) {
    const filename = output.filename;
    if (typeof filename !== "string" || !filename || basename(filename) !== filename || filename === "." || filename === "..") throw new MediaApiError("MEDIA_OUTPUT_INVALID", "Invalid output filename");
    let response: Response;
    try { response = await fetchServer(base, `/generated/${enc(filename)}`); } catch (error) { throw toMediaApiError(error); }
    if (!response.ok) throw new MediaApiError("MEDIA_OUTPUT_DOWNLOAD_FAILED", `Output download failed: HTTP ${response.status}`, { status: response.status });
    const path = join(dir, filename); await writeFile(path, Buffer.from(await response.arrayBuffer())); paths.push(path);
  }
  return paths;
}
export async function history(base: string, options: { limit?: number; kind?: string; cursor?: Cursor } = {}) {
  const limit = options.limit ?? 50, items: Dict[] = [];
  let cursor = options.cursor;
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ limit: "50", includeAudio: "true" });
    if (cursor) { params.set("before", String(cursor.before)); params.set("beforeFilename", cursor.beforeFilename); }
    const data = await call<{ items: Dict[]; nextCursor?: Cursor | null }>(base, `/api/history?${params}`);
    for (const item of data.items) if (typeof item.provider === "string" && /^(media|workflow):/.test(item.provider) && (!options.kind || item.mediaType === options.kind)) {
      items.push(item);
      if (items.length === limit) return { items };
    }
    if (!data.nextCursor) return { items };
    cursor = data.nextCursor;
  }
  return { items, truncated: true, cursor };
}
export function workflows(base: string) { return call<Dict>(base, "/api/workflows"); }
export function workflowSchema(base: string, id: string) { return call<Dict>(base, `/api/workflows/${enc(id)}/schema`); }
async function workflowValues(base: string, values: Dict, signal?: AbortSignal): Promise<Dict> {
  checkAbort(signal);
  const entries = await Promise.all(Object.entries(values).map(async ([key, value]) => {
    if (!Array.isArray(value)) return [key, value];
    return [key, await uploadInputs(base, value.map((v: unknown) => v && typeof v === "object" ? v as Input : { value: v }), signal).then((items) => items.map((v, i) => "value" in v && Object.keys(v).length === 1 ? value[i] : v))];
  }));
  checkAbort(signal);
  return Object.fromEntries(entries);
}
export async function workflowEstimate(base: string, id: string, values: Dict, selection: Dict) {
  return post<Dict>(base, `/api/workflows/${enc(id)}/estimate`, { values: await workflowValues(base, values), selection });
}
export async function workflowRun(base: string, id: string, values: Dict, selection: Dict, options: SubmitOptions) {
  checkAbort(options.signal);
  if (options.requestId) await ensureRequestIdUnused(base, options.requestId, options.signal);
  checkAbort(options.signal);
  const uploaded = await workflowValues(base, values, options.signal);
  checkAbort(options.signal);
  return submit(base, `/api/workflows/${enc(id)}`, { values: uploaded, selection }, options, true);
}
export function tools(base: string) { return call<Dict>(base, "/api/media/tools"); }
async function callMcpState(base: string, path: string, options?: RequestOptions): Promise<Dict> {
  try { return await request<Dict>(base, path, options); } catch (error) {
    const body = (error as { body?: unknown } | null)?.body;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const status = (body as Dict).status;
      if (status && typeof status === "object" && !Array.isArray(status)) return body as Dict;
    }
    throw toMediaApiError(error);
  }
}
export function mcpProviders(base: string) { return call<Dict>(base, "/api/mcp/providers"); }
export function mcpStatus(base: string, id: string) { return callMcpState(base, `/api/mcp/providers/${enc(id)}/status`); }
export function mcpConnect(base: string, id: string) { return callMcpState(base, `/api/mcp/providers/${enc(id)}/connect`, { method: "POST", body: {} }); }
export function mcpRefresh(base: string, id: string) { return callMcpState(base, `/api/mcp/providers/${enc(id)}/refresh`, { method: "POST", body: {} }); }
export function mcpDisconnect(base: string, id: string) { return callMcpState(base, `/api/mcp/providers/${enc(id)}/connection`, { method: "DELETE" }); }
export function mcpModels(base: string, id: string) { return call<Dict>(base, `/api/mcp/providers/${enc(id)}/models`); }
export function routingPolicy(base: string) { return call<Dict>(base, "/api/media/routing-policy"); }
export function setRoutingPolicy(base: string, policy: string) { return call<Dict>(base, "/api/media/routing-policy", { method: "PUT", body: { policy } }); }
export function mediaProviders(base: string) { return call<Dict>(base, "/api/media/providers"); }
export async function addMediaProvider(base: string, body: Dict, secrets: string[] = []) {
  const response = await call<Dict>(base, "/api/media/providers", { method: "POST", body }, secrets);
  return secrets.length ? scrubResult(response, secrets) as Dict : response;
}
export async function updateMediaProvider(base: string, id: string, body: Dict, secrets: string[] = []) {
  const response = await call<Dict>(base, `/api/media/providers/${enc(id)}`, { method: "PUT", body }, secrets);
  return secrets.length ? scrubResult(response, secrets) as Dict : response;
}
export function removeMediaProvider(base: string, id: string) { return call<Dict>(base, `/api/media/providers/${enc(id)}`, { method: "DELETE" }); }
export function testMediaProvider(base: string, id: string) { return post<Dict>(base, `/api/media/providers/${enc(id)}/test`, {}); }
export function customMcpProviders(base: string) { return call<Dict>(base, "/api/mcp/custom-providers"); }
export async function addCustomMcpProvider(base: string, body: Dict, secrets: string[] = []) {
  const response = await call<Dict>(base, "/api/mcp/custom-providers", { method: "POST", body }, secrets);
  return secrets.length ? scrubResult(response, secrets) as Dict : response;
}
export async function updateCustomMcpProvider(base: string, id: string, body: Dict, secrets: string[] = []) {
  const response = await call<Dict>(base, `/api/mcp/custom-providers/${enc(id)}`, { method: "PUT", body }, secrets);
  return secrets.length ? scrubResult(response, secrets) as Dict : response;
}
export function removeCustomMcpProvider(base: string, id: string) { return call<Dict>(base, `/api/mcp/custom-providers/${enc(id)}`, { method: "DELETE" }); }
export function mediaActions(base: string, provider?: string) {
  return call<Dict>(base, `/api/media/actions${provider ? `?provider=${enc(provider)}` : ""}`);
}
export async function submitMediaAction(base: string, body: Dict, options: Partial<SubmitOptions> = {}): Promise<Dict> {
  checkAbort(options.signal);
  const explicitId = options.requestId ?? (typeof body.requestId === "string" && body.requestId ? body.requestId : undefined);
  const id = explicitId ?? `media_${randomUUID()}`;
  if (explicitId) await ensureRequestIdUnused(base, id, options.signal);
  checkAbort(options.signal);
  const payload: Dict = { ...body, requestId: id };
  if (Array.isArray(payload.inputs)) payload.inputs = await uploadInputs(base, payload.inputs as Input[], options.signal);
  checkAbort(options.signal);
  if (!options.wait) {
    const response = await post<Dict>(base, "/api/media/actions", payload);
    checkAbort(options.signal);
    return response;
  }
  let stream: Awaited<ReturnType<typeof openMediaSse>>;
  try { stream = await openMediaSse(base, options.signal); } catch (error) { checkAbort(options.signal); throw error; }
  try {
    checkAbort(options.signal);
    const response = await post<Dict>(base, "/api/media/actions", payload);
    checkAbort(options.signal);
    if (response.sync === true) return response;
    const jobId = typeof response.requestId === "string" && response.requestId ? response.requestId : id;
    const waitOpts: WaitOptions = {
      timeoutMs: options.timeoutMs ?? 600_000,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    };
    return await waitForJob(stream, jobId, waitOpts);
  } finally { stream.close(); }
}
