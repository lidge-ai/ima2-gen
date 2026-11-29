import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import {
  connectMcpProvider,
  getMcpProviderStatus,
  refreshMcpProvider,
  type McpConnectionState,
  type McpProviderStatus,
} from "../../lib/mcpProviders";
import type { MediaAdapter } from "../../lib/mediaCatalog";
import { loadMediaCatalog } from "../../lib/mediaCatalogStore";
import { useAppStore } from "../../store/useAppStore";

const POLL_MS = 2000;
const MAX_POLLS = 60;

function useMcpEntryFlow(mcpProvider: string, providerLabel: string, onDone?: () => void) {
  const { t } = useI18n();
  const showToast = useAppStore((s) => s.showToast);
  const [busy, setBusy] = useState<"connect" | "refresh" | null>(null);
  const [polling, setPolling] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [liveState, setLiveState] = useState<McpConnectionState | null>(null);
  const [popupUrl, setPopupUrl] = useState<string | null>(null);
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

  const handleStatus = useCallback(async (status: McpProviderStatus) => {
    if (!aliveRef.current) return;
    setLiveState(status.state);
    if (status.state === "connected") {
      stopPolling();
      setPopupUrl(null);
      setError(null);
      setTimedOut(false);
      await loadMediaCatalog(true);
      showToast(t("mediaPicker.mcpEntry.connected", { provider: providerLabel }));
      onDone?.();
    } else if (status.state === "error" || status.state === "offline") {
      stopPolling();
      setError(status.detail ?? t("mediaPicker.mcpEntry.failed", { provider: providerLabel }));
    }
  }, [onDone, providerLabel, showToast, stopPolling, t]);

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
        const status = await getMcpProviderStatus(mcpProvider);
        if (!aliveRef.current || pollSeqRef.current !== seq) return;
        await handleStatus(status);
        if (!aliveRef.current || pollSeqRef.current !== seq) return;
        if (status.state === "connected" || status.state === "error" || status.state === "offline") return;
      } catch {
        /* keep polling within bounded attempts */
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
  }, [handleStatus, mcpProvider, stopPolling]);

  const connect = useCallback(async () => {
    stopPolling();
    setBusy("connect");
    setError(null);
    setTimedOut(false);
    setPopupUrl(null);
    try {
      const status = await connectMcpProvider(mcpProvider);
      if (!aliveRef.current) return;
      await handleStatus(status);
      if (status.state === "connecting" || status.state === "auth_required" || status.authorizationUrl) {
        startPolling();
      }
    } catch (cause) {
      if (!aliveRef.current) return;
      if (cause instanceof Error && cause.message === "MCP_POPUP_BLOCKED") {
        const blockedUrl = (cause as Error & { authorizationUrl?: string }).authorizationUrl ?? null;
        setPopupUrl(blockedUrl);
        startPolling();
      } else {
        setError(cause instanceof Error ? cause.message : t("mediaPicker.mcpEntry.failed", { provider: providerLabel }));
      }
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }, [handleStatus, mcpProvider, providerLabel, startPolling, stopPolling, t]);

  const refresh = useCallback(async () => {
    setBusy("refresh");
    setError(null);
    setTimedOut(false);
    try {
      const status = await refreshMcpProvider(mcpProvider);
      if (!aliveRef.current) return;
      await handleStatus(status);
      if (status.state !== "connected") await loadMediaCatalog(true);
    } catch (cause) {
      if (aliveRef.current) {
        setError(cause instanceof Error ? cause.message : t("mediaPicker.mcpEntry.failed", { provider: providerLabel }));
      }
    } finally {
      if (aliveRef.current) setBusy(null);
    }
  }, [handleStatus, mcpProvider, providerLabel, t]);

  return { busy, polling, timedOut, liveState, popupUrl, error, connect, refresh };
}

/** Inline MCP OAuth connect/reconnect panel inside the classic model settings. */
export function MediaMcpEntry({ adapter, replacing = false, onDone }: { adapter: MediaAdapter; replacing?: boolean; onDone?: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const setSelection = useAppStore((s) => s.setMediaSelection);
  const provider = adapter.label;
  const mcpId = adapter.mcpProvider ?? adapter.id;
  const flow = useMcpEntryFlow(mcpId, provider, onDone);
  const state = flow.liveState ?? adapter.mcpState ?? "disconnected";
  const connecting = flow.busy === "connect" || flow.polling || state === "connecting";
  const isError = Boolean(flow.error) || state === "error" || state === "offline";
  const locked = adapter.mcpExecutable === false;
  const connectLabel = connecting
    ? t("mediaPicker.mcpEntry.waiting")
    : replacing || isError
      ? t("mediaPicker.mcpEntry.reconnect", { provider })
      : t("mediaPicker.mcpEntry.connect", { provider });

  return (
    <section className="media-key" aria-labelledby={id + "-title"}>
      <h4 className="media-key__title" id={id + "-title"}>
        {t(replacing ? "mediaPicker.mcpEntry.replaceTitle" : "mediaPicker.mcpEntry.title", { provider })}
      </h4>
      <p>{t("mediaPicker.mcpEntry.body", { provider })}</p>
      {locked ? (
        <p className="media-key__state" role="status">{adapter.mcpLockReason ?? t("mediaPicker.mcpEntry.locked")}</p>
      ) : (
        <div className="media-key__actions">
          <button
            type="button"
            className="modal__btn"
            disabled={flow.busy !== null}
            aria-busy={connecting || undefined}
            onClick={() => void flow.connect()}
          >
            {connectLabel}
          </button>
          {connecting || flow.popupUrl || flow.timedOut || isError ? (
            <button type="button" className="modal__btn modal__btn--secondary" disabled={flow.busy !== null} onClick={() => void flow.refresh()}>
              {t("mediaPicker.mcpEntry.refresh")}
            </button>
          ) : null}
          {replacing && onDone ? (
            <button type="button" className="modal__btn modal__btn--secondary" disabled={flow.busy !== null} onClick={onDone}>
              {t("common.cancel")}
            </button>
          ) : null}
        </div>
      )}
      {flow.popupUrl ? (
        <div className="media-key__state" role="alert">
          <p>{t("mediaPicker.mcpEntry.popupBlocked")}</p>
          <a className="media-link" href={flow.popupUrl} target="_blank" rel="noreferrer">
            {t("mediaPicker.mcpEntry.openSignIn")}<span className="sr-only"> {t("mediaPicker.key.newTab")}</span>
          </a>
        </div>
      ) : null}
      {flow.timedOut ? <p className="media-key__state" role="status">{t("mediaPicker.mcpEntry.timedOut")}</p> : null}
      {flow.error ? <p className="media-key__state" role="alert">{flow.error}</p> : null}
      {replacing ? null : (
        <p className="media-key__aside">{t("mediaPicker.key.subscription")}{" "}
          <button type="button" className="media-link" onClick={() => setSelection(null)}>{t("mediaPicker.useBuiltin")}</button>
        </p>
      )}
    </section>
  );
}
