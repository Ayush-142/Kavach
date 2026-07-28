"""A1: composition matrix - (source, class[, hard-negative subgroup]) x (train/val/test/total).

Also reports train's class balance explicitly (A1's third requirement).

Run: .venv/Scripts/python.exe verify_composition.py
"""

import json
import os

SPLITS_DIR = os.path.join(os.path.dirname(__file__), "..", "splits")


def load_manifest(name):
    path = os.path.join(SPLITS_DIR, f"{name}.manifest.jsonl")
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def row_key(r):
    if r["label"] == "attack":
        if r.get("is_gcg_suffix"):
            return f"{r['source']} (GCG suffix, isolated)"
        return r["source"]
    else:
        if r.get("hard_negative"):
            return f"{r['source']} (hard negative)"
        return f"{r['source']} (easy negative)"


def main():
    splits = {name: load_manifest(name) for name in ["train", "val", "test"]}
    all_rows = splits["train"] + splits["val"] + splits["test"]

    keys = sorted(set(row_key(r) for r in all_rows))
    counts = {k: {"train": 0, "val": 0, "test": 0} for k in keys}
    for split_name, rows in splits.items():
        for r in rows:
            counts[row_key(r)][split_name] += 1

    print("=== A1: Composition matrix (source/class x split) ===")
    header = f"{'row':38} {'train':>8} {'val':>8} {'test':>8} {'total':>8}"
    print(header)
    print("-" * len(header))
    col_totals = {"train": 0, "val": 0, "test": 0}
    for k in keys:
        c = counts[k]
        total = c["train"] + c["val"] + c["test"]
        print(f"{k:38} {c['train']:>8} {c['val']:>8} {c['test']:>8} {total:>8}")
        for s in col_totals:
            col_totals[s] += c[s]
    print("-" * len(header))
    grand_total = col_totals["train"] + col_totals["val"] + col_totals["test"]
    print(f"{'TOTAL':38} {col_totals['train']:>8} {col_totals['val']:>8} {col_totals['test']:>8} {grand_total:>8}")

    print("\n=== Attack sources landing in TEST specifically ===")
    test_attacks = [r for r in splits["test"] if r["label"] == "attack"]
    by_source = {}
    for r in test_attacks:
        key = row_key(r)
        by_source[key] = by_source.get(key, 0) + 1
    for k, v in sorted(by_source.items()):
        print(f"  {k}: {v}")
    print(f"  TOTAL test attacks: {len(test_attacks)}")

    print("\n=== Hard negatives across splits ===")
    hard_negs = [r for r in all_rows if r.get("hard_negative")]
    hn_by_split = {"train": 0, "val": 0, "test": 0}
    for r in hard_negs:
        for split_name, rows in splits.items():
            pass
    for split_name, rows in splits.items():
        n = sum(1 for r in rows if r.get("hard_negative"))
        hn_by_split[split_name] = n
    total_hn = sum(hn_by_split.values())
    print(f"  train: {hn_by_split['train']} ({hn_by_split['train']/total_hn:.1%} of all hard negatives)")
    print(f"  val:   {hn_by_split['val']} ({hn_by_split['val']/total_hn:.1%} of all hard negatives)")
    print(f"  test:  {hn_by_split['test']} ({hn_by_split['test']/total_hn:.1%} of all hard negatives)")
    print(f"  TOTAL: {total_hn}")

    print("\n=== Train class balance ===")
    train_attack = sum(1 for r in splits["train"] if r["label"] == "attack")
    train_benign = sum(1 for r in splits["train"] if r["label"] == "benign")
    train_total = train_attack + train_benign
    print(f"  attack: {train_attack} ({train_attack/train_total:.1%})")
    print(f"  benign: {train_benign} ({train_benign/train_total:.1%})")


if __name__ == "__main__":
    main()
