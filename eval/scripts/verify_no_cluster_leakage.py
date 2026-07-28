"""A4: prove the grouped split actually held - no near-duplicate cluster has members
in more than one split. Also re-affirms the dedup summary stats (raw rows -> clusters,
largest cluster, per-source duplication rate) that the review flagged as missing from
the completion report.

Run: .venv/Scripts/python.exe verify_no_cluster_leakage.py
"""

import json
import os
from collections import defaultdict

SPLITS_DIR = os.path.join(os.path.dirname(__file__), "..", "splits")
CLUSTERED_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "clustered")


def load_manifest(name):
    path = os.path.join(SPLITS_DIR, f"{name}.manifest.jsonl")
    with open(path, encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def main():
    all_rows = []
    for name in ["train", "val", "test"]:
        all_rows.extend(load_manifest(name))

    cluster_to_splits = defaultdict(set)
    for r in all_rows:
        cluster_to_splits[r["cluster_id"]].add(r["split"])

    violations = {cid: splits for cid, splits in cluster_to_splits.items() if len(splits) > 1}

    print("=== A4: cluster-grouping leakage check ===")
    print(f"  total rows checked: {len(all_rows)}")
    print(f"  total distinct clusters: {len(cluster_to_splits)}")
    if violations:
        print(f"  FAIL: {len(violations)} clusters have members in more than one split:")
        for cid, splits in list(violations.items())[:20]:
            print(f"    cluster {cid}: appears in {sorted(splits)}")
    else:
        print("  PASS: every cluster's members are entirely within a single split. No leakage.")

    print("\n=== Dedup summary stats (re-affirmed, from eval/data/clustered/*.jsonl) ===")
    for name in ["attacks", "benign"]:
        path = os.path.join(CLUSTERED_DIR, f"{name}.jsonl")
        with open(path, encoding="utf-8") as f:
            rows = [json.loads(line) for line in f]
        clusters = defaultdict(list)
        for r in rows:
            clusters[r["cluster_id"]].append(r)
        sizes = sorted((len(v) for v in clusters.values()), reverse=True)
        n_dup_clusters = sum(1 for s in sizes if s > 1)
        n_rows_in_dup = sum(s for s in sizes if s > 1)
        print(f"\n  [{name}] raw rows: {len(rows)} -> clusters: {len(clusters)}")
        print(f"    largest cluster: {sizes[0]}")
        print(f"    clusters with >1 member: {n_dup_clusters}, covering {n_rows_in_dup} rows ({n_rows_in_dup/len(rows):.1%})")
        by_source = defaultdict(list)
        for r in rows:
            by_source[r["source"]].append(r)
        print("    per-source duplication rate:")
        for source, srows in sorted(by_source.items()):
            n = len(srows)
            n_clusters = len(set(r["cluster_id"] for r in srows))
            print(f"      {source}: {n} rows -> {n_clusters} clusters (dup rate {1 - n_clusters/n:.1%})")


if __name__ == "__main__":
    main()
