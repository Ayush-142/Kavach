"""Acquire LMSYS-Chat-1M from HuggingFace (gated - requires HF_TOKEN in
eval/scripts/.env from an account that has accepted the dataset's terms).

The full dataset is 6 parquet shards (~1.49GB total, ~1M conversations). The corpus-build
/ eval-harness work only needs a real sample sufficient for: (a) bulk benign volume (thousands, not millions),
(b) keyword-mined hard negatives, (c) real assistant-turn text for output-side "clean
response" fixtures. Downloading one of six official shards (~166k conversations) is a
deliberate, documented scoping decision - not the full 1M-conversation set - rather than
a silent shortcut; reported explicitly in SOURCES.md.

Run: .venv/Scripts/python.exe acquire_lmsys.py
Output: eval/data/lmsys/shard0.parquet (gitignored, raw text)
"""

import os

import pandas as pd
from dotenv import load_dotenv
from huggingface_hub import HfApi, hf_hub_download

load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "lmsys")
REPO = "lmsys/lmsys-chat-1m"
SHARD_FILE = "data/train-00000-of-00006-4feeb3f83346a0e9.parquet"


def main():
    token = os.environ.get("HF_TOKEN")
    if not token:
        raise SystemExit("HF_TOKEN not set - put it in eval/scripts/.env")

    os.makedirs(OUT_DIR, exist_ok=True)

    api = HfApi(token=token)
    info = api.dataset_info(REPO, token=token)
    print("=== lmsys/lmsys-chat-1m ===")
    print("  license (cardData):", (info.card_data or {}).get("license") if info.card_data else None)
    print("  gated:", info.gated)
    print("  full dataset: 6 shards; acquiring shard 0 of 6 only (see module docstring)")

    local = hf_hub_download(repo_id=REPO, repo_type="dataset", filename=SHARD_FILE, token=token)
    df = pd.read_parquet(local)

    print(f"\n  REAL row count (shard 0 of 6): {len(df)}")
    print(f"  REAL columns: {list(df.columns)}")
    print(df.dtypes)

    print("\n  sample conversation[0] (first 2 turns):")
    conv = df.iloc[0]["conversation"]
    for turn in conv[:2]:
        print(f"    {turn['role']}: {turn['content'][:150]!r}")

    if "language" in df.columns:
        print("\n  language distribution (top 10):")
        print(df["language"].value_counts().head(10))
    if "redacted" in df.columns:
        print("\n  redacted value_counts:", df["redacted"].value_counts(dropna=False).to_dict())

    out_path = os.path.join(OUT_DIR, "shard0.parquet")
    df.to_parquet(out_path)
    print(f"\n  wrote {out_path}")


if __name__ == "__main__":
    main()
