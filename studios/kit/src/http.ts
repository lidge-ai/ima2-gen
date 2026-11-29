import type { ApiErrorBody, MediaProviderError } from "./types.ts";

export interface HttpOptions {
  /** Server origin, e.g. "http://127.0.0.1:3333". Empty string means same origin. */
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: Readonly<Record<string, string>>;
}

export class StudioApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly category: MediaProviderError["category"] | undefined;
  readonly details: unknown;

  constructor(status: number, body: ApiErrorBody["error"]) {
    super(body.message);
    this.name = "StudioApiError";
    this.status = status;
    this.code = body.code;
    this.category = body.category;
    this.details = body.details;
  }
}

export class Http {
  readonly baseUrl: string;
  readonly fetchImpl: typeof fetch;
  private readonly headers: Readonly<Record<string, string>>;

  constructor(options: HttpOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.headers = options.headers ?? {};
  }

  url(path: string, query?: Readonly<Record<string, string | number | boolean | undefined>>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) params.set(key, String(value));
    }
    const qs = params.toString();
    return this.baseUrl + path + (qs ? "?" + qs : "");
  }

  async request<T>(
    method: string,
    path: string,
    init: {
      body?: unknown;
      raw?: BodyInit;
      contentType?: string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      query?: Record<string, string | number | boolean | undefined>;
      acceptStatus?: (status: number, body: unknown) => boolean;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json", ...this.headers, ...init.headers };
    let body: BodyInit | undefined;
    if (init.raw !== undefined) {
      body = init.raw;
      if (init.contentType) headers["Content-Type"] = init.contentType;
    } else if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["Content-Type"] = "application/json";
    }
    const requestInit: RequestInit = { method, headers };
    if (body !== undefined) requestInit.body = body;
    if (init.signal) requestInit.signal = init.signal;
    const response = await this.fetchImpl(this.url(path, init.query), requestInit);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    const parsed: unknown = text ? safeJson(text) : undefined;
    if (!response.ok && !init.acceptStatus?.(response.status, parsed)) {
      throw new StudioApiError(response.status, errorBody(parsed, response));
    }
    return parsed as T;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { error: { code: "NON_JSON_RESPONSE", message: text.slice(0, 200) } };
  }
}

/** Accepts both { error: { code, message } } and the server's flat { ok:false, code, error, category }. */
function errorBody(parsed: unknown, response: Response): ApiErrorBody["error"] {
  const body = parsed as Record<string, unknown> | undefined;
  const nested = body?.error as Partial<ApiErrorBody["error"]> | undefined;
  if (nested && typeof nested === "object" && typeof nested.code === "string" && typeof nested.message === "string") {
    return nested as ApiErrorBody["error"];
  }
  if (body && typeof body.code === "string") {
    const out: ApiErrorBody["error"] = { code: body.code, message: typeof body.error === "string" ? body.error : body.code };
    if (typeof body.category === "string") out.category = body.category as NonNullable<ApiErrorBody["error"]["category"]>;
    if (body.field !== undefined) out.details = { field: body.field };
    return out;
  }
  if (typeof body?.error === "string") return { code: "HTTP_" + response.status, message: body.error };
  return { code: "HTTP_" + response.status, message: response.statusText || "Request failed" };
}
