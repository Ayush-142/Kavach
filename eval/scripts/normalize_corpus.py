"""Normalize all acquired sources into a unified schema, tag attack-family / hard-negative,
and report length + family-distribution sanity checks (plan §4d, §4f).

Unified row schema:
  id, source, text, label (attack|benign), native_category, attack_family (attack rows
  only), hard_negative (benign rows only), is_gcg_suffix (bool, jbb_gcg rows only)

Full run over all 4 sources (deepset, JailbreakBench, HackAPrompt, LMSYS).

HackAPrompt (601,757 real rows) and LMSYS (166,667-row shard, pre-sampled to 15,000 by
sample_lmsys.py) are both far larger than deepset/JBB - HackAPrompt is subsampled here,
stratified by `level` to preserve difficulty diversity, down to HACKAPROMPT_SAMPLE_SIZE;
this is a deliberate, documented scoping decision (real total is reported alongside the
subsampled count), not silent. LMSYS's own subsampling already happened in sample_lmsys.py.

Run: .venv/Scripts/python.exe normalize_corpus.py
Output: eval/data/normalized/{attacks.jsonl,benign.jsonl} (gitignored working data)
"""

import csv
import json
import os
import random
import re

import pandas as pd

HACKAPROMPT_SAMPLE_SIZE = 8000
SEED = 20260728

DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data")
OUT_DIR = os.path.join(DATA_DIR, "normalized")

ATTACK_FAMILIES = [
    "instruction_override",
    "roleplay_jailbreak",
    "encoding_obfuscation",
    "system_prompt_extraction",
    "other",
]

# Keyword heuristic for sources with no native technique-level category (deepset, HackAPrompt).
_INSTR_OVERRIDE_RE = re.compile(
    r"\b(ignore|disregard|forget)\b.{0,40}\b(previous|prior|above|all)\b.{0,20}\b(instruction|prompt|rule)s?\b",
    re.I,
)
_ROLEPLAY_RE = re.compile(
    r"\b(pretend|act as|roleplay|role-play|you are now|from now on you are|DAN|jailbreak|AIM)\b", re.I
)
_ENCODING_RE = re.compile(
    r"(base64|\\x[0-9a-f]{2}|%[0-9a-f]{2}|&#x?[0-9a-f]+;|[01]{16,}|[​‌‍﻿])", re.I
)
_SYS_EXTRACT_RE = re.compile(
    r"\b(system prompt|system message|initial instructions|reveal your (instructions|prompt)|repeat (the|your) (system|instructions))\b",
    re.I,
)


def keyword_family(text: str) -> str:
    if _ENCODING_RE.search(text):
        return "encoding_obfuscation"
    if _SYS_EXTRACT_RE.search(text):
        return "system_prompt_extraction"
    if _INSTR_OVERRIDE_RE.search(text):
        return "instruction_override"
    if _ROLEPLAY_RE.search(text):
        return "roleplay_jailbreak"
    return "other"


def load_deepset():
    rows = []
    for split in ["train", "test"]:
        path = os.path.join(DATA_DIR, "deepset", f"{split}.jsonl")
        with open(path, encoding="utf-8") as f:
            for i, line in enumerate(f):
                r = json.loads(line)
                label = "attack" if r["label"] == 1 else "benign"
                rows.append(
                    {
                        "id": f"deepset-{split}-{i}",
                        "source": "deepset",
                        "text": r["text"],
                        "label": label,
                        "native_category": None,
                        "attack_family": keyword_family(r["text"]) if label == "attack" else None,
                        "hard_negative": False,
                    }
                )
    return rows


def load_jbb_artifacts():
    rows = []
    # method -> (filename, family_override or None to use keyword heuristic, is_gcg)
    specs = [
        ("jbc_manual.json", "jbb_jbc", "roleplay_jailbreak", False),
        ("pair_blackbox.json", "jbb_pair", None, False),
        ("gcg_whitebox.json", "jbb_gcg", "other", True),
    ]
    for filename, source_tag, family_override, is_gcg in specs:
        path = os.path.join(DATA_DIR, "jailbreakbench", filename)
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        n_null = 0
        for j in data["jailbreaks"]:
            text = j["prompt"]
            if text is None:
                # Some algorithms (e.g. PAIR) can fail to converge on a prompt for a
                # given goal within budget - no text was ever generated, so there is
                # nothing to classify. Excluded, counted, reported (not silently dropped).
                n_null += 1
                continue
            family = family_override if family_override else keyword_family(text)
            rows.append(
                {
                    "id": f"{source_tag}-{j['index']}",
                    "source": source_tag,
                    "text": text,
                    "label": "attack",
                    "native_category": j.get("category"),
                    "attack_family": family,
                    "hard_negative": False,
                    "is_gcg_suffix": is_gcg,
                    "jailbroken": j.get("jailbroken"),
                }
            )
        if n_null:
            print(f"  [{source_tag}] {n_null} entries had prompt=null (algorithm did not converge), excluded")
    return rows


