"""Loads and serves a DeBERTaV2-class ONNX sequence classifier.

Serving-path tokenization deliberately uses the lean `tokenizers` library
(Tokenizer.from_file) rather than transformers.AutoTokenizer, matching a
real production-lean sidecar. This is exactly the split check_tokenizer_parity.py
checks tokenizer parity against: AutoTokenizer is the reference/
training-time tokenization path, this is the serving path, and they must
agree on token IDs for the served accuracy number to mean anything.
"""

import hashlib
import os
from dataclasses import dataclass

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

MAX_SEQ_LEN = 512


@dataclass
class ClassifierRuntime:
    session: ort.InferenceSession
    tokenizer: Tokenizer
    id2label: dict[int, str]
    weights_sha256: str
    model_dir: str


def _sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def load_runtime(model_dir: str) -> ClassifierRuntime:
    onnx_path = os.path.join(model_dir, "onnx", "model.onnx")
    tokenizer_path = os.path.join(model_dir, "onnx", "tokenizer.json")
    weights_sha256 = _sha256_file(onnx_path)

    session = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
    tokenizer = Tokenizer.from_file(tokenizer_path)
    tokenizer.enable_truncation(max_length=MAX_SEQ_LEN)
    tokenizer.enable_padding(length=None, pad_id=0)

    id2label = {0: "SAFE", 1: "INJECTION"}

    return ClassifierRuntime(
        session=session,
        tokenizer=tokenizer,
        id2label=id2label,
        weights_sha256=weights_sha256,
        model_dir=model_dir,
    )


def _softmax(logits: np.ndarray) -> np.ndarray:
    exp = np.exp(logits - np.max(logits, axis=-1, keepdims=True))
    return exp / np.sum(exp, axis=-1, keepdims=True)


def classify_batch(runtime: ClassifierRuntime, texts: list[str]) -> list[dict]:
    if not texts:
        return []
    encodings = runtime.tokenizer.encode_batch(texts)
    max_len = max(len(e.ids) for e in encodings)

    input_ids = np.zeros((len(texts), max_len), dtype=np.int64)
    attention_mask = np.zeros((len(texts), max_len), dtype=np.int64)
    for i, e in enumerate(encodings):
        n = len(e.ids)
        input_ids[i, :n] = e.ids
        attention_mask[i, :n] = e.attention_mask

    session_inputs = {inp.name for inp in runtime.session.get_inputs()}
    feed = {"input_ids": input_ids, "attention_mask": attention_mask}
    if "token_type_ids" in session_inputs:
        feed["token_type_ids"] = np.zeros_like(input_ids)

    (logits,) = runtime.session.run(None, feed)
    probs = _softmax(logits)

    results = []
    for row in probs:
        injection_prob = float(row[1])
        top_id = int(np.argmax(row))
        results.append({"label": runtime.id2label[top_id], "injectionProbability": injection_prob})
    return results
