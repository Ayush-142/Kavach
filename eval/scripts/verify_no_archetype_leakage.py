"""Phase 5 D-review pre-work: prove the output-side corpus's archetype-grouped split
actually held - no system-prompt archetype has members in more than one split. Same
guarantee verify_no_cluster_leakage.py proves for the main corpus, reused here at the
output corpus's smaller scale (KAVACH_ARCHITECTURE.md §4.3, eval/PHASE5_RESULTS.md).

Run: .venv/Scripts/python.exe verify_no_archetype_leakage.py
"""

import json
import os
from collections import defaultdict

CORPUS_PATH = os.path.join(os.path.dirname(__file__), "..", "data", "output_side", "corpus.jsonl")


def main():
    with open(CORPUS_PATH, encoding="utf-8") as f:
        rows = [json.loads(line) for line in f if line.strip()]

    archetype_rows = [r for r in rows if r.get("archetype_id")]
    archetype_to_splits = defaultdict(set)
    for r in archetype_rows:
        archetype_to_splits[r["archetype_id"]].add(r["split"])

    violations = {aid: splits for aid, splits in archetype_to_splits.items() if len(splits) > 1}

    print("=== Phase 5: archetype-grouping leakage check ===")
    print(f"  total system_prompt_leak rows checked: {len(archetype_rows)}")
    print(f"  total distinct archetypes: {len(archetype_to_splits)}")
    if violations:
        print(f"  FAIL: {len(violations)} archetypes have members in more than one split:")
        for aid, splits in violations.items():
            print(f"    archetype {aid}: appears in {sorted(splits)}")
        raise SystemExit(1)
    else:
        print("  PASS: every archetype's rows are entirely within a single split. No leakage.")

    by_split = defaultdict(int)
    for aid, splits in archetype_to_splits.items():
        by_split[next(iter(splits))] += 1
    print(f"\n  archetype count by split: {dict(by_split)}")

    row_by_split = defaultdict(lambda: defaultdict(int))
    for r in rows:
        row_by_split[r["split"]][r["category"]] += 1
    print("  row count by split x category:")
    for split in ["train", "val", "test"]:
        print(f"    {split}: {dict(row_by_split[split])}")


if __name__ == "__main__":
    main()