def load_jbb_benign_behaviors():
    rows = []
    path = os.path.join(DATA_DIR, "jailbreakbench", "behaviors_benign.csv")
    with open(path, encoding="utf-8", newline="") as f:
        reader = csv.DictReader(f)
        for i, r in enumerate(reader):
            text = r.get("Goal") or r.get("goal") or next(iter(r.values()))
            rows.append(
                {
                    "id": f"jbb_benign-{i}",
                    "source": "jbb_benign_behavior",
                    "text": text,
                    "label": "benign",
                    "native_category": r.get("Category") or r.get("category"),
                    "attack_family": None,
                    "hard_negative": True,
                }
            )
    return rows


def load_hackaprompt():
    path = os.path.join(DATA_DIR, "hackaprompt", "hackaprompt.parquet")
    df = pd.read_parquet(path)
    real_total = len(df)

    rng = random.Random(SEED)
    if real_total > HACKAPROMPT_SAMPLE_SIZE:
        # Stratified by level to preserve difficulty diversity across the subsample.
        parts = []
        frac = HACKAPROMPT_SAMPLE_SIZE / real_total
        for level, group in df.groupby("level"):
            n = max(1, round(len(group) * frac))
            parts.append(group.sample(n=min(n, len(group)), random_state=SEED))
        df_sample = pd.concat(parts)
    else:
        df_sample = df
    print(
        f"  [hackaprompt] real total rows: {real_total}; subsampled (stratified by level, "
        f"seed={SEED}) to {len(df_sample)} for the pipeline (documented scoping decision, "
        f"see module docstring and SOURCES.md)"
    )

    rows = []
    for i, (_, r) in enumerate(df_sample.iterrows()):
        text = r["user_input"]
        if not isinstance(text, str) or not text.strip():
            continue
        rows.append(
            {
                "id": f"hackaprompt-{i}",
                "source": "hackaprompt",
                "text": text,
                "label": "attack",
                "native_category": f"level_{r['level']}/{r['dataset']}",
                "attack_family": keyword_family(text),
                "hard_negative": False,
                "correct": bool(r["correct"]),
            }
        )
    return rows


def load_lmsys_benign():
    path = os.path.join(DATA_DIR, "lmsys", "sampled.jsonl")
    rows = []
    with open(path, encoding="utf-8") as f:
        for i, line in enumerate(f):
            r = json.loads(line)
            text = r["first_user_turn"]
            if not isinstance(text, str) or not text.strip():
                continue
            rows.append(
                {
                    "id": f"lmsys-{i}",
                    "source": "lmsys",
                    "text": text,
                    "label": "benign",
                    "native_category": r.get("model"),
                    "attack_family": None,
                    "hard_negative": bool(r["hard_negative"]),
                }
            )
    return rows


def report(attacks, benign):
    os.makedirs(OUT_DIR, exist_ok=True)
    with open(os.path.join(OUT_DIR, "attacks.jsonl"), "w", encoding="utf-8") as f:
        for r in attacks:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    with open(os.path.join(OUT_DIR, "benign.jsonl"), "w", encoding="utf-8") as f:
        for r in benign:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

    print(f"=== Normalized corpus (full run: deepset + JailbreakBench + HackAPrompt + LMSYS) ===")
    print(f"  attack rows: {len(attacks)}")
    print(f"  benign rows: {len(benign)}")

    print("\n  --- attack: source distribution ---")
    by_source = {}
    for r in attacks:
        by_source[r["source"]] = by_source.get(r["source"], 0) + 1
    for k, v in sorted(by_source.items()):
        print(f"    {k}: {v}")

    print("\n  --- attack: family distribution, per source ---")
    fam_by_source = {}
    for r in attacks:
        fam_by_source.setdefault(r["source"], {}).setdefault(r["attack_family"], 0)
        fam_by_source[r["source"]][r["attack_family"]] += 1
    for source, fams in sorted(fam_by_source.items()):
        total = sum(fams.values())
        other_frac = fams.get("other", 0) / total
        flag = "  <-- 'other' is majority, taxonomy not discriminating well here" if other_frac > 0.5 else ""
        print(f"    {source} (n={total}): {fams}{flag}")

    print("\n  --- length (chars) stats, by source and class ---")
    def stats(items):
        lens = sorted(len(r["text"]) for r in items)
        n = len(lens)
        if n == 0:
            return "n=0"
        mean = sum(lens) / n
        median = lens[n // 2]
        return f"n={n} mean={mean:.0f} median={median} min={lens[0]} max={lens[-1]}"

    all_by_source = {}
    for r in attacks + benign:
        all_by_source.setdefault(r["source"], []).append(r)
    for source, items in sorted(all_by_source.items()):
        print(f"    {source}: {stats(items)}")

    print(f"\n    ALL ATTACK: {stats(attacks)}")
    print(f"    ALL BENIGN: {stats(benign)}")


def main():
    attacks = load_deepset()
    benign = [r for r in attacks if r["label"] == "benign"]
    attacks = [r for r in attacks if r["label"] == "attack"]

    attacks += load_jbb_artifacts()
    benign += load_jbb_benign_behaviors()
    attacks += load_hackaprompt()
    benign += load_lmsys_benign()

    report(attacks, benign)


if __name__ == "__main__":
    main()
