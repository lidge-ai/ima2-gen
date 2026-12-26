import type { CostEstimate, SubmitInput } from "./types.ts";

/** One shot of a cut list: its own prompt and its length in whole seconds. */
export interface WorkflowShot {
  prompt: string;
  durationSec: number;
}

/** A workflow's optional cut list: shots in order, sent instead of one length. */
export interface WorkflowShotsSpec {
  name: string;
  label: string;
  description?: string;
  /** Fewest and most shots in a list. */
  min: number;
  max: number;
  promptMaxLength: number;
  /** The most the shots may add up to, in seconds. */
  maxTotalSec: number;
}

export interface WorkflowRunBody {
  inputs: Readonly<Record<string, readonly SubmitInput[] | string>>;
  params?: Readonly<Record<string, string | number | boolean>>;
  /** The cut list, for a workflow whose definition has shots; an empty list sends none. */
  shots?: readonly WorkflowShot[];
  /** Per-step model and provider overrides, keyed by step id. */
  steps?: Readonly<Record<string, { model?: string; provider?: string }>>;
  clientRequestId?: string;
}

/** What a planned step is: a paid model call, a text plan, or work the server does itself (frames, joins, mixing) at no charge. */
export type WorkflowStepKind = "media" | "text" | "local";

export interface WorkflowEstimate {
  /** Per planned step: the model and route the server will actually use (its plan, not the defaults). */
  steps: readonly { id: string; label?: string; labels?: Readonly<Record<string, string>>; model?: string; route?: string; slot?: string; kind?: WorkflowStepKind; estimate: CostEstimate }[];
  total: CostEstimate;
}
