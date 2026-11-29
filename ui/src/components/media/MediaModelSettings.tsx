import { useEffect, useId, useState } from "react";
import { useI18n } from "../../i18n";
import type { MediaAdapter, MediaModel, MediaRoute } from "../../lib/mediaCatalog";
import { fetchMediaRoutingPolicy, setMediaRoutingPolicy, type MediaRoutingPolicySource } from "../../lib/mediaCatalogStore";
import { audioUse, sizeChoices, taskParams } from "../../lib/mediaForm";
import { candidateRoutes, cheapestRoute, lowestPrice, resolveRoute, type MediaRoutingPolicy, type ResolvedRoute } from "../../lib/mediaRoutes";
import { parseSeed, reconcileSelection, type Adjustment, type MediaSelection } from "../../lib/mediaSelection";
import { inputLimits, inputProblem, modelTasks, type ClassicTask } from "../../lib/mediaTasks";
import { useAppStore } from "../../store/useAppStore";
import { Segmented, Select } from "../controls";
import { DurationSlider } from "../controls/DurationSlider";
import { MediaEstimate } from "./MediaEstimate";
import { MediaFormFields } from "./MediaFormFields";
import { MediaKeyEntry } from "./MediaKeyEntry";
import { MediaLogo } from "./MediaLogo";
import { fromPrice, qualityLabel, unitPrice } from "./mediaLabels";

type Update = (selection: MediaSelection, adjusted?: Adjustment[]) => void;
/** Says which earlier settings the new model could not keep, so a changed length or size is never a surprise at generate time. */
function AdjustmentNote() {
  const { t } = useI18n();
  const adjusted = useAppStore((s) => s.mediaAdjustments);
  const dismiss = useAppStore((s) => s.dismissMediaAdjustments);
  if (adjusted.length === 0) return null;
  const fieldName = (field: Adjustment["field"]) => t(field === "task" ? "mediaPicker.task" : field === "durationSec" ? "mediaPicker.duration"
    : field === "resolution" ? "mediaPicker.resolution" : field === "quality" ? "mediaPicker.quality" : field === "aspectRatio" ? "mediaPicker.aspect" : field === "audio" ? "mediaPicker.nativeAudio"
    : field === "seed" ? "mediaPicker.seed" : field === "voice" ? "mediaPicker.option.voice_id" : "mediaPicker.negativePrompt");
  const shown = (field: Adjustment["field"], value: string) => (field === "quality" ? qualityLabel(value, t) : value);
  return (
    <div className="media-note" role="status">
      <strong>{t("mediaPicker.adjustedTitle")}</strong>
      <ul>
        {adjusted.map((entry) => (
          <li key={entry.field}>{entry.to === null || entry.field === "audio" || entry.field === "negativePrompt"
            ? t("mediaPicker.adjustedDropped", { field: fieldName(entry.field) })
            : t("mediaPicker.adjustedTo", { field: fieldName(entry.field), from: shown(entry.field, entry.from), to: shown(entry.field, entry.to) })}</li>
        ))}
      </ul>
      <button type="button" className="media-link" onClick={dismiss}>{t("mediaPicker.dismiss")}</button>
    </div>
  );
}

/** Why Automatic is on this route under the active routing policy. */
function autoReason(
  model: MediaModel,
  task: string,
  resolved: ResolvedRoute,
  policy: MediaRoutingPolicy,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const route = resolved.route.label;
  if (resolved.state === "needs-key") return t("mediaPicker.routeAutoNone");
  if (resolved.route.route === "local") return t("mediaPicker.routeAutoNowLocal", { route });
  if (policy === "subscription-first") {
    if (resolved.route.route === "session") return t("mediaPicker.routeAutoNowSession", { route });
    if (resolved.route.route === "mcp") return t("mediaPicker.routeAutoNowMcp", { route });
    return t("mediaPicker.routeAutoNowSubFallback", { route });
  }
  if (policy === "cheapest") return t("mediaPicker.routeAutoNowCheapestPolicy", { route });
  if (resolved.route.route === "mcp") return t("mediaPicker.routeAutoNowMcp", { route });
  if (resolved.route.route === "session") return t("mediaPicker.routeAutoNowSession", { route });
  if (resolved.route.route === "direct") return t("mediaPicker.routeAutoNowDirect", { route });
  const direct = candidateRoutes(model, task, policy).find((candidate) => candidate.route === "direct");
  return direct ? t("mediaPicker.routeAutoNowNoDirectKey", { route, direct: direct.label }) : t("mediaPicker.routeAutoNowCheapest", { route });
}

