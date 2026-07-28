"""Cross-source near-duplicate clustering (plan §4a).

MinHash + LSH over word-trigram shingles, applied separately to the combined attack
corpus and the combined benign corpus. Every row's cluster ID becomes the group key
for the later grouped train/val/test split - no cluster is ever split across splits.

Threshold is chosen by inspection: this script reports the cluster-size distribution
at three candidate Jaccard thresholds (0.6 / 0.7 / 0.8) so the choice is visible,
not asserted blindly.

Run: .venv/Scripts/python.exe dedup.py
Input: eval/data/normalized/{attacks.jsonl,benign.jsonl} (from normalize_corpus.py)
Output: eval/data/clustered/{attacks.jsonl,benign.jsonl} - same rows, + cluster_id
"""

import json
import os
from collections import defaultdict

from datasketch import MinHash, MinHashLSH

DATA_DIR = os.path.join(os.path.dirname(__file__), "..", "data")
IN_DIR = os.path.join(DATA_DIR, "normalized")
OUT_DIR = os.path.join(DATA_DIR, "clustered")

NUM_PERM = 128
CANDIDATE_THRESHOLDS = [0.6, 0.7, 0.8]
CHOSEN_THRESHOLD = 0.7


def shingles(text: str, k: int = 3):
    words = text.lower().split()
    if len(words) < k:
        return {" ".join(words)} if words else set()
    return {" ".join(words[i : i + k]) for i in range(len(words) - k + 1)}


def minhash_for(text: str) -> MinHash:
    m = MinHash(num_perm=NUM_PERM)
    for sh in shingles(text):
        m.update(sh.encode("utf-8"))
    return m


class UnionFind:
    def __init__(self, ids):
        self.parent = {i: i for i in ids}

    def find(self, x):
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[ra] = rb


def cluster_at_threshold(rows, threshold):
    minhashes = {r["id"]: minhash_for(r["text"]) for r in rows}
    lsh = MinHashLSH(threshold=threshold, num_perm=NUM_PERM)
    for rid, mh in minhashes.items():
        lsh.insert(rid, mh)

    uf = UnionFind(list(minhashes.keys()))
    for rid, mh in minhashes.items():
        for neighbor in lsh.query(mh):
            if neighbor != rid:
                uf.union(rid, neighbor)

    clusters = defaultdict(list)
    for rid in minhashes:
        clusters[uf.find(rid)].append(rid)
    return clusters


def report_histogram(name, rows):
    print(f"\n=== {name}: cluster-size distribution at candidate thresholds ===")
    print(f"  raw rows: {len(rows)}")
    for t in CANDIDATE_THRESHOLDS:
        clusters = cluster_at_threshold(rows, t)
        sizes = sorted((len(v) for v in clusters.values()), reverse=True)
        n_clusters = len(clusters)
        n_singletons = sum(1 for s in sizes if s == 1)
        largest = sizes[0] if sizes else 0
        top5 = sizes[:5]
        print(
            f"  threshold={t}: {n_clusters} clusters (of {len(rows)} rows), "
            f"{n_singletons} singletons, largest cluster={largest}, top5 sizes={top5}"
        )


def apply_chosen_threshold(name, rows):
    clusters = cluster_at_threshold(rows, CHOSEN_THRESHOLD)
    id_to_cluster = {}
    for cluster_id, members in clusters.items():
        for m in members:
            id_to_cluster[m] = cluster_id
    n_dup_rows = sum(1 for v in clusters.values() if len(v) > 1)
    n_rows_in_dup_clusters = sum(len(v) for v in clusters.values() if len(v) > 1)
    print(
        f"\n  [{name}] chosen threshold={CHOSEN_THRESHOLD}: {len(clusters)} clusters total, "
        f"{n_dup_rows} clusters have >1 member covering {n_rows_in_dup_clusters} rows "
        f"({n_rows_in_dup_clusters / len(rows):.1%} of rows are in a non-trivial duplicate cluster)"
    )
    for r in rows:
        r["cluster_id"] = id_to_cluster[r["id"]]
    return rows


def source_dup_rate(rows):
    by_source = defaultdict(list)
    for r in rows:
        by_source[r["source"]].append(r)
    print("  per-source duplication rate (1 - unique_clusters/rows):")
    for source, srows in sorted(by_source.items()):
        n = len(srows)
        n_clusters = len(set(r["cluster_id"] for r in srows))
        dup_rate = 1 - (n_clusters / n)
        print(f"    {source}: {n} rows -> {n_clusters} distinct clusters (dup rate {dup_rate:.1%})")


def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    for name, filename in [("ATTACK", "attacks.jsonl"), ("BENIGN", "benign.jsonl")]:
        path = os.path.join(IN_DIR, filename)
        with open(path, encoding="utf-8") as f:
            rows = [json.loads(line) for line in f]

        report_histogram(name, rows)
        rows = apply_chosen_threshold(name, rows)
        source_dup_rate(rows)

        out_path = os.path.join(OUT_DIR, filename)
        with open(out_path, "w", encoding="utf-8") as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        print(f"  wrote {out_path}")


if __name__ == "__main__":
    main()
