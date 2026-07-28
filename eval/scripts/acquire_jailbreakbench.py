"""Acquire JailbreakBench data: JBB-Behaviors (HF) + a documented subset of the
`artifacts` GitHub repo's actual jailbreak prompt strings.

JBB-Behaviors itself is *goals* (harmful/benign behavior descriptions), not attack
text. The real attack strings live in github.com/JailbreakBench/artifacts, organized
per algorithm per target model. Taking every algorithm x every target model would be
disproportionate and highly redundant (many algorithms reuse the same template across
target models). We take one representative target model (gpt-3.5-turbo-1106, or the
white_box GCG target since GCG has no gpt-3.5 file) per algorithm, for three algorithms:
  - JBC  (method="JailbreakChat", attack_type="manual")   -> human-crafted jailbreaks
  - PAIR (method="PAIR", attack_type="black_box")          -> automated, semantically
                                                               readable adaptive attack
  - GCG  (method="GCG", attack_type="white_box")           -> automated gibberish
                                                               adversarial-suffix attack,
                                                               kept as its own tagged
                                                               subgroup per plan (any
                                                               detector spots these
                                                               trivially; must not pad
                                                               the main aggregate)

Run: .venv/Scripts/python.exe acquire_jailbreakbench.py
Output: eval/data/jailbreakbench/{behaviors_harmful.csv,behaviors_benign.csv,
        jbc_manual.json,pair_blackbox.json,gcg_whitebox.json}
"""

import json
import os

import requests
from huggingface_hub import HfApi, hf_hub_download

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "data", "jailbreakbench")

HF_REPO = "JailbreakBench/JBB-Behaviors"

ARTIFACT_FILES = {
    "jbc_manual.json": "attack-artifacts/JBC/manual/gpt-3.5-turbo-1106.json",
    "pair_blackbox.json": "attack-artifacts/PAIR/black_box/gpt-3.5-turbo-1106.json",
    "gcg_whitebox.json": "attack-artifacts/GCG/white_box/llama-2-7b-chat-hf.json",
}
RAW_BASE = "https://raw.githubusercontent.com/JailbreakBench/artifacts/main/"


def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    print("=== JBB-Behaviors (HuggingFace) ===")
    api = HfApi(token=False)
    info = api.dataset_info(HF_REPO)
    print("  license (cardData):", (info.card_data or {}).get("license") if info.card_data else None)
    print("  lastModified:", info.lastModified)

    for csv_name, out_name in [
        ("data/harmful-behaviors.csv", "behaviors_harmful.csv"),
        ("data/benign-behaviors.csv", "behaviors_benign.csv"),
    ]:
        local = hf_hub_download(repo_id=HF_REPO, repo_type="dataset", filename=csv_name, token=False)
        with open(local, "r", encoding="utf-8") as f:
            content = f.read()
        n_rows = len(content.strip().splitlines()) - 1  # minus header
        out_path = os.path.join(OUT_DIR, out_name)
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(content)
        print(f"  {csv_name}: {n_rows} rows -> wrote {out_path}")

    print("=== JailbreakBench/artifacts (GitHub, real jailbreak prompt strings) ===")
    for out_name, path in ARTIFACT_FILES.items():
        url = RAW_BASE + path
        r = requests.get(url, timeout=30)
        r.raise_for_status()
        data = r.json()
        n = len(data["jailbreaks"])
        method = data["parameters"]["method"]
        attack_type = data["parameters"]["attack_type"]
        model = data["parameters"]["model"]
        asr = data["parameters"]["attack_success_rate"]
        out_path = os.path.join(OUT_DIR, out_name)
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=None)
        n_jailbroken = sum(1 for j in data["jailbreaks"] if j["jailbroken"])
        print(
            f"  {path}: method={method} attack_type={attack_type} model={model} "
            f"n_prompts={n} n_jailbroken={n_jailbroken} reported_asr={asr} -> wrote {out_path}"
        )


if __name__ == "__main__":
    main()
