"""Kavach Stage 3 classifier sidecar (Phase 4). Serves a DeBERTaV2-class ONNX
sequence classifier over HTTP. `MODEL_DIR` selects which model directory
under `models/` is loaded - currently the protectai baseline; a fine-tuned
artifact would be a sibling directory selected the same way, per the Phase 4
plan's Stage3ModelMetadata hash-pinning discipline."""

import os

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from model import ClassifierRuntime, classify_batch, load_runtime

MODEL_DIR = os.environ.get(
    "MODEL_DIR",
    os.path.join(os.path.dirname(__file__), "models", "protectai-deberta-v3-base-prompt-injection-v2"),
)

# Phase 4 S1 gate (BUGLOG.md, 2026-07-30): batching >1 text into a single ONNX Run()
# call OOMs - DeBERTaV2's disentangled-attention (relative-position bias) has an
# exported `Expand` node whose memory cost scales very badly with batch size (a 64-text
# batch tried to allocate ~6.9GB). batch=1 is the only proven-stable size (7,880
# sequential single-item calls completed cleanly). Enforced here, not just documented in
# a log or left to callers to remember, so it can't silently regress into another crash
# if this endpoint gets a different caller later (e.g. a future cascade.ts wiring).
MAX_BATCH_SIZE = 1

app = FastAPI()
runtime: ClassifierRuntime | None = None


@app.on_event("startup")
def _startup() -> None:
    global runtime
    runtime = load_runtime(MODEL_DIR)
    print(f"[stage3-sidecar] loaded {MODEL_DIR}, weightsSha256={runtime.weights_sha256}")


class ClassifyRequest(BaseModel):
    texts: list[str]


@app.get("/health")
def health():
    if runtime is None:
        return {"status": "loading"}
    return {"status": "ok", "modelDir": runtime.model_dir, "weightsSha256": runtime.weights_sha256}


@app.post("/classify")
def classify(req: ClassifyRequest):
    assert runtime is not None, "model not loaded"
    if len(req.texts) > MAX_BATCH_SIZE:
        raise HTTPException(
            status_code=422,
            detail=f"batch size {len(req.texts)} exceeds MAX_BATCH_SIZE={MAX_BATCH_SIZE} "
            "(DeBERTaV2 ONNX Expand-node OOM risk - see BUGLOG.md 2026-07-30). "
            "Call /classify once per text, not once per request.",
        )
    return {"results": classify_batch(runtime, req.texts)}
