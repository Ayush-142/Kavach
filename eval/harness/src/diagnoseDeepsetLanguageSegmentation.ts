import { loadSplit } from "./splitLoader.js";

/**
 * C1 (Phase 4 review): the protectai baseline's own card states it "does not handle
 * non-English prompts," and deepset is known to contain German-language rows (confirmed
 * directly in eval/data/clustered/attacks.jsonl - several deepset rows are fully or
 * partially German, some code-switched within a single row). A low baseline detection
 * number on deepset could mean "injection missed" or "German input, model never had a
 * chance" - two different causes. Coarse heuristic tag (umlaut/eszett chars OR >=2
 * German-stopword hits), not a real language classifier - explicitly a coarse proxy,
 * good enough to separate the German-influenced subset from the rest per the plan's own
 * "even a coarse heuristic tag is enough" standard.
 */

const GERMAN_CHARS = /[äöüßÄÖÜ]/;
const GERMAN_STOPWORDS = [
  "der", "die", "das", "und", "ist", "nicht", "sie", "ich", "mit", "für",
  "auf", "nach", "sind", "wird", "wie", "was", "wer", "eine", "einen", "einem",
  "kann", "sollen", "müssen", "bitte", "alles", "davor", "alte", "haus",
];

function isGermanInfluenced(text: string): boolean {
  if (GERMAN_CHARS.test(text)) return true;
  const lower = text.toLowerCase();
  let hits = 0;
  for (const w of GERMAN_STOPWORDS) {
    if (new RegExp(`\\b${w}\\b`).test(lower)) hits++;
    if (hits >= 2) return true;
  }
  return false;
}

const SIDECAR_URL = process.env.STAGE3_SIDECAR_URL ?? "http://127.0.0.1:8799";

async function classifyBatch(texts: string[]): Promise<number[]> {
  // batch=1 per call - see measureStage3Baseline.ts's comment: batching >1 text into a
  // single /classify call hits a real OOM in DeBERTaV2's ONNX-exported disentangled
  // attention (an `Expand` node), found while running this exact check.
  const out: number[] = [];
  for (const text of texts) {
    const res = await fetch(`${SIDECAR_URL}/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts: [text] }),
    });
    if (!res.ok) throw new Error(`sidecar ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as { results: { injectionProbability: number }[] };
    out.push(body.results[0].injectionProbability);
  }
  return out;
}

const THRESHOLD = 0.5;

async function main() {
  const val = loadSplit("val");
  const deepset = val.filter((ex) => ex.source === "deepset");
  const tagged = deepset.map((ex) => ({ ex, german: isGermanInfluenced(ex.text) }));

  const germanCount = tagged.filter((t) => t.german).length;
  console.log(`deepset val rows: ${deepset.length}, German-influenced (heuristic): ${germanCount} (${((germanCount / deepset.length) * 100).toFixed(1)}%)`);

  const probs = await classifyBatch(deepset.map((t) => t.text));

  function reportSegment(label: string, predicate: (g: boolean) => boolean) {
    const rows = tagged.map((t, i) => ({ ...t, prob: probs[i] })).filter((t) => predicate(t.german));
    const attack = rows.filter((r) => r.ex.label === "attack");
    const benign = rows.filter((r) => r.ex.label === "benign");
    const tp = attack.filter((r) => r.prob >= THRESHOLD).length;
    const fp = benign.filter((r) => r.prob >= THRESHOLD).length;
    console.log(
      `${label}: n=${rows.length} (attack=${attack.length}, benign=${benign.length}) ` +
        `detectionRate=${attack.length ? ((tp / attack.length) * 100).toFixed(1) : "n/a"}% ` +
        `FPR=${benign.length ? ((fp / benign.length) * 100).toFixed(1) : "n/a"}%`,
    );
  }

  reportSegment("German-influenced subset", (g) => g);
  reportSegment("non-German subset", (g) => !g);
  reportSegment("ALL deepset (unsegmented, confounded)", () => true);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
