// Phase 7 deployment fix: bakes the Stage 2 / output-scan embedding model into the
// Docker image at build time, so the running container never depends on reaching
// huggingface.co. Docker-build-only - runs via plain `node` (no TypeScript compile
// step needed yet at this point in the Dockerfile), so it deliberately duplicates a
// few constants from packages/core/src/embedding/embedder.ts rather than importing it.
//
// The destination layout mirrors transformers.js's own cache-key convention for a
// pinned (non-"main") revision: <cacheDir>/<modelId>/<revision>/<file> - see
// embedder.ts's weightsFilePath() doc comment for why this exact shape matters (a
// flat, revision-less layout is what silently broke this in a fresh container - see
// eval/PHASE7_RESULTS.md).
//
// Usage: node bake-embedding-model.mjs <destCacheDir>
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const MODEL_ID = "Xenova/all-MiniLM-L6-v2";
const MODEL_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
// Must match packages/core/src/embedding/embedder.ts's implied weights hash (also
// independently re-verified at runtime by stage2Runtime.ts against whatever
// eval/data/stage2_index.json happens to be bind-mounted - this is a build-time copy
// of the same value, not a new source of truth). Update both together if MODEL_ID,
// MODEL_REVISION, or QUANTIZATION ever change.
const EXPECTED_WEIGHTS_SHA256 = "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1";
const FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"];

const destCacheDir = process.argv[2];
if (!destCacheDir) {
  console.error("usage: node bake-embedding-model.mjs <destCacheDir>");
  process.exit(1);
}

const destDir = path.join(destCacheDir, MODEL_ID, MODEL_REVISION);
let totalBytes = 0;

for (const file of FILES) {
  const url = `https://huggingface.co/${MODEL_ID}/resolve/${MODEL_REVISION}/${file}`;
  const destPath = path.join(destDir, file);
  console.log(`fetching ${url}`);
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`FAILED: ${url} -> HTTP ${res.status}`);
    process.exit(1);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await mkdir(path.dirname(destPath), { recursive: true });
  await writeFile(destPath, buf);
  totalBytes += buf.length;
  console.log(`  wrote ${destPath} (${buf.length} bytes)`);

  if (file === "onnx/model_quantized.onnx") {
    const actual = createHash("sha256").update(buf).digest("hex");
    if (actual !== EXPECTED_WEIGHTS_SHA256) {
      console.error(
        `FAILED: weights sha256 mismatch for ${file}\n` +
          `  expected: ${EXPECTED_WEIGHTS_SHA256}\n` +
          `  actual:   ${actual}\n` +
          `Refusing to bake an unverified model artifact into the image.`,
      );
      process.exit(1);
    }
    console.log(`  sha256 verified: ${actual}`);
  }
}

console.log(`Baked ${FILES.length} files, ${totalBytes} bytes total, into ${destDir}`);
