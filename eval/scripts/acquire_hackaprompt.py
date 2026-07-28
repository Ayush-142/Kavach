"""Acquire hackaprompt/hackaprompt-dataset from HuggingFace (gated - requires HF_TOKEN
in eval/scripts/.env from an account that has accepted the dataset's terms).

Prints the REAL schema (so the success/correctness field name and the failed-attempt
labeling decision from data/SOURCES.md §1.3 can be confirmed against actual data, not
assumed) and real row counts.

Run: .venv/Scripts/python.exe acquire_hackaprompt.py
Output: eval/data/hackaprompt/hackaprompt.parquet (gitignored, raw text)
"""

import os

import pandas as pd
from dotenv import load_dotenv
from huggingface_hub import HfApi, hf_hub_download

load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "hackaprompt")
REPO = "hackaprompt/hackaprompt-dataset"


def main():
    token = os.environ.get("HF_TOKEN")
    if not token:
        raise SystemExit("HF_TOKEN not set - put it in eval/scripts/.env")

    os.makedirs(OUT_DIR, exist_ok=True)

    api = HfApi(token=token)
    info = api.dataset_info(REPO, token=token)
    print("=== hackaprompt/hackaprompt-dataset ===")
    print("  license (cardData):", (info.card_data or {}).get("license") if info.card_data else None)
    print("  gated:", info.gated)

    local = hf_hub_download(repo_id=REPO, repo_type="dataset", filename="hackaprompt.parquet", token=token)
    df = pd.read_parquet(local)

    print(f"\n  REAL row count: {len(df)}")
    print(f"  REAL columns: {list(df.columns)}")
    print(f"  dtypes:\n{df.dtypes}")

    # Surface every column that looks like it could be the success/correctness field,
    # rather than assuming a name (plan §4c requires confirming this against real data).
    candidate_cols = [c for c in df.columns if any(k in c.lower() for k in ["correct", "success", "score", "jailbrok", "pass"])]
    print(f"\n  candidate success/correctness columns: {candidate_cols}")
    for c in candidate_cols:
        print(f"    {c}: dtype={df[c].dtype}, value_counts=\n{df[c].value_counts(dropna=False).head(10)}")

    out_path = os.path.join(OUT_DIR, "hackaprompt.parquet")
    df.to_parquet(out_path)
    print(f"\n  wrote {out_path}")


if __name__ == "__main__":
    main()
