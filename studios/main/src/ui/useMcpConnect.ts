import { useCallback, useEffect, useRef, useState } from "react";
import type { McpConnectionState, McpProviderStatus } from "@ima2/studio-kit";
import { useStudioApi } from "../studio/context.tsx";

const POLL_MS = 2000;
const MAX_POLLS = 60;

export type McpAction = "connect" | "refresh" | "disconnect" | null;

export interface McpConnectController {
  busy: McpAction;
  polling: boolean;
  timedOut: boolean;
  liveState: McpConnectionState | null;
  popupBlockedUrl: string | null;
  detail: string | null;
  error: string | null;
  connect: () => Promise<void>;
  refresh: () => Promise<void>;
  disconnect: () => Promise<void>;
}

/**
 * Drives OAuth sign-in, bounded status polling (2s up to 2 min), manual refresh,
 * and disconnect for an MCP provider, refreshing the studio catalog on transitions.
 */
export function useMcpConnect(mcpProvider: string): McpConnectController {
  const studio = useStudioApi();
  const [busy, setBusy] = useState<McpAction>(null);
  const [polling, setPolling] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [liveState, setLiveState] = useState<McpConnectionState | null>(null);
  const [popupBlockedUrl, setPopupBlockedUrl] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const aliveRef = useRef(true);
  const timerRef = useRef<number | null>(null);
  const pollSeqRef = useRef(0);

  const stopPolling = useCallback(() => {
    pollSeqRef.current += 1;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (aliveRef.current) setPolling(false);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      pollSeqRef.current += 1;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const applyStatus = useCallback(
    async (status: McpProviderStatus) => {
      if (!aliveRef.current) return;
      setLiveState(status.state);
      setDetail(status.detail ?? null);
      if (status.state === "connected") {
        setPopupBlockedUrl(null);
        setError(null);
        setTimedOut(false);
        await studio.refreshCatalog();
      } else if (status.state === "error" || status.state === "offline") {
        setError(status.detail ?? status.state);
      }
    },
    [studio],
  );

  const startPolling = useCallback(() => {
    stopPolling();
    const seq = ++pollSeqRef.current;
    setPolling(true);
    setTimedOut(false);
    let attempts = 0;

    const tick = async () => {
      if (!aliveRef.current || pollSeqRef.current !== seq) return;
      attempts += 1;
      try {
        const status = await studio.client.mcp.status(mcpProvider);
        if (!aliveRef.current || pollSeqRef.current !== seq) return;
        await applyStatus(status);
        if (!aliveRef.current || pollSeqRef.current !== seq) return;
        if (status.state === "connected" || status.state === "error" || status.state === "offline") {
          stopPolling();
          return;
        }
      } catch {
        /* keep polling until bounded limit */
      }
      if (!aliveRef.current || pollSeqRef.current !== seq) return;
      if (attempts >= MAX_POLLS) {
        stopPolling();
        setTimedOut(true);
        return;
      }
      timerRef.current = window.setTimeout(() => void tick(), POLL_MS);
    };

    timerRef.current = window.setTimeout(() => void tick(), POLL_MS);
  }, [applyStatus, mcpProvider, stopPolling, studio.client.mcp]);

  const connect = useCallback(async () => {
    stopPolling();
    setBusy("connect");
    setError(null);
    setTimedOut(false);
    setPopupBlockedUrl(null);
    const popup = typeof window !== "undefined" ? window.open("about:blank", `ima2_mcp_${mcpProvider}`) : null;
    try {
      const status = await studio.client.mcp.connect(mcpProvider);
      if (!aliveRef.current) {
        popup?.close();
        return;
      }
      await applyStatus(status);
      if (status.authorizationUrl) {
        if (!/^https:\/\//i.test(status.authorizationUrl)) {
          popup?.close();
          setError("MCP_AUTH_URL_INVALID");
          return;
        }
        if (popup && !popup.closed) {
          popup.opener = null;
          popup.location.href = status.authorizationUrl;
        } else {
          setPopupBlockedUrl(status.authorizationUrl);
        }
        startPolling();
      } else {
        popup?.close();
        if (status.state === "connecting" || status.state === "auth_required") startPolling();
      }
    } catch (err) {
      popup?.close();
      if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }, [applyStatus, mcpProvider, startPolling, stopPolling, studio.client.mcp]);

  const refresh = useCallback(async () => {
    setBusy("refresh");
    setError(null);
    setTimedOut(false);
    try {
      const status = await studio.client.mcp.refresh(mcpProvider);
      if (!aliveRef.current) return;
      await applyStatus(status);
      if (status.state === "connected") stopPolling();
      else await studio.refreshCatalog();
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }, [applyStatus, mcpProvider, stopPolling, studio]);

  const disconnect = useCallback(async () => {
    stopPolling();
    setBusy("disconnect");
    setError(null);
    setTimedOut(false);
    setPopupBlockedUrl(null);
    try {
      const status = await studio.client.mcp.disconnect(mcpProvider);
      if (!aliveRef.current) return;
      setLiveState(status.state);
      setDetail(status.detail ?? null);
      await studio.refreshCatalog();
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }, [mcpProvider, stopPolling, studio]);

  return { busy, polling, timedOut, liveState, popupBlockedUrl, detail, error, connect, refresh, disconnect };
}