function RouteFacts({ route, kind }: { route: MediaRoute; kind: MediaModel["kind"] }) {
  const { t } = useI18n();
  const statusText = route.keyless
    ? t("mediaPicker.keyNotNeeded")
    : route.route === "mcp"
      ? (route.hasKey ? t("mediaPicker.mcpConnected") : t("mediaPicker.mcpConnectNeeded"))
      : route.route === "session"
        ? (route.hasKey ? t("mediaPicker.sessionSignedIn") : t("mediaPicker.sessionSignInNeeded"))
        : (route.hasKey ? t("mediaPicker.keyReady") : t("mediaPicker.routeKeyNeeded"));
  const priceText = route.route === "local"
    ? t("mediaPicker.localFree")
    : route.route === "mcp" || route.route === "session"
      ? t("mediaPicker.accountCredits")
      : fromPrice(lowestPrice(route, kind), t);
  const routeKindText = route.route === "direct"
    ? t("mediaPicker.direct")
    : route.route === "aggregator"
      ? t("mediaPicker.aggregator")
      : route.route === "mcp"
        ? t("mediaPicker.mcp")
        : route.route === "session"
          ? t("mediaPicker.session")
          : t("mediaPicker.local");
  return (
    <span className="media-route__main">
      <span className="media-route__name">{route.label}
        <span className={"media-route__key" + (route.hasKey ? " media-route__key--ready" : "")}>{statusText}</span></span>
      <small>{routeKindText} · {priceText}</small>
    </span>
  );
}

function RouteChoice({
  model,
  selection,
  resolved,
  routingPolicy,
  routingPolicySource,
  update,
}: {
  model: MediaModel;
  selection: MediaSelection;
  resolved: ResolvedRoute;
  routingPolicy: MediaRoutingPolicy;
  routingPolicySource: MediaRoutingPolicySource;
  update: Update;
}) {
  const { t } = useI18n();
  const name = useId();
  const policyId = useId();
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState("");
  useEffect(() => { void fetchMediaRoutingPolicy(); }, []);
  const routes = candidateRoutes(model, selection.task, routingPolicy);
  if (routes.length < 2) {
    const only = routes[0] ?? resolved.route;
    return (
      <div className="option-group">
        <div className="section-title">{t("mediaPicker.route")}</div>
        <p className="media-route media-route--single"><MediaLogo logo={only.logo} label={only.label} size="sm" /><RouteFacts route={only} kind={model.kind} /></p>
      </div>
    );
  }
  const auto = selection.routeMode === "auto";
  const envLocked = routingPolicySource === "env";
  const pin = (route: MediaRoute | null) => {
    const target = route ?? resolveRoute(model, { routeMode: "auto", task: selection.task }, routingPolicy)?.route;
    if (!target) return;
    const next = reconcileSelection(model, target, selection.task, selection, route ? "pinned" : "auto");
    update(next.selection, next.adjusted);
  };
  const changePolicy = (next: MediaRoutingPolicy) => {
    if (envLocked || savingPolicy || next === routingPolicy) return;
    setSavingPolicy(true);
    setPolicyError("");
    void setMediaRoutingPolicy(next)
      .catch((error: unknown) => {
        setPolicyError(error instanceof Error && error.message ? error.message : t("mediaPicker.routingPolicyError"));
      })
      .finally(() => setSavingPolicy(false));
  };
  // With no key anywhere, Automatic asks for the preferred route's key; when another route is cheaper, say so and offer its key instead.
  const cheaper = auto && resolved.state === "needs-key" ? cheapestRoute(model, selection.task) : undefined;
  return (
    <fieldset className="option-group media-routes">
      <legend className="section-title">{t("mediaPicker.route")}</legend>
      <label className="media-tools__select media-routing-policy" htmlFor={policyId}>
        <span>{t("mediaPicker.routingPolicy")}</span>
        <select
          id={policyId}
          value={routingPolicy}
          disabled={envLocked || savingPolicy}
          onChange={(event) => changePolicy(event.target.value as MediaRoutingPolicy)}
        >
          <option value="direct-first">{t("mediaPicker.routingPolicyDirect")}</option>
          <option value="cheapest">{t("mediaPicker.routingPolicyCheapest")}</option>
          <option value="subscription-first">{t("mediaPicker.routingPolicySubscription")}</option>
        </select>
      </label>
      {envLocked ? <p className="media-routing-policy-hint">{t("mediaPicker.routingPolicyEnvHint")}</p> : null}
      {policyError ? <p className="media-field-error" role="alert">{policyError}</p> : null}
      <label className="media-route">
        <input type="radio" name={name} checked={auto} onChange={() => pin(null)} />
        <span className="media-route__main"><span>{t("mediaPicker.routeAuto")}</span>
          <small>{auto ? autoReason(model, selection.task, resolved, routingPolicy, t) : t("mediaPicker.routeAutoHint")}</small></span>
      </label>
      {routes.map((route) => (
        <label key={route.adapter} className="media-route">
          <input type="radio" name={name} checked={!auto && route.adapter === resolved.route.adapter} onChange={() => pin(route)} />
          <MediaLogo logo={route.logo} label={route.label} size="sm" />
          <RouteFacts route={route} kind={model.kind} />
        </label>
      ))}
      {cheaper && cheaper.adapter !== resolved.route.adapter ? (
        <button type="button" className="media-link" onClick={() => pin(cheaper)}>
          {t("mediaPicker.routeCheapestKey", { route: cheaper.label, price: fromPrice(lowestPrice(cheaper, model.kind), t) })}</button>
      ) : null}
    </fieldset>
  );
}

