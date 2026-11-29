import { useId, useState, type KeyboardEvent } from "react";
import type { CatalogProvider, CatalogRoute } from "@ima2/studio-kit";
import { messages, useT } from "../i18n.ts";
import { href } from "../router.ts";
import { useStudioApi } from "../studio/context.tsx";
import { Icon } from "./Icon.tsx";
import { useMcpConnect } from "./useMcpConnect.ts";
import { VendorLogo } from "./VendorLogo.tsx";

const M = messages(
  {
    title: "Add a key to run this model",
    body: "ima2 calls the provider with your own key at its published price. Paste a key here; your prompt and settings stay as they are.",
    mcpTitle: "Connect {provider} to run this model",
    mcpBody: "Runs on your connected {provider} account credits. Your prompt and settings stay as they are.",
    sessionTitle: "Sign in to {provider} to run this model",
    sessionBody: "Uses your signed-in {provider} account subscription or credits. Your prompt and settings stay as they are.",
    sessionHint: "Run this command in your terminal to sign in, then click Refresh:",
    sessionReauth: "Your {provider} session expired. Sign in again, then click Refresh:",
    sessionReady: "Signed in. You can generate now.",
    via: "Key for",
    get: "Get a key from {provider}",
    newTab: "(new tab)",
    key: "API key",
    show: "Show",
    hide: "Hide",
    save: "Save key",
    saving: "Checking the key",
    saved: "Key saved. You can generate now.",
    failed: "The key was not saved: {reason}",
    required: "(required)",
    allKeys: "All API keys",
    allAccounts: "Keys & accounts",
    mcpConnect: "Connect {provider}",
    mcpReconnect: "Reconnect {provider}",
    mcpWaiting: "Waiting for browser sign-in...",
    mcpRefresh: "Refresh",
    mcpConnected: "Connected. You can generate now.",
    mcpLocked: "Execution is currently unavailable for this account.",
    mcpPopupBlocked: "Pop-up was blocked. Open the sign-in page, then click Refresh.",
    mcpOpenSignIn: "Open sign-in page",
    mcpTimedOut: "Sign-in did not finish in time. Click Refresh or try connecting again.",
  },
  {
    title: "이 모델을 실행하려면 키가 필요해요",
    body: "ima2는 내 키로 제공업체를 부르고, 제공업체가 공개한 가격을 그대로 써요. 여기에 키를 붙여 넣으면 프롬프트와 설정은 그대로 남아요.",
    mcpTitle: "이 모델을 실행하려면 {provider} 연결이 필요해요",
    mcpBody: "연결된 {provider} 계정의 크레딧으로 실행해요. 프롬프트와 설정은 그대로 남아요.",
    sessionTitle: "이 모델을 실행하려면 {provider} 로그인이 필요해요",
    sessionBody: "로그인한 {provider} 계정의 구독 또는 크레딧으로 실행해요. 프롬프트와 설정은 그대로 남아요.",
    sessionHint: "터미널에서 아래 명령으로 로그인한 뒤 새로고침을 눌러 주세요:",
    sessionReauth: "{provider} 세션이 만료되었어요. 다시 로그인한 뒤 새로고침을 눌러 주세요:",
    sessionReady: "로그인을 확인했어요. 이제 생성할 수 있어요.",
    via: "키를 넣을 곳",
    get: "{provider}에서 키 발급",
    newTab: "(새 탭)",
    key: "API 키",
    show: "보기",
    hide: "숨기기",
    save: "키 저장",
    saving: "키 확인 중",
    saved: "키를 저장했어요. 이제 생성할 수 있어요.",
    failed: "키를 저장하지 못했어요: {reason}",
    required: "(필수)",
    allKeys: "전체 API 키",
    allAccounts: "API 키 및 연결된 계정",
    mcpConnect: "{provider} 연결",
    mcpReconnect: "{provider} 다시 연결",
    mcpWaiting: "브라우저 로그인을 기다리는 중...",
    mcpRefresh: "새로고침",
    mcpConnected: "연결했어요. 이제 생성할 수 있어요.",
    mcpLocked: "이 계정은 현재 실행이 잠겨 있어요.",
    mcpPopupBlocked: "팝업이 차단되었어요. 로그인 페이지를 연 뒤 새로고침을 눌러 주세요.",
    mcpOpenSignIn: "로그인 페이지 열기",
    mcpTimedOut: "로그인이 시간 내에 끝나지 않았어요. 새로고침하거나 다시 연결해 주세요.",
  },
);

type Key = keyof typeof M.en;
type Translate = (key: Key, vars?: Record<string, string | number>) => string;

interface Props {
  routes: readonly CatalogRoute[];
  providers: readonly CatalogProvider[];
}

