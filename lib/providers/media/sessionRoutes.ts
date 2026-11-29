import { gptAuthStatus, grokAuthStatus } from "../../authStatus.js";
import { resolveChatgptSession } from "../../chatgptAuth.js";
import { oauthFetch, usesNativeOAuth } from "../../codexBackend/index.js";
import { resolveGrokCredential } from "../../grokRuntime.js";
import type { RuntimeContext } from "../../runtimeContext.js";
import { loadGrokCredentials } from "../../xaiAuth.js";
import type {
  MediaSessionOpened,
  MediaSessionOpenOptions,
  MediaSessionProvider,
  MediaSessionProviderSnapshot,
  MediaSessionRuntime,
  MediaSessionState,
} from "./contract.js";

/**
 * Subscription routes for workflows (L6 subscription presets): a registered media
 * adapter driven with a signed-in session instead of a saved API key.
 * - xai-oauth: the xai adapter with the Grok OAuth access token (a bearer for api.x.ai).
 * - openai-oauth: the openai Images adapter over the GPT OAuth transport; requests to
 *   https://api.openai.com/<path> are sent through oauthFetch(<path>).
 */
export interface SessionRoute {
  /** The registered adapter that speaks this upstream's API. */
  adapterId: string;
  label: string;
  open(signal: AbortSignal): Promise<{ apiKey: string; fetch?: typeof fetch; baseUrl?: string }>;
}

const OPENAI_API = "https://api.openai.com";

function oauthTransport(ctx: RuntimeContext): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(`${OPENAI_API}/`)) return Promise.reject(new Error("GPT OAuth transport only reaches api.openai.com paths"));
    return oauthFetch({ oauthUrl: ctx.oauthUrl, oauthTransport: ctx.oauthTransport, config: ctx.config }, url.slice(OPENAI_API.length), init ?? {});
  }) as typeof fetch;
}

function grokRefreshTransport(
  ctx: RuntimeContext,
  initialToken: string,
  baseFetch: typeof fetch,
  secrets: string[],
  onSecret?: (secret: string) => void,
): typeof fetch {
  let currentToken = initialToken;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const withBearer = (token: string): RequestInit => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", "Bearer " + token);
      return { ...init, headers };
    };
    const first = await baseFetch(input, withBearer(currentToken));
    if (first.status !== 401) return first;
    const refreshed = await resolveGrokCredential(ctx, "grok", {
      forceRefresh: true,
      rejectedAccessToken: currentToken,
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    const nextToken = refreshed.kind === "oauth" ? refreshed.token : refreshed.key;
    currentToken = nextToken;
    if (nextToken) {
      if (!secrets.includes(nextToken)) secrets.push(nextToken);
      onSecret?.(nextToken);
    }
    return baseFetch(input, withBearer(nextToken));
  }) as typeof fetch;
}

function snapshotOpenAiOauth(ctx: RuntimeContext): MediaSessionProviderSnapshot {
  if (usesNativeOAuth(ctx)) {
    const session = resolveChatgptSession(ctx.config.storage.configDir);
    const status = gptAuthStatus(session);
    const ready = status.loggedIn && Boolean(session?.accountId);
    const state: MediaSessionState = ready
      ? "ready"
      : status.health === "reauth_required"
        ? "reauth_required"
        : "not_logged_in";
    return { ready, state, loginCommand: "ima2 login" };
  }
  const ready = ctx.oauthReadyState === "ready";
  return { ready, state: ready ? "ready" : "not_logged_in", loginCommand: "ima2 login" };
}

function snapshotXaiOauth(ctx: RuntimeContext): MediaSessionProviderSnapshot {
  const status = grokAuthStatus(loadGrokCredentials(ctx.grokAuthHomeDir));
  const ready = status.loggedIn;
  const state: MediaSessionState = ready
    ? "ready"
    : status.health === "reauth_required"
      ? "reauth_required"
      : "not_logged_in";
  return { ready, state, loginCommand: "ima2 grok login" };
}

/**
 * Runtime backing first-class route: "session" adapters (openai-oauth, xai-oauth).
 * snapshot() is synchronous and network-free; open() attaches the live OAuth transport
 * or bearer token with one-shot 401 refresh+replay for Grok.
 */
export function createMediaSessionRuntime(
  ctx: RuntimeContext,
  baseFetch: typeof fetch = globalThis.fetch,
): MediaSessionRuntime {
  return {
    snapshot(): Readonly<Record<string, MediaSessionProviderSnapshot>> {
      return {
        "openai-oauth": snapshotOpenAiOauth(ctx),
        "xai-oauth": snapshotXaiOauth(ctx),
      };
    },
    async open(provider: MediaSessionProvider, signal: AbortSignal, options?: MediaSessionOpenOptions): Promise<MediaSessionOpened> {
      if (provider === "openai-oauth") {
        return { apiKey: "gpt-oauth-session", fetch: oauthTransport(ctx), baseUrl: OPENAI_API };
      }
      const credential = await resolveGrokCredential(ctx, "grok", { signal });
      const token = credential.kind === "oauth" ? credential.token : credential.key;
      const secrets = token ? [token] : [];
      if (token) options?.onSecret?.(token);
      return {
        apiKey: token,
        fetch: grokRefreshTransport(ctx, token, baseFetch, secrets, options?.onSecret),
        secrets,
      };
    },
  };
}

export function createSessionRoutes(ctx: RuntimeContext): Record<string, SessionRoute> {
  return {
    "xai-oauth": {
      adapterId: "xai-video",
      label: "Grok subscription (Grok OAuth)",
      async open(signal) {
        const credential = await resolveGrokCredential(ctx, "grok", { signal });
        return { apiKey: credential.kind === "oauth" ? credential.token : credential.key };
      },
    },
    "openai-oauth": {
      adapterId: "openai",
      label: "ChatGPT subscription (GPT OAuth)",
      async open() {
        // The proxy or native transport holds the session; the adapter's key header is ignored upstream.
        return { apiKey: "gpt-oauth-session", fetch: oauthTransport(ctx), baseUrl: OPENAI_API };
      },
    },
  };
}
