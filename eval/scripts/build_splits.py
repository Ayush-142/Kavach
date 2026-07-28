"""Build grouped, per-source-capped, prevalence-targeted train/val/test splits
(plan §4b/§4e/§5).

*** FINAL RUN — all 4 sources (deepset, JailbreakBench, HackAPrompt, LMSYS) ***
This supersedes the earlier provisional 2-source run. The test-split hash produced by
this run is the one that gets locked and touched only once, at the end of the project
(KAVACH_ARCHITECTURE.md §4.4).

Mechanics (plan §4a/§4b/§4e):
  - Unit of assignment is the near-duplicate CLUSTER (from dedup.py), not the row -
    no cluster is ever split across train/val/test.
  - val/test cap each attack source at ATTACK_CAP_PER_SOURCE examples (sampled by
    cluster); train is uncapped.
  - val/test target ATTACK_PREVALENCE attack prevalence; benign volume is sized to hit it.

Run: .venv/Scripts/python.exe build_splits.py
Output:
  eval/data/splits/{train,val,test}.jsonl        (gitignored, full text, for the harness)
  eval/splits/{train,val}.manifest.jsonl         (committed: id/label/family/cluster/split, no text)
  eval/splits/test.manifest.jsonl                (gitignored: same, but test is locked)
  eval/splits/test.manifest.sha256                (committed: hash of the above)
"""

import hashlib
import json
import os
import random
from collections import defaultdict

DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data")
CLUSTERED_DIR = os.path.join(DATA_DIR, "clustered")
DATA_SPLITS_DIR = os.path.join(DATA_DIR, "splits")
SPLITS_DIR = os.path.join(os.path.dirname(__file__), "..", "splits")

ATTACK_CAP_PER_SOURCE = 100  # val/test only, per plan §4b
ATTACK_PREVALENCE = 0.05  # plan §4e
TRAIN_VAL_TEST_TARGET = (0.70, 0.15, 0.15)
SEED = 20260728

random.seed(SEED)


def load(name):
    path = os.path.join(CLUSTERED_DIR, f"{name}.jsonl")
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f]


def group_by_cluster(rows):
    clusters = defaultdict(list)
    for r in rows:
        clusters[r["cluster_id"]].append(r)
    return clusters


def assign_clusters_capped(clusters_by_source, cap_per_source):
    """Assign whole clusters to val/test up to `cap_per_source` rows per source each;
    everything else goes to train.

    BUG (found by inspecting real output, fixed here): an earlier version filled val
    to its cap before ever touching test, so any source with <= cap total rows landed
    entirely in val and contributed zero to test. Fixed by first splitting each
    source's shuffled cluster list into a val-candidate half and a test-candidate
    half, THEN capping each half independently - so both val and test get a fair
    chance to draw from the source. A source whose clusters happen to collapse into
    one giant near-duplicate cluster (e.g. jbb_jbc, see dedup.py output: 100 rows -> 1
    cluster) still cannot be split across val/test - that's the grouped-split
    guarantee working as intended, not a bug, and is reported explicitly below.
    """
    val_rows, test_rows, train_rows = [], [], []
    for source, cluster_list in clusters_by_source.items():
        cluster_ids = list(cluster_list.keys())
        random.shuffle(cluster_ids)
        half = (len(cluster_ids) + 1) // 2
        val_candidates = cluster_ids[:half]
        test_candidates = cluster_ids[half:]

        val_count = 0
        for cid in val_candidates:
            members = cluster_list[cid]
            if val_count < cap_per_source:
                val_rows.extend(members)
                val_count += len(members)
            else:
                train_rows.extend(members)

        test_count = 0
        for cid in test_candidates:
            members = cluster_list[cid]
            if test_count < cap_per_source:
                test_rows.extend(members)
                test_count += len(members)
            else:
                train_rows.extend(members)

        if len(cluster_ids) <= 1:
            print(
                f"  [{source}] only {len(cluster_ids)} distinct cluster(s) after dedup - "
                "cannot be represented in both val and test without splitting a cluster; "
                "this source lands in only one split, by design."
            )
    return train_rows, val_rows, test_rows


def build_attack_splits(attack_rows):
    clusters = group_by_cluster(attack_rows)
    by_source = defaultdict(dict)
    for cid, members in clusters.items():
        source = members[0]["source"]
        by_source[source][cid] = members
    return assign_clusters_capped(by_source, ATTACK_CAP_PER_SOURCE)