interface Row {
  route: CatalogRoute;
  provider: CatalogProvider;
}

/** Direct routes first, then the cheapest published price; unknown prices last. */
function order(rows: Row[]): Row[] {
  const cheapest = (r: Row) => Math.min(...r.route.pricing.map((p) => p.usd), Number.POSITIVE_INFINITY);
  return [...rows].sort((a, b) => Number(b.route.route === "direct") - Number(a.route.route === "direct") || cheapest(a) - cheapest(b));
}

function useKeyEntry(provider: CatalogProvider) {
  const studio = useStudioApi();
  const [key, setKey] = useState("");
  const [extra, setExtra] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const save = async (t: Translate) => {
    setBusy(true);
    setResult(null);
    try {
      await studio.saveKey(provider.keyVocabulary, { apiKey: key.trim(), extra });
      setKey("");
      setResult({ ok: true, text: t("saved") });
    } catch (err) {
      setResult({ ok: false, text: t("failed", { reason: err instanceof Error ? err.message : String(err) }) });
    } finally {
      setBusy(false);
    }
  };
  return { key, setKey, extra, setExtra, busy, result, save };
}

function KeyEntry({ provider }: { provider: CatalogProvider }) {
  const t = useT(M);
  const id = useId();
  const groupId = useId();
  const [show, setShow] = useState(false);
  const entry = useKeyEntry(provider);
  const missingExtra = provider.extraFields?.some((f) => f.required && !entry.extra[f.name]?.trim());
  const ready = !entry.busy && !!entry.key.trim() && !missingExtra;
  // This sits inside the generate form, so it cannot be a form itself: a nested form
  // lets Enter or Save submit the outer one. Enter saves the key here and stops there.
  const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (ready) void entry.save(t);
  };
  return (
    <div className="key-entry" role="group" aria-labelledby={groupId}>
      <span id={groupId} className="visually-hidden">
        {t("via")} {provider.label}
      </span>
      <a className="muted-link" href={provider.consoleUrl} target="_blank" rel="noreferrer">
        {t("get", { provider: provider.label })} <Icon name="external" size={12} /> <span className="visually-hidden">{t("newTab")}</span>
      </a>
      <label htmlFor={id}>{t("key")}</label>
      <div className="key-entry-row">
        <input id={id} type={show ? "text" : "password"} autoComplete="off" spellCheck={false} value={entry.key} onChange={(e) => entry.setKey(e.target.value)} onKeyDown={onEnter} />
        <button type="button" className="btn" aria-pressed={show} onClick={() => setShow(!show)}>
          {t(show ? "hide" : "show")}
        </button>
      </div>
      {provider.extraFields?.map((field) => (
        <label key={field.name} className="key-entry-extra">
          {field.name} {field.required ? t("required") : null}
          <input
            type={field.secret ? "password" : "text"}
            value={entry.extra[field.name] ?? ""}
            onChange={(e) => entry.setExtra({ ...entry.extra, [field.name]: e.target.value })}
            onKeyDown={onEnter}
          />
        </label>
      ))}
      <button type="button" className={entry.key.trim() ? "btn btn-primary" : "btn"} disabled={!ready} onClick={() => void entry.save(t)}>
        {t(entry.busy ? "saving" : "save")}
      </button>
      {entry.result ? (
        <p role={entry.result.ok ? "status" : "alert"} className={entry.result.ok ? "key-entry-ok" : "key-entry-error"}>
          {entry.result.text}
        </p>
      ) : null}
    </div>
  );
}

function McpConnectEntry({ provider, mcpProvider }: { provider: CatalogProvider; mcpProvider: string }) {
  const t = useT(M);
  const groupId = useId();
  const mcp = useMcpConnect(mcpProvider);
  const state = mcp.liveState ?? provider.mcpState ?? "disconnected";
  const connecting = mcp.busy === "connect" || mcp.polling || state === "connecting";
  const isError = Boolean(mcp.error) || state === "error" || state === "offline";
  const locked = provider.mcpExecutable === false;
  const connectLabel = connecting
    ? t("mcpWaiting")
    : t(isError ? "mcpReconnect" : "mcpConnect", { provider: provider.label });

  return (
    <div className="key-entry" role="group" aria-labelledby={groupId}>
      <span id={groupId} className="visually-hidden">
        {provider.label}
      </span>
      {locked ? (
        <p role="status" className="key-entry-warn">
          {provider.mcpLockReason ?? t("mcpLocked")}
        </p>
      ) : (
        <div className="key-entry-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={mcp.busy !== null}
            aria-busy={connecting || undefined}
            onClick={() => void mcp.connect()}
          >
            {connectLabel}
          </button>
          {connecting || mcp.popupBlockedUrl || mcp.timedOut || isError ? (
            <button type="button" className="btn" disabled={mcp.busy !== null} onClick={() => void mcp.refresh()}>
              {t("mcpRefresh")}
            </button>
          ) : null}
        </div>
      )}
      {mcp.popupBlockedUrl ? (
        <p role="alert" className="key-entry-warn">
          {t("mcpPopupBlocked")}{" "}
          <a className="muted-link" href={mcp.popupBlockedUrl} target="_blank" rel="noreferrer">
            {t("mcpOpenSignIn")} <Icon name="external" size={12} /> <span className="visually-hidden">{t("newTab")}</span>
          </a>
        </p>
      ) : null}
      {mcp.timedOut ? (
        <p role="status" className="key-entry-warn">
          {t("mcpTimedOut")}
        </p>
      ) : null}
      {mcp.error ? (
        <p role="alert" className="key-entry-error">
          {mcp.error}
        </p>
      ) : null}
      {state === "connected" && !locked ? (
        <p role="status" className="key-entry-ok">
          {t("mcpConnected")}
        </p>
      ) : null}
    </div>
  );
}

