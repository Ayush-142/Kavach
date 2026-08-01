# deploy/

Host-side deployment artifacts for the Azure VM. Nothing in this directory (other than
this file) is committed - see the entries below.

- `stage2_index.json` — **not committed**. The built Stage 2 reference index
  (train-derived, gitignored per `eval/data/`), placed here manually on the VM and
  bind-mounted into the `service` container via `docker-compose.yml`'s
  `STAGE2_INDEX_PATH` mapping. Build it with `eval/harness/src/buildStage2Index.ts`
  (same as local dev) and copy the output here.
- `.env` (repo root, not this directory) — **not committed**. Holds
  `MONGO_ROOT_USERNAME`/`MONGO_ROOT_PASSWORD` for `docker-compose.yml`'s `${...}`
  substitution.

Provisioning, VM setup, build/deploy, and smoke test are automated in
`01-provision.sh` through `04-smoke.sh` — run in order.
