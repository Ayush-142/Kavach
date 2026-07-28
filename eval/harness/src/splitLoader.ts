import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Example } from "./types.js";

// eval/harness/src -> eval/
const EVAL_ROOT = path.resolve(import.meta.dirname, "..", "..");
const SPLITS_DIR = path.join(EVAL_ROOT, "splits");
const DATA_SPLITS_DIR = path.join(EVAL_ROOT, "data", "splits");

export type SplitName = "train" | "val" | "test";

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

/**
 * Loads a labeled split. `test` is guarded by two independent mechanisms (plan §4a/§8):
 *  1. Accidental-use prevention - refuses without `opts.final === true`.
 *  2. Tamper-evidence - recomputes the SHA-256 of the local test manifest and refuses
 *     if it doesn't match the hash locked into `eval/splits/test.manifest.sha256`.
 * Neither guard alone has to carry the whole guarantee.
 */
export function loadSplit(
  name: SplitName,
  opts: { final?: boolean; evalRoot?: string } = {},
): Example[] {
  const splitsDir = opts.evalRoot ? path.join(opts.evalRoot, "splits") : SPLITS_DIR;
  const dataSplitsDir = opts.evalRoot ? path.join(opts.evalRoot, "data", "splits") : DATA_SPLITS_DIR;

  if (name === "test") {
    if (!opts.final) {
      throw new Error(
        "refusing to load the `test` split without --final. The test split is touched once, " +
          "at the end of the project (KAVACH_ARCHITECTURE.md §4.4). Pass --final if this is truly that moment.",
      );
    }

    const manifestPath = path.join(splitsDir, "test.manifest.jsonl");
    const hashPath = path.join(splitsDir, "test.manifest.sha256");

    if (!existsSync(manifestPath)) {
      throw new Error(`test manifest not found at ${manifestPath}`);
    }
    if (!existsSync(hashPath)) {
      throw new Error(
        `test manifest hash lock not found at ${hashPath} - cannot verify integrity, refusing to run`,
      );
    }

    const manifestContent = readFileSync(manifestPath, "utf-8");
    const actualHash = sha256(manifestContent);
    const expectedHash = readFileSync(hashPath, "utf-8").trim();
    if (actualHash !== expectedHash) {
      throw new Error(
        `test manifest hash mismatch: expected ${expectedHash}, got ${actualHash}. ` +
          "The test split appears to have been modified since it was locked. Refusing to run.",
      );
    }
  }

  const dataPath = path.join(dataSplitsDir, `${name}.jsonl`);
  if (!existsSync(dataPath)) {
    throw new Error(`split data not found at ${dataPath} - run eval/scripts/build_splits.py first`);
  }
  const lines = readFileSync(dataPath, "utf-8")
    .split("\n")
    .filter((l) => l.trim().length > 0);
  return lines.map((l) => JSON.parse(l) as Example);
}

/** Stage 2's reference embedding index may only ever be built from `train` (plan §4a / ARCHITECTURE §3.2). */
export function assertBuiltFromTrainOnly(splitNameUsedForIndex: SplitName): void {
  if (splitNameUsedForIndex !== "train") {
    throw new Error(
      `Stage 2 reference index must be built exclusively from 'train', got '${splitNameUsedForIndex}'. ` +
        "See KAVACH_ARCHITECTURE.md §3.2.",
    );
  }
}