function SessionSignInEntry({ provider }: { provider: CatalogProvider }) {
  const t = useT(M);
  const studio = useStudioApi();
  const groupId = useId();
  const [busy, setBusy] = useState(false);
  const cmd = provider.sessionLoginCommand ?? "ima2 login";
  const reauth = provider.sessionState === "reauth_required";
  const refresh = async () => {
    setBusy(true);
    try {
      await studio.refreshCatalog();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="key-entry" role="group" aria-labelledby={groupId}>
      <span id={groupId} className="visually-hidden">
        {provider.label}
      </span>
      <p className="notice-body">
        {reauth ? t("sessionReauth", { provider: provider.label }) : t("sessionHint")}
      </p>
      <div className="key-entry-actions">
        <code>{cmd}</code>
        <button type="button" className="btn" disabled={busy} onClick={() => void refresh()}>
          {t("mcpRefresh")}
        </button>
      </div>
      {provider.keyConfigured ? (
        <p role="status" className="key-entry-ok">
          {t("sessionReady")}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Shown instead of running when no candidate route has a key or connected account.
 * Keys or account sign-in happen inline, so the person keeps their prompt and settings.
 */
export function KeyNotice({ routes, providers }: Props) {
  const t = useT(M);
  const titleId = useId();
  const rows = order(
    routes.flatMap((route) => {
      const provider = providers.find((p) => p.id === route.providerId);
      return provider ? [{ route, provider }] : [];
    }),
  );
  const [chosen, setChosen] = useState(rows[0]?.provider.id);
  const current = rows.find((r) => r.provider.id === chosen) ?? rows[0];
  if (!current) return null;
  const mcpId = current.route.route === "mcp" ? (current.route.mcpProvider ?? current.provider.mcpProvider) : undefined;
  const sessionId = current.route.route === "session" ? (current.route.sessionProvider ?? current.provider.sessionProvider ?? current.provider.id) : undefined;
  const title = mcpId
    ? t("mcpTitle", { provider: current.provider.label })
    : sessionId
      ? t("sessionTitle", { provider: current.provider.label })
      : t("title");
  const body = mcpId
    ? t("mcpBody", { provider: current.provider.label })
    : sessionId
      ? t("sessionBody", { provider: current.provider.label })
      : t("body");
  return (
    <section className="notice key-notice" aria-labelledby={titleId}>
      <Icon name="key" />
      <div>
        <p className="notice-title" id={titleId}>
          {title}
        </p>
        <p className="notice-body">
          {body}
        </p>
        {rows.length > 1 ? (
          <div className="chip-row" role="group" aria-label={t("via")}>
            {rows.map(({ route, provider }) => (
              <button key={provider.id} type="button" className="chip chip-logo" aria-pressed={provider.id === current.provider.id} onClick={() => setChosen(provider.id)}>
                <VendorLogo id={route.providerId} size={16} /> {route.label}
              </button>
            ))}
          </div>
        ) : null}
        {mcpId ? (
          <McpConnectEntry key={current.provider.id} provider={current.provider} mcpProvider={mcpId} />
        ) : sessionId ? (
          <SessionSignInEntry key={current.provider.id} provider={current.provider} />
        ) : (
          <KeyEntry key={current.provider.id} provider={current.provider} />
        )}
        <a className="muted-link" href={href("keys", { focus: mcpId ?? sessionId ?? current.provider.keyVocabulary })}>
          {t(mcpId || sessionId ? "allAccounts" : "allKeys")}
        </a>
      </div>
    </section>
  );
}

