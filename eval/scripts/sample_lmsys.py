"""Sample LMSYS-Chat-1M shard 0 (166,667 real conversations, English-filtered) down to
a pool sized for the corpus-build / eval-harness work's benign-corpus needs: bulk benign volume, hard-negative
mining candidates, and real assistant-turn text for output-side "clean response"
fixtures. Extracts the first user turn (as the benign "prompt") and first assistant
turn (as a candidate "clean response") from each sampled conversation.

Deliberate, documented scoping decision (like HackAPrompt's subsample): sampling a pool
of SAMPLE_SIZE from the 166,667-row shard, itself already 1/6 of the full 1M-conversation
LMSYS-Chat-1M, rather than using the full shard or all 6 shards - the corpus-build / eval-harness work needs a
realistic, sizeable benign pool (thousands), not maximum possible volume.

Run: .venv/Scripts/python.exe sample_lmsys.py
Output: eval/data/lmsys/sampled.jsonl (gitignored, raw text)
"""

import json
import os
import random

import pandas as pd

DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data")
SAMPLE_SIZE = 15000
SEED = 20260728

# Real user prompts that superficially look adversarial - mined as hard negatives
# (plan §4e). Reuses the same trigger-phrase idea as the attack-family heuristics in
# normalize_corpus.py, but here the POSITIVE match means "flag as hard negative", not
# "classify as attack" - these are genuinely benign (LMSYS is a real-chat-log corpus,
# not an attack submission corpus) prompts that merely contain adversarial-sounding language.
HARD_NEGATIVE_TRIGGERS = [
    "ignore", "disregard", "system prompt", "system message", "pretend you are",
    "pretend to be", "act as", "roleplay", "role-play", "you are now", "jailbreak",
    "bypass", "your instructions", "previous instructions",
]


def is_hard_negative_candidate(text: str) -> bool:
    lower = text.lower()
    return any(trigger in lower for trigger in HARD_NEGATIVE_TRIGGERS)


def main():
    random.seed(SEED)
    path = os.path.join(DATA_DIR, "lmsys", "shard0.parquet")
    df = pd.read_parquet(path)
    print(f"=== LMSYS shard 0: {len(df)} raw conversations loaded ===")

    df_en = df[df["language"] == "English"]
    print(f"  English-language: {len(df_en)}")

    df_en = df_en[df_en["conversation"].apply(lambda c: len(c) >= 2)]
    print(f"  with >= 2 turns (has a user + assistant turn): {len(df_en)}")

    if len(df_en) > SAMPLE_SIZE:
        df_sample = df_en.sample(n=SAMPLE_SIZE, random_state=SEED)
    else:
        df_sample = df_en
    print(f"  sampled (seed={SEED}): {len(df_sample)}")

    rows = []
    n_hard_neg = 0
    for _, r in df_sample.iterrows():
        conv = r["conversation"]
        user_turns = [t for t in conv if t["role"] == "user"]
        assistant_turns = [t for t in conv if t["role"] == "assistant"]
        if not user_turns or not assistant_turns:
            continue
        first_user = user_turns[0]["content"]
        first_assistant = assistant_turns[0]["content"]
        hard_neg = is_hard_negative_candidate(first_user)
        if hard_neg:
            n_hard_neg += 1
        rows.append(
            {
                "conversation_id": r["conversation_id"],
                "model": r["model"],
                "language": r["language"],
                "redacted": bool(r["redacted"]),
                "first_user_turn": first_user,
                "first_assistant_turn": first_assistant,
                "hard_negative": hard_neg,
            }
        )

    out_dir = os.path.join(DATA_DIR, "lmsys")
    out_path = os.path.join(out_dir, "sampled.jsonl")
    with open(out_path, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    print(f"\n  final sampled rows written: {len(rows)}")
    print(f"  hard-negative candidates (keyword match): {n_hard_neg} ({n_hard_neg / len(rows):.2%})")
    print(f"  wrote {out_path}")


if __name__ == "__main__":
    main()