function SeedField({ selection, update }: { selection: MediaSelection; update: Update }) {
  const { t } = useI18n();
  const id = useId();
  const [text, setText] = useState(selection.seed === undefined ? "" : String(selection.seed));
  useEffect(() => setText(selection.seed === undefined ? "" : String(selection.seed)), [selection.seed, selection.model, selection.adapter]);
  const invalid = text.trim() !== "" && parseSeed(text) === undefined;
  const change = (value: string) => {
    setText(value);
    const seed = parseSeed(value);
    const { seed: _old, ...rest } = selection;
    // An invalid entry is shown as invalid and never stored, so it cannot reach the request.
    if (value.trim() === "" || seed !== undefined) update(seed === undefined ? rest : { ...rest, seed });
  };
  return (
    <div className="media-parameter">
      <label className="section-title" htmlFor={id}>{t("mediaPicker.seed")}</label>
      <input id={id} className="video-topic-input" type="text" inputMode="numeric" autoComplete="off" placeholder={t("mediaPicker.seedPlaceholder")}
        value={text} aria-invalid={invalid} aria-describedby={invalid ? `${id}-error` : undefined} onChange={(event) => change(event.target.value)} />
      {invalid ? <p className="media-field-error" id={`${id}-error`} role="alert">{t("mediaPicker.seedInvalid")}</p> : null}
    </div>
  );
}

function Choice({ title, value, items, update }: { title: string; value: string; items: readonly { value: string; label: string }[]; update: (value: string) => void }) {
  if (items.length <= 4) return <Segmented title={title} items={items} value={value} onChange={update} />;
  return (
    <div className="option-group"><div className="section-title">{title}</div>
      <Select ariaLabel={title} value={value} items={items} onChange={update} portal />
    </div>
  );
}

