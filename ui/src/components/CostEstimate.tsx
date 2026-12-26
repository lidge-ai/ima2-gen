import { providerFacts } from "../generated/providers";
import { useAppStore } from "../store/useAppStore";
import { estimateCost } from "../lib/cost";
import { useI18n } from "../i18n";

export function CostEstimate() {
  const { t } = useI18n();
  const provider = useAppStore((s) => s.provider);
  const quality = useAppStore((s) => s.quality);
  const multimode = useAppStore((s) => s.multimode);
  const multimodeMaxImages = useAppStore((s) => s.multimodeMaxImages);
  const size = useAppStore((s) => s.getResolvedSize());

  const imageModel = useAppStore((s) => s.imageModel);
  const imageToolModel = useAppStore((s) => s.imageToolModel);
  const free = providerFacts(provider)?.subscription;
  const cost = estimateCost(quality, size, provider, imageModel);
  const digits = provider === "gemini-api" && imageModel === "nano-banana-3" ? 4 : 3;
  const label = providerFacts(provider)?.imageTools && imageToolModel
    ? t("imageToolModel.costUnavailable")
    : free
    ? t("cost.free")
    : multimode
      ? t("cost.multimodeApprox", { amount: (cost * multimodeMaxImages).toFixed(digits), count: multimodeMaxImages })
      : t("cost.approx", { amount: cost.toFixed(digits) });
  const color = free ? "var(--green)" : undefined;

  return (
    <div className="cost-estimate">
      <span>{t("cost.label")}</span>
      <span className="price" style={color ? { color } : undefined}>
        {label}
      </span>
    </div>
  );
}
