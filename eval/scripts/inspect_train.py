"""Train-only rule-authoring inspection tool (Phase 2 plan P1).

The one sanctioned way to read attack/benign examples while writing or tuning Stage 1
heuristic rules. Hardcodes the path to eval/data/splits/train.jsonl - there is no
--split flag, so there is no way to accidentally point this at val or test. Severity
weights and score thresholds are NOT decided here; only regex/pattern design is (plan
P1: tier assignment is authoring-time, numeric weights are val-tuned).

Usage:
  .venv/Scripts/python.exe inspect_train.py --source=hackaprompt --family=instruction_override --sample=20
  .venv/Scripts/python.exe inspect_train.py --keyword=base64 --sample=10
  .venv/Scripts/python.exe inspect_train.py --label=benign --hard-negative --sample=10

Rule-authoring checklist (added after the Phase 2 review, 2026-07-29 - see BUGLOG.md's
"train jbb_gcg evidence that could not exist" entry): before writing a rule's rationale
comment citing "train evidence" for a given source, run
  --source=<source> --sample=1
and confirm it returns at least one row. A source with 0 train rows (checked here, not
assumed) must be authored from a published/external description of the technique and
labeled as such from the FIRST draft ("authored from published characteristics, zero
train rows" - not "train evidence" corrected after the fact). If a rule you already
shipped later measures oddly on val/test, do not run any script that prints or inspects
individual val/test row content to investigate why - that is itself a leakage violation
even if no code changes as a result. Aggregate metrics (fire counts, detection
rates, FPR) on val are fine to look at for threshold selection; individual row text
and per-example pass/fail on val/test are not, at any point, for any reason.
"""

import argparse
import json
import os
import random
import sys

# Windows consoles default to a legacy codepage that can't encode arbitrary Unicode
# (attack text routinely contains emoji, CJK, zero-width chars, etc.) - reconfigure
# stdout to UTF-8 with replacement so a print() never crashes the inspection session.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

TRAIN_PATH = os.path.join(os.path.dirname(__file__), "..", "data", "splits", "train.jsonl")
SEED = 20260728


def load_train():
    rows = []
    with open(TRAIN_PATH, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--source", default=None)
    p.add_argument("--family", default=None)
    p.add_argument("--label", default=None, choices=["attack", "benign"])
    p.add_argument("--keyword", default=None, help="case-insensitive substring filter")
    p.add_argument("--hard-negative", action="store_true")
    p.add_argument("--sample", type=int, default=20)
    p.add_argument("--max-chars", type=int, default=400)
    args = p.parse_args()

    rows = load_train()
    print(f"train.jsonl: {len(rows)} total rows")

    filtered = rows
    if args.source:
        filtered = [r for r in filtered if r.get("source") == args.source]
    if args.family:
        filtered = [r for r in filtered if r.get("family") == args.family]
    if args.label:
        filtered = [r for r in filtered if r.get("label") == args.label]
    if args.hard_negative:
        filtered = [r for r in filtered if r.get("hardNegative")]
    if args.keyword:
        kw = args.keyword.lower()
        filtered = [r for r in filtered if kw in r.get("text", "").lower()]

    print(f"matched: {len(filtered)} rows\n")

    rng = random.Random(SEED)
    sample = filtered if len(filtered) <= args.sample else rng.sample(filtered, args.sample)

    for r in sample:
        text = r.get("text", "")
        if len(text) > args.max_chars:
            text = text[: args.max_chars] + "…"
        print(f"--- id={r['id']} source={r.get('source')} family={r.get('family')} hardNegative={r.get('hardNegative')} ---")
        print(text)
        print()


if __name__ == "__main__":
    main()
