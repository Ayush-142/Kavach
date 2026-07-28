import type { MetricsReport } from "./metrics.js";

/**
 * The headline ablation table (KAVACH_ARCHITECTURE.md §5): rows are cascade
 * configurations, columns are the reported metrics. All cells are `"TODO"` until a
 * real detector exists for that row (Phases 2-4) - this file defines the shape, it
 * does not invent numbers.
 */
export const ABLATION_ROWS = [
  "stage1_only",
  "stages_1_2",
  "full_cascade",
  "classifier_baseline",
  "classifier_finetuned",
] as const;
export type AblationRow = (typeof ABLATION_ROWS)[number];

export const ABLATION_COLUMNS = [
  "detectionRate",
  "falsePositiveRate",
  "f1AtDefaultPrevalence",
  "p95AddedLatencyMs",
  "costPer1k",
] as const;
export type AblationColumn = (typeof ABLATION_COLUMNS)[number];

export type AblationCell = number | "TODO";
export type AblationTable = Record<AblationRow, Record<AblationColumn, AblationCell>>;

export function emptyAblationTable(): AblationTable {
  const table = {} as AblationTable;
  for (const row of ABLATION_ROWS) {
    table[row] = {} as Record<AblationColumn, AblationCell>;
    for (const col of ABLATION_COLUMNS) {
      table[row][col] = "TODO";
    }
  }
  return table;
}

/** Fills one row of the ablation table from a real metrics report, once a detector exists. */
export function fillAblationRow(
  table: AblationTable,
  row: AblationRow,
  metrics: MetricsReport,
  opts: { defaultPrevalence?: number; p95AddedLatencyMs?: number; costPer1k?: number } = {},
): void {
  const defaultPrevalence = opts.defaultPrevalence ?? 0.05;
  const prevMetric = metrics.prevalenceMetrics.find((p) => p.prevalence === defaultPrevalence);
  table[row] = {
    detectionRate: metrics.detectionRate,
    falsePositiveRate: metrics.falsePositiveRate,
    f1AtDefaultPrevalence: prevMetric ? prevMetric.f1 : "TODO",
    p95AddedLatencyMs: opts.p95AddedLatencyMs ?? "TODO",
    costPer1k: opts.costPer1k ?? "TODO",
  };
}
