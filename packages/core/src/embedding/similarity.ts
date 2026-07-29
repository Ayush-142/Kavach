/** Cosine similarity between two equal-length vectors. Both the embedding model's
 * output and the reference index are L2-normalized at embed time (pooling: "mean",
 * normalize: true), so this reduces to a plain dot product - the norm division is kept
 * anyway so this function is correct independent of that upstream invariant. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) {
    throw new Error(`cosineSimilarity: dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface BestMatch {
  similarity: number;
  refId: string;
}

/** Brute-force max similarity of `query` against every vector in `references` - the
 * "no vector DB needed at this scale" design (Phase 3 plan): ~6.8k reference vectors x
 * 384 dims is a single-digit-million-multiply-add operation per query. */
export function bestMatch(query: ArrayLike<number>, references: { id: string; vector: number[] }[]): BestMatch | null {
  let best: BestMatch | null = null;
  for (const ref of references) {
    const sim = cosineSimilarity(query, ref.vector);
    if (best === null || sim > best.similarity) {
      best = { similarity: sim, refId: ref.id };
    }
  }
  return best;
}
