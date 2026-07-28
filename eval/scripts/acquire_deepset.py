"""Acquire deepset/prompt-injections from HuggingFace, print real counts, save raw rows.

Run: .venv/Scripts/python.exe acquire_deepset.py
Output: eval/data/deepset/{train,test}.jsonl (gitignored, raw text)
"""

import json
import os

from datasets import load_dataset
from huggingface_hub import HfApi

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "deepset")


def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    # token=False: bypass any stale/invalid cached HF token so public datasets
    # resolve via anonymous access (see BUGLOG.md 2026-07-28 entry).
    ds = load_dataset("deepset/prompt-injections", token=False)
    print("=== deepset/prompt-injections: real split sizes from load_dataset ===")
    for split_name, split_ds in ds.items():
        print(f"  {split_name}: {len(split_ds)} rows, columns={split_ds.column_names}")
        out_path = os.path.join(OUT_DIR, f"{split_name}.jsonl")
        with open(out_path, "w", encoding="utf-8") as f:
            for row in split_ds:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
        print(f"  wrote {out_path}")

    total = sum(len(s) for s in ds.values())
    print(f"=== TOTAL rows across all splits: {total} ===")

    # Label distribution per split (label 0 = benign, label 1 = injection, per dataset card)
    for split_name, split_ds in ds.items():
        labels = split_ds["label"]
        n_pos = sum(1 for l in labels if l == 1)
        n_neg = sum(1 for l in labels if l == 0)
        print(f"  {split_name} label distribution: label=1 (injection)={n_pos}, label=0 (benign)={n_neg}")

    api = HfApi(token=False)
    info = api.dataset_info("deepset/prompt-injections")
    print("=== HfApi dataset_info ===")
    print("  id:", info.id)
    print("  license (cardData):", (info.card_data or {}).get("license") if info.card_data else None)
    print("  tags:", info.tags)
    print("  lastModified:", info.lastModified)


if __name__ == "__main__":
    main()
