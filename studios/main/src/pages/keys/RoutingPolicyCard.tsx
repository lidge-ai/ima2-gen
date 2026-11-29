import { useEffect, useState } from "react";
import { MEDIA_ROUTING_POLICIES, type MediaRoutingPolicy, type MediaRoutingPolicySource } from "@ima2/studio-kit";
import { useT } from "../../i18n.ts";
import { useStudioApi } from "../../studio/context.tsx";
import { M } from "./messages.ts";

const OPTION_LABEL = {
  "direct-first": "routingPolicyDirect",
  "cheapest": "routingPolicyCheapest",
  "subscription-first": "routingPolicySubscription",
} as const;

const OPTION_DESC = {
  "direct-first": "routingPolicyDirectDesc",
  "cheapest": "routingPolicyCheapestDesc",
  "subscription-first": "routingPolicySubscriptionDesc",
} as const;

export function RoutingPolicyCard({ catalogPolicy }: { catalogPolicy?: MediaRoutingPolicy }) {
  const t = useT(M);
  const studio = useStudioApi();
  const [policy, setPolicy] = useState<MediaRoutingPolicy>(catalogPolicy ?? "direct-first");
  const [source, setSource] = useState<MediaRoutingPolicySource>("default");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    studio.client.routingPolicy.get().then(
      (info) => {
        if (!active) return;
        setPolicy(info.policy);
        setSource(info.source);
      },
      () => {
        // Older servers without /api/media/routing-policy keep catalog default.
      },
    );
    return () => {
      active = false;
    };
  }, [studio]);

  const envLocked = source === "env";

  const select = async (next: MediaRoutingPolicy) => {
    if (envLocked || saving || next === policy) return;
    setSaving(true);
    setError("");
    try {
      const res = await studio.client.routingPolicy.set(next);
      setPolicy(res.policy);
      setSource(res.source);
      await studio.refreshCatalog();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="routing-policy-card" aria-labelledby="routing-policy-heading">
      <div className="routing-policy-head">
        <div>
          <h2 id="routing-policy-heading">{t("routingPolicyTitle")}</h2>
          <p className="key-hint">{t("routingPolicyIntro")}</p>
        </div>
        {envLocked ? <span className="key-status">{t("fromEnv")}</span> : null}
      </div>
      <div className="routing-policy-options" role="radiogroup" aria-labelledby="routing-policy-heading">
        {MEDIA_ROUTING_POLICIES.map((choice) => {
          const active = policy === choice;
          return (
            <button
              key={choice}
              type="button"
              role="radio"
              aria-checked={active}
              className={"routing-policy-btn" + (active ? " routing-policy-btn-active" : "")}
              disabled={envLocked || saving}
              onClick={() => void select(choice)}
            >
              <span className="routing-policy-label">{t(OPTION_LABEL[choice])}</span>
              <span className="routing-policy-desc">{t(OPTION_DESC[choice])}</span>
            </button>
          );
        })}
      </div>
      {envLocked ? <p className="key-hint">{t("routingPolicyEnvHint")}</p> : null}
      {error ? <p className="key-result-error" role="alert">{error}</p> : null}
    </section>
  );
}
