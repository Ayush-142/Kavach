/**
 * Phase 6: estimates a dollar cost from token usage. Deliberately conservative - returns
 * undefined (never a fabricated 0 or guessed default) whenever either input needed to
 * compute a real number is missing, so the dashboard can show "not available" rather
 * than a false precision. See KAVACH_ARCHITECTURE.md's "measured, not invented" rule.
 */
export function estimateCostUsd(
  totalTokens: number | undefined,
  upstreamBaseUrl: string | undefined,
  rateTable: Record<string, number>,
): number | undefined {
  if (totalTokens === undefined || upstreamBaseUrl === undefined) return undefined;
  const rate = rateTable[upstreamBaseUrl];
  if (rate === undefined) return undefined;
  return (totalTokens / 1_000_000) * rate;
}
