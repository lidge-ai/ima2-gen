import { useEffect, useRef, useState } from "react";
import type { CatalogModel, CatalogProvider, SessionState } from "@ima2/studio-kit";
import { useT } from "../../i18n.ts";
import { useStudioApi } from "../../studio/context.tsx";
import { ModelName, ProviderName } from "../../ui/ModelName.tsx";
import { M } from "./messages.ts";

interface Props {
  provider: CatalogProvider;
  models: readonly CatalogModel[];
  focused: boolean;
}

function badgeFor(
  state: SessionState,
  ready: boolean,
): { key: "sessionReady" | "sessionReauth" | "sessionNotLoggedIn"; cls: string } {
  if (ready || state === "ready") return { key: "sessionReady", cls: "key-status key-status-ok" };
  if (state === "reauth_required") return { key: "sessionReauth", cls: "key-status key-status-warn" };
  return { key: "sessionNotLoggedIn", cls: "key-status" };
}

export function SessionProviderRow({ provider, models, focused }: Props) {
  const t = useT(M);
  const studio = useStudioApi();
  const rowRef = useRef<HTMLElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (focused) {
      rowRef.current?.scrollIntoView({ block: "center" });
      refreshRef.current?.focus({ preventScroll: true });
    }
  }, [focused]);

  const effectiveState: SessionState = provider.sessionState ?? (provider.keyConfigured ? "ready" : "not_logged_in");
  const badge = badgeFor(effectiveState, provider.keyConfigured);
  const cmd = provider.sessionLoginCommand ?? "ima2 login";

  const refresh = async () => {
    setBusy(true);
    try {
      await studio.refreshCatalog();
    } finally {
      setBusy(false);
    }
  };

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
        <p className="key-hint">{t("sessionAccountHint")}</p>
      </div>
      <div className="key-controls">
        <div className="key-actions">
          <code>{cmd}</code>
          <button
            ref={refreshRef}
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void refresh()}
          >
            {t("mcpRefresh")}
          </button>
        </div>
        {!provider.keyConfigured ? (
          <p className="key-hint">
            {t(effectiveState === "reauth_required" ? "sessionReauthHint" : "sessionSignInHint")}
          </p>
        ) : null}
      </div>
    </article>
  );
}