function RouteParams({ route, ready, selection, update }: { route: MediaRoute; ready: boolean; selection: MediaSelection; update: Update }) {
  const { t } = useI18n();
  // Only what the route declares for this task: a field it does not take is neither shown nor sent.
  const params = taskParams(route, selection.task);
  const durations = [...(params.durationsSec ?? [])].sort((a, b) => a - b);
  const sizes = sizeChoices(route, params);
  const { aspectRatio: _aspect, ...withoutAspect } = selection;
  return (
    <>
      <MediaFormFields route={route} ready={ready} selection={selection} update={update} />
      {durations.length > 1 ? (
        <div className="option-group"><div className="section-title">{t("mediaPicker.duration")}</div>
          <DurationSlider values={durations} value={selection.durationSec ?? null} ariaLabel={t("mediaPicker.duration")}
            onChange={(next) => update({ ...selection, durationSec: next ?? durations[0]! })} />
        </div>
      ) : durations.length === 1 ? <p className="media-fixed">{t("mediaPicker.duration")}: {t("mediaPicker.seconds", { n: durations[0]! })}</p> : null}
      {sizes.length ? (sizes.length > 1
        ? <Choice title={t("mediaPicker.resolution")} value={selection.resolution ?? ""} items={sizes} update={(resolution) => update({ ...selection, resolution })} />
        : <p className="media-fixed">{t("mediaPicker.resolution")}: {sizes[0]!.label}</p>) : null}
      {params.qualities?.length ? (params.qualities.length > 1
        ? <Choice title={t("mediaPicker.quality")} value={selection.quality ?? ""} items={params.qualities.map((item) => ({ value: item, label: qualityLabel(item, t) }))} update={(quality) => update({ ...selection, quality })} />
        : <p className="media-fixed">{t("mediaPicker.quality")}: {qualityLabel(params.qualities[0]!, t)}</p>) : null}
      {params.aspectRatios?.length ? (
        <div className="option-group"><div className="section-title">{t("mediaPicker.aspect")}</div>
          <Select ariaLabel={t("mediaPicker.aspect")} value={selection.aspectRatio ?? ""} portal
            items={[{ value: "", label: t("mediaPicker.default") }, ...params.aspectRatios.map((item) => ({ value: item, label: item }))]}
            onChange={(aspectRatio) => update(aspectRatio ? { ...selection, aspectRatio } : withoutAspect)} />
        </div>
      ) : null}
      {params.nativeAudio ? <label className="media-toggle"><input type="checkbox" checked={selection.audio ?? false} onChange={(event) => update({ ...selection, audio: event.target.checked })} />{t("mediaPicker.nativeAudio")}</label> : null}
      {params.seed ? <SeedField selection={selection} update={update} /> : null}
      {params.negativePrompt ? <label className="media-parameter"><span className="section-title">{t("mediaPicker.negativePrompt")}</span>
        <input className="video-topic-input" value={selection.negativePrompt ?? ""} onChange={(event) => update({ ...selection, negativePrompt: event.target.value })} /></label> : null}
    </>
  );
}

/** How many composer images the task takes on this route, and what to change when the tray does not fit. */
function InputStatus({ route, selection }: { route: MediaRoute; selection: MediaSelection }) {
  const { t } = useI18n();
  const have = useAppStore((s) => s.referenceImages.length + (s.providerUrlReference ? 1 : 0));
  const limits = inputLimits(selection.task, route);
  const problem = inputProblem(selection.task, route, have);
  // Sound takes no image: the line says what the prompt is used for instead (read aloud, or a description).
  if (!problem && selection.kind === "audio") return <p className="media-inputs" role="note">{t(`mediaPicker.useNeeds.${audioUse(route, selection.task)}`)}</p>;
  if (!problem && (!limits || limits.max === 0)) return null;
  return (
    <p className={`media-inputs${problem ? " media-inputs--problem" : ""}`} role="status">
      {problem ? t(`mediaPicker.problem.${problem.code}`, { min: problem.min, max: problem.max, have: problem.have })
        : t("mediaPicker.inputsOk", { have, max: limits?.max ?? 0 })}
    </p>
  );
}

