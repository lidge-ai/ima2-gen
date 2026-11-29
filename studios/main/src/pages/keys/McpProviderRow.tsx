import { useEffect, useRef } from "react";
import type { CatalogModel, CatalogProvider, McpConnectionState } from "@ima2/studio-kit";
import { useT } from "../../i18n.ts";
import { Icon } from "../../ui/Icon.tsx";
import { ModelName, ProviderName } from "../../ui/ModelName.tsx";
import { useMcpConnect } from "../../ui/useMcpConnect.ts";
import { M } from "./messages.ts";

interface Props {
  provider: CatalogProvider;
  models: readonly CatalogModel[];
  focused: boolean;
}

function statusMeta(
  state: McpConnectionState,
  locked: boolean,
  connecting: boolean,
): { key: "mcpConnected" | "mcpWaiting" | "mcpLocked" | "mcpError" | "mcpDisconnected"; cls: string } {
  if (locked) return { key: "mcpLocked", cls: "key-status key-status-warn" };
  if (connecting || state === "connecting" || state === "auth_required") {
    return { key: "mcpWaiting", cls: "key-status key-status-warn" };
  }
  if (state === "connected") return { key: "mcpConnected", cls: "key-status key-status-ok" };
  if (state === "error" || state === "offline") return { key: "mcpError", cls: "key-status key-status-error" };
  return { key: "mcpDisconnected", cls: "key-status" };
}

export function McpProviderRow({ provider, models, focused }: Props) {
  const t = useT(M);
  const rowRef = useRef<HTMLElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const mcpId = provider.mcpProvider ?? provider.id;
  const mcp = useMcpConnect(mcpId);

  useEffect(() => {
    if (focused) {
      rowRef.current?.scrollIntoView({ block: "center" });
      primaryRef.current?.focus({ preventScroll: true });
    }
  }, [focused]);

  const effectiveState: McpConnectionState =
    mcp.liveState ?? provider.mcpState ?? (provider.keyConfigured ? "connected" : "disconnected");
  const locked = provider.mcpExecutable === false;
  const connecting = mcp.busy === "connect" || mcp.polling || effectiveState === "connecting";
  const isError = Boolean(mcp.error) || effectiveState === "error" || effectiveState === "offline";
  const isConnected = effectiveState === "connected";
  const badge = statusMeta(effectiveState, locked, connecting);
  const primaryLabel = connecting
    ? t("mcpWaitingBtn")
    : t(isError ? "mcpReconnect" : "mcpConnect", { provider: provider.label });

  return (
    <article className="key-row" ref={rowRef} aria-label={provider.label}>
      <div className="key-info">
        <h3>
          <ProviderName id={provider.id} size={20} />
        </h3>
        <span className={badge.cls}>{t(badge.key)}</span>
        <p>
          {t(models.length === 1 ? "oneModel" : "models", { count: models.length })}
          {models.length ? ": " : ""}
          {models.slice(0, 3).map((model, index) => (
            <span key={model.id}>
              {index ? ", " : ""}
              <ModelName id={model.id} />
            </span>
          ))}
          {models.length > 3 ? ", …" : ""}
        </p>
        <p className="key-hint">{locked ? (provider.mcpLockReason ?? t("mcpLockedHint")) : t("mcpAccountHint")}</p>
      </div>
      <div className="key-controls">
        <div className="key-actions">
          {!locked && !isConnected ? (
            <button
              ref={primaryRef}
              type="button"
              className="btn btn-primary"
              disabled={mcp.busy !== null}
              aria-busy={connecting || undefined}
              onClick={() => void mcp.connect()}
            >
              {primaryLabel}
            </button>
          ) : null}
          {isConnected || connecting || mcp.popupBlockedUrl || mcp.timedOut || isError || locked ? (
            <button
              ref={isConnected || locked ? primaryRef : undefined}
              type="button"
              className="btn"
              disabled={mcp.busy !== null}
              onClick={() => void mcp.refresh()}
            >
              {t("mcpRefresh")}
            </button>
          ) : null}
          {isConnected ? (
            <button type="button" className="btn" disabled={mcp.busy !== null} onClick={() => void mcp.disconnect()}>
              {t("mcpDisconnect")}
            </button>
          ) : null}
        </div>
        {mcp.popupBlockedUrl ? (
          <p role="alert" className="key-status key-status-warn">
            {t("mcpPopupBlocked")}{" "}
            <a href={mcp.popupBlockedUrl} target="_blank" rel="noreferrer">
              {t("mcpOpenSignIn")} <Icon name="external" size={14} />
              <span className="key-new-tab">{t("newTab")}</span>
            </a>
          </p>
        ) : null}
        {mcp.timedOut ? (
          <p role="status" className="key-status key-status-warn">
            {t("mcpTimedOut")}
          </p>
        ) : null}
        {mcp.error ? (
          <p role="alert" className="key-result-error">
            {mcp.error}
          </p>
        ) : null}
        {!mcp.error && mcp.detail ? (
          <p role="status" className="key-result">
            {mcp.detail}
          </p>
        ) : null}
      </div>
    </article>
  );
}
