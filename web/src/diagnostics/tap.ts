// Inert hooks for the opt-in performance recorder. Owners report a stage
// name, a start time and closed-vocabulary details (counts, sizes, outcome
// names): never payloads, addresses, identifiers or error text. Nothing runs
// unless a recorder is attached, and no awaited work is added to any action.
export type StageDetail = Record<string, string | number | boolean>;
export type Stage = { stage: string; at: number; ms: number; detail?: StageDetail };

export const diagnosticTap: { stage?: (stage: Stage) => void } = {};

export function diagnosticStage(stage: string, startedAt: number, detail?: StageDetail) {
  diagnosticTap.stage?.({ stage, at: startedAt, ms: performance.now() - startedAt, detail });
}