function PriceList({ route }: { route: MediaRoute }) {
  const { t } = useI18n();
  if (route.pricing.length === 0 && !route.docsUrl) return null;
  return (
    <details className="provider-compat-details media-prices">
      <summary>{t("mediaPicker.prices")}</summary>
      {route.pricing.map((price, index) => (
        <div className="media-price" key={index}>{unitPrice(price, t)}{price.variant ? ` · ${price.variant}` : ""} · <a href={price.source} target="_blank" rel="noreferrer">{t("mediaPicker.checked", { date: price.checkedAt })}</a></div>
      ))}
      {route.pricing.length === 0 ? <div className="media-price">{t(route.route === "local" ? "mediaPicker.localFree" : route.route === "mcp" || route.route === "session" ? "mediaPicker.accountCredits" : "mediaPicker.noPrice")}</div> : null}
      {route.docsUrl ? <a className="media-link" href={route.docsUrl} target="_blank" rel="noreferrer">{t("mediaPicker.documentation")}</a> : null}
    </details>
  );
}

/** Settings for the selected model: only what the catalog lists for the route that will run. */
export function MediaModelSettings({
  model,
  selection,
  adapters,
  routingPolicy = "direct-first",
  routingPolicySource = "default",
}: {
  model: MediaModel;
  selection: MediaSelection;
  adapters: readonly MediaAdapter[];
  routingPolicy?: MediaRoutingPolicy;
  routingPolicySource?: MediaRoutingPolicySource;
}) {
  const { t } = useI18n();
  const setSelection = useAppStore((s) => s.setMediaSelection);
  const openSettings = useAppStore((s) => s.openSettings);
  const keyPrompt = useAppStore((s) => s.mediaKeyPrompt);
  const closeKeyPrompt = useAppStore((s) => s.closeMediaKeyPrompt);
  const resolved = resolveRoute(model, selection, routingPolicy);
  const adapter = resolved?.route.adapter;
  // Keys or routing policy can change under an automatic choice; follow it without touching settings that still fit.
  useEffect(() => {
    if (!resolved || adapter === selection.adapter) return;
    const next = reconcileSelection(model, resolved.route, selection.task, selection, selection.routeMode ?? "pinned");
    setSelection(next.selection, next.adjusted.length ? next.adjusted : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter, selection.adapter]);
  if (!resolved) return <p className="media-inputs media-inputs--problem" role="alert">{t("mediaPicker.missingModel")}</p>;
  const tasks = modelTasks(model);
  const lane = adapters.find((item) => item.id === resolved.route.adapter);
  const changeTask = (task: ClassicTask) => {
    const target = resolveRoute(model, { ...selection, task }, routingPolicy);
    if (!target) return;
    const next = reconcileSelection(model, target.route, task, selection, selection.routeMode ?? "pinned");
    setSelection(next.selection, next.adjusted.filter((entry) => entry.field !== "task"));
  };
  return (
    <div className="media-controls">
      <AdjustmentNote />
      {tasks.length > 1 ? (
        <Choice title={t("mediaPicker.task")} value={selection.task} items={tasks.map((task) => ({ value: task, label: t(`mediaPicker.tasks.${task}`) }))} update={(task) => changeTask(task as ClassicTask)} />
      ) : null}
      <InputStatus route={resolved.route} selection={selection} />
      <RouteChoice model={model} selection={selection} resolved={resolved} routingPolicy={routingPolicy} routingPolicySource={routingPolicySource} update={setSelection} />
      {resolved.state === "needs-key" ? (lane
        ? <MediaKeyEntry key={lane.id} adapter={lane} />
        : <p className="media-inputs media-inputs--problem" role="status">{t("mediaPicker.routeNeedsKey", { route: resolved.route.label })}{" "}
          <button type="button" className="media-link" onClick={() => openSettings("providers")}>{t("mediaPicker.settings")}</button></p>
      ) : lane && keyPrompt === lane.id ? <MediaKeyEntry key={lane.id} adapter={lane} replacing onDone={closeKeyPrompt} /> : null}
      <RouteParams route={resolved.route} ready={resolved.state !== "needs-key"} selection={selection} update={setSelection} />
      <MediaEstimate route={resolved.route} selection={selection} />
      <PriceList route={resolved.route} />
    </div>
  );
}