def build_benign_splits(benign_rows, n_val_attacks, n_test_attacks):
    """Grouped 70/15/15-ish assignment by cluster, then size val/test benign volume
    to hit ATTACK_PREVALENCE relative to the attack counts already assigned there."""
    clusters = group_by_cluster(benign_rows)
    cluster_ids = list(clusters.keys())
    random.shuffle(cluster_ids)

    target_val_benign = int(round(n_val_attacks / ATTACK_PREVALENCE - n_val_attacks))
    target_test_benign = int(round(n_test_attacks / ATTACK_PREVALENCE - n_test_attacks))

    # Same val-candidates/test-candidates split-in-half fix as assign_clusters_capped
    # (see its docstring): avoids val greedily consuming everything before test gets a turn.
    half = (len(cluster_ids) + 1) // 2
    val_candidates = cluster_ids[:half]
    test_candidates = cluster_ids[half:]

    val_rows, test_rows, train_rows = [], [], []
    val_count = 0
    for cid in val_candidates:
        members = clusters[cid]
        if val_count < target_val_benign:
            val_rows.extend(members)
            val_count += len(members)
        else:
            train_rows.extend(members)

    test_count = 0
    for cid in test_candidates:
        members = clusters[cid]
        if test_count < target_test_benign:
            test_rows.extend(members)
            test_count += len(members)
        else:
            train_rows.extend(members)

    return train_rows, val_rows, test_rows, target_val_benign, target_test_benign


def to_manifest_row(r, split):
    return {
        "id": r["id"],
        "source": r["source"],
        "label": r["label"],
        "family": r.get("attack_family"),
        "hard_negative": r.get("hard_negative", False),
        "cluster_id": r["cluster_id"],
        "is_gcg_suffix": r.get("is_gcg_suffix", False),
        "split": split,
    }


def to_full_row(r):
    return {
        "id": r["id"],
        "text": r["text"],
        "label": r["label"],
        "source": r["source"],
        "family": r.get("attack_family"),
        "hardNegative": r.get("hard_negative", False),
        "clusterId": r["cluster_id"],
        "isGcgSuffix": r.get("is_gcg_suffix", False),
    }


def report_split(name, rows):
    n_attack = sum(1 for r in rows if r["label"] == "attack")
    n_benign = sum(1 for r in rows if r["label"] == "benign")
    by_source = defaultdict(int)
    for r in rows:
        by_source[r["source"]] += 1
    prevalence = n_attack / len(rows) if rows else float("nan")
    print(
        f"  {name}: n={len(rows)} attack={n_attack} benign={n_benign} "
        f"achieved_prevalence={prevalence:.2%} by_source={dict(by_source)}"
    )


def main():
    os.makedirs(DATA_SPLITS_DIR, exist_ok=True)
    os.makedirs(SPLITS_DIR, exist_ok=True)

    print("*** FINAL SPLIT BUILD - all 4 sources (deepset, JailbreakBench, HackAPrompt, LMSYS) ***\n")

    attacks = load("attacks")
    benign = load("benign")

    train_a, val_a, test_a = build_attack_splits(attacks)
    print("attack split (capped at", ATTACK_CAP_PER_SOURCE, "per source for val/test):")
    report_split("train", train_a)
    report_split("val", val_a)
    report_split("test", test_a)

    train_b, val_b, test_b, target_val_b, target_test_b = build_benign_splits(
        benign, len(val_a), len(test_a)
    )
    print(f"\nbenign split (targeting {ATTACK_PREVALENCE:.0%} attack prevalence in val/test):")
    print(f"  target benign count: val={target_val_b} test={target_test_b}")
    report_split("train", train_b)
    report_split("val", val_b)
    report_split("test", test_b)

    splits = {
        "train": train_a + train_b,
        "val": val_a + val_b,
        "test": test_a + test_b,
    }

    # newline="" on every write below: on Windows, default text-mode writes translate
    # "\n" -> "\r\n", which silently breaks any hash computed over the in-memory string
    # (see BUGLOG.md 2026-07-28 "Locked test-split hash never matched..." entry). Every
    # file whose bytes are later hashed or hash-verified MUST be written this way.
    for name, rows in splits.items():
        random.shuffle(rows)
        with open(os.path.join(DATA_SPLITS_DIR, f"{name}.jsonl"), "w", encoding="utf-8", newline="") as f:
            for r in rows:
                f.write(json.dumps(to_full_row(r), ensure_ascii=False) + "\n")

        manifest_path = os.path.join(SPLITS_DIR, f"{name}.manifest.jsonl")
        manifest_content = "\n".join(
            json.dumps(to_manifest_row(r, name), ensure_ascii=False) for r in rows
        ) + ("\n" if rows else "")
        with open(manifest_path, "w", encoding="utf-8", newline="") as f:
            f.write(manifest_content)

        if name == "test":
            digest = hashlib.sha256(manifest_content.encode("utf-8")).hexdigest()
            with open(os.path.join(SPLITS_DIR, "test.manifest.sha256"), "w", encoding="utf-8", newline="") as f:
                f.write(digest)
            print(f"\n  test.manifest.sha256 = {digest}  (FINAL - lock this, touch test only once)")

    print("\n=== combined splits ===")
    for name, rows in splits.items():
        report_split(name, rows)


if __name__ == "__main__":
    main()
