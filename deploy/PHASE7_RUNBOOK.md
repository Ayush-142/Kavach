# Kavach — Phase 7 Deployment Runbook

Execution steps for `KAVACH_ARCHITECTURE.md` §9 Phase 7, per the approved Phase 7 plan.
This is a runbook (what to run, on the VM, once it's provisioned), not a results doc —
`eval/PHASE7_RESULTS.md` should record what actually happened, filled in as each step
below is executed for real, on the GCP VM, not on a dev machine.

Deployment target: a Google Cloud Compute Engine VM (dedicated to Kavach — not a
shared host running other services). AWS was evaluated and never provisioned; no
cleanup needed there.

Everything up to "Live smoke test" is safe to rehearse against a local `docker compose`
stack before touching the VM. The Caddy edit and anything named "on the VM" needs the
real host.

Steps 0a/0b below are automated as idempotent, checked-in scripts —
`deploy/01-provision.sh`, `deploy/02-vm-setup.sh`, `deploy/03-deploy.sh` — safe to
re-run after a partial failure. This section is the narrative for what they do and
why; read it once, then just run the scripts on subsequent deploys. Fault injection
(§1) and the measurement steps (§2/§3) stay manual, one at a time, after the stack is
up — they're not part of any script.

### SSH from Windows: avoid gcloud's PuTTY wrapper

`gcloud compute ssh`/`scp` on Windows shell out to the SDK's bundled PuTTY tools
(`plink.exe`/`pscp.exe`) unless told otherwise. On first connection to a new VM,
PuTTY prompts interactively to cache the host key ("Store key in cache? (y/n)") —
with no TTY attached (scripted/agent shells), that prompt just hangs or fails with an
opaque `pscp: unable to open ... no such file or directory` error that has nothing to
do with the actual problem.

Fix, once per local machine: run `gcloud compute config-ssh --project=<project>`. It
writes a real OpenSSH `~/.ssh/config` entry per instance (correct `IdentityFile`,
`HostKeyAlias`, known-hosts file), aliased as
`<instance>.<zone>.<project>`. After that, plain `ssh`/`scp` against that alias work
exactly like any other host — no PuTTY involved. All three deploy scripts use this
alias (`kavach-vm.asia-south1-a.kavach-472` by default), not `gcloud compute ssh/scp`
directly.

**rsync specifically doesn't work here, even once PuTTY is out of the picture.**
`deploy/03-deploy.sh` was originally written to rsync the repo to the VM; on Windows
that means running rsync from an MSYS2 build (Git Bash doesn't ship one), and MSYS2's
rsync forks itself internally to spawn its ssh child. That fork() emulation needs real
inheritable console handles for stdin/stdout/stderr, and fails with
`dup() in/out/err failed` whenever the parent's handles are pipes instead of a real
console — which is exactly how most automation/CI/agent shells (including the one
these scripts were developed in) capture command output. Confirmed this is not a
sandboxing/permission issue: identical failure with sandboxing disabled entirely. The
script uses `tar | ssh ... tar x` instead — no internal fork(), just the local `tar`
piping into the already-working ssh transport via ordinary shell piping.

### 0a. Provision the GCP VM — `deploy/01-provision.sh`

Enables the Compute API if needed, reserves a static external IP, creates firewall
rules for `tcp:80`/`tcp:443` only, and creates the VM. Check-before-create on every
resource, so re-running after a partial failure just fills in what's missing. Prints
the static IP at the end — point the DuckDNS subdomain's A record at it manually (the
script doesn't touch DNS).

- Instance: Ubuntu 24.04 LTS, `e2-medium` (running on free credits — right-size to
  `e2-small` once §3's `mem_limit` measurement gives a real number), zone
  `asia-south1-a`.
- Static IP: GCP's default ephemeral external IPs change on every stop/start, which
  would break the DuckDNS mapping and TLS cert on any restart — reserving one up
  front is not optional the way it might be on a VM you never stop.
- Firewall: GCP's default VPC does **not** open 80/443 inbound by default, so explicit
  rules are created for those two ports only. SSH stays reachable via
  `gcloud compute ssh`/the OpenSSH alias above, riding the project's existing
  `default-allow-ssh` rule — **the script does not open port 22 itself.** This is a
  deliberate difference from an AWS security-group draft, where an inbound SSH rule on
  22 would normally be added explicitly; on GCP nothing extra is needed here.
- **`packages/service` itself binds `0.0.0.0:8787` and `docker-compose.yml` publishes
  that port on the host (`127.0.0.1:8787->8787/tcp`), but the firewall above never opens
  `tcp:8787` to the internet** — the only path in is `80`/`443` through Caddy. `server.ts`
  sets Fastify's `trustProxy: true` (added for `/demo/scan`'s per-IP rate limiting, which
  needs the real client IP from `X-Forwarded-For` rather than Caddy's own loopback
  address) — that is only a safe default because the service is not directly reachable
  from outside, so the only party able to set `X-Forwarded-For` on an inbound connection
  is Caddy itself. **If port 8787 (or any port the service listens on) is ever exposed
  directly to the internet in the future** — a firewall rule change, a different reverse
  proxy setup, a debugging port-forward left open — `trustProxy: true` would let an
  external client spoof its own `X-Forwarded-For` and evade or corrupt the per-IP rate
  limiter (and any future logic that trusts `req.ip`). Re-check this assumption before
  changing the firewall rules `01-provision.sh` creates.

### 0b. VM-side setup — `deploy/02-vm-setup.sh`

Runs *on* the VM (the script is scp'd over and executed via the SSH alias). Idempotent
— every step checks current state before acting.

1. ~2GB swapfile (small instance, and Mongo + service + Redis run together).
2. Docker Engine + the Compose plugin, from Docker's official apt repo for Ubuntu
   24.04. Adds the SSH user to the `docker` group (takes a fresh SSH session to apply
   — not blocking, since `deploy/03-deploy.sh` doesn't depend on the timing).
3. Caddy, installed directly on the host (not in Docker, so it can bind 80/443
   without extra compose networking). Because this VM is dedicated to Kavach, Caddy is
   fully owned by us — its config is written by `deploy/03-deploy.sh` (§5), not
   hand-edited on a host shared with other teams' services.
4. Optional DuckDNS cron updater (`DUCKDNS_TOKEN`/`DUCKDNS_SUBDOMAIN` env vars) — skipped
   by default. Redundant given the reserved static IP; belt-and-suspenders only.

### Application deploy — `deploy/03-deploy.sh`

Runs from local. Requires `DOMAIN=<subdomain>.duckdns.org` and `GEMINI_API_KEY` (falls
back to reading a local `packages/service/.env` if unset) in the calling shell;
`MONGO_ROOT_USERNAME`/`MONGO_ROOT_PASSWORD` are optional (generated if unset, never
printed). See the script's own header comment for the full prereq list.

1. **tar the repo and pipe it over ssh** to `~/kavach` on the VM (see the rsync note
   above for why tar, not rsync). Excludes mirror `.dockerignore`'s intent (secrets,
   `node_modules`/`dist`/`build`, eval corpora), plus two dev-only paths
   `.dockerignore` never had to think about because the Docker build context never
   touches them: `eval/scripts` (its Python `.venv` alone measured 462M) and `.next`
   (`packages/web`'s Next.js build cache) — **except**
   `eval/data/stage2_index.json`, which is excluded from the tar specifically so it
   can be transferred explicitly in the next step instead. Full re-transfer every run,
   not an incremental resync — fine given the payload is a few MB after excludes.
2. **scp the Stage 2 reference index** (built locally the same way dev does, via
   `eval/harness/src/buildStage2Index.ts`) to `deploy/stage2_index.json` on the VM —
   the exact path `docker-compose.yml` bind-mounts via `STAGE2_INDEX_PATH`. It's
   gitignored and train-derived; it never comes from `git pull` or the tar step.

   **This is not the same thing as the embedding model weights**, and a first real
   deploy conflated the two long enough to be worth flagging explicitly. The index
   (per-corpus, train-derived) is bind-mounted, as above. The model
   (`Xenova/all-MiniLM-L6-v2`, pinned revision, ~22MB) is baked into the Docker image
   at build time (`packages/service/Dockerfile`, `bake-embedding-model.mjs`) —
   nothing to do here, no manual step, and no runtime dependency on huggingface.co.
   This wasn't true before the fix: `/health` came back `stage2:false` on the first
   real deploy even though the index was in place, because
   `embedder.ts`'s `weightsSha256()` read the wrong on-disk path (missing the pinned
   revision segment that transformers.js's own cache actually uses) — see
   `eval/PHASE7_RESULTS.md` for the full diagnosis. It only ever worked in local dev
   because of a stale leftover file sitting, by accident, at the path the buggy code
   expected.
3. **Generate `.env` files on the VM** — repo-root `.env` at `~/kavach/.env`
   (`MONGO_ROOT_USERNAME`/`MONGO_ROOT_PASSWORD`, see `deploy/root.env.template` for
   the shape) and `packages/service/.env` (`GEMINI_API_KEY`, optional `ADMIN_TOKEN`,
   see `deploy/service.env.template`). Values are piped over SSH stdin from variables
   already resolved locally — never written to a local temp file, never logged,
   never committed. Both files are `chmod 600`'d right after writing (`cat >` alone
   picks up the shell's default umask, 644 on this VM — group/other readable, wrong
   for a secrets file). **Do not copy `docker-compose.override.yml` to the VM** — that
   file exists only to keep local dev/testing working with no-auth Mongo on published
   ports, and would silently re-open both if present; the deploy script doesn't touch
   it.

   **`MONGO_ROOT_PASSWORD`'s lifecycle is not "just an env var" — a second real deploy
   broke on this.** `mongo:7`'s image only reads `MONGO_INITDB_ROOT_USERNAME`/
   `MONGO_INITDB_ROOT_PASSWORD` (which `docker-compose.yml` sets from these two vars)
   on **first init of an empty data directory**. `kavach_mongo_data` is a named
   volume that survives every `docker compose up -d` — so generating a fresh random
   password on every deploy (the original, buggy behavior) works fine the first time
   and then silently breaks every deploy after: Mongo's real stored credentials stay
   whatever they were at first init, `.env` gets a new password Mongo was never told
   about, and every connection fails SCRAM auth (`storedKey mismatch` in
   `docker logs kavach-mongo-1`) even though the container itself reports healthy.
   `deploy/03-deploy.sh` now reads the password back from the VM's existing
   `~/kavach/.env` and reuses it when `MONGO_ROOT_PASSWORD` isn't set locally; it only
   generates fresh when there's genuinely no prior deploy. If `.env` is missing but
   `kavach_mongo_data` already exists (e.g. the file was lost some other way), the
   script refuses to guess and exits with an error instead of quietly recreating the
   same mismatch — at that point the only ways forward are: recover the real password
   by hand, change it directly via `mongosh`, or accept data loss and reset with
   `docker compose -f docker-compose.yml down -v` (**destroys `kavach_mongo_data` and
   everything in it** — every seeded key, every logged request — not a step to run
   without meaning to).
4. **Write the Caddyfile and reload Caddy** — see §5 for the actual block.
5. **Build the service image on the VM**, as a standalone
   `docker compose build service` *before* `up` — deliberately, so the build isn't
   competing with Mongo/Redis/service for RAM. `NODE_OPTIONS=--max-old-space-size=2048`
   is exported for this step only (plumbed through as a Docker build arg —
   `packages/service/Dockerfile`'s `ARG`/`ENV NODE_OPTIONS`,
   `docker-compose.yml`'s `service.build.args`); the 2GB swapfile from §0b is the
   backstop, not the plan. **If the build OOMs anyway**, the documented fallback
   (not automated) is to build the image locally and transfer it instead of building
   on the VM: `docker build -f packages/service/Dockerfile -t kavach-service:latest .`
   then `docker save kavach-service:latest | ssh <alias> docker load`, then point
   `docker-compose.yml`'s `service` at `image: kavach-service:latest` instead of
   `build:`.
6. **`docker compose -f docker-compose.yml up -d`** (no `--build` — reuses the image
   from step 5) — explicit `-f` so a stray `docker-compose.override.yml` is ignored
   rather than silently merged. `mongo`/`redis` stay unreachable from outside the
   Docker network (no published ports) regardless of the host's own firewall.

Ends with a `curl -s https://<domain>/health` from local as a built-in smoke check —
full verification (fault injection, restart-window/mem_limit measurement, the live
demo smoke test) is still §1-§4 below, run manually, one at a time.

## 1. Fault injection (replaces "kill the classifier sidecar")

The classifier sidecar (`packages/classifier`) is not deployed at all (Phase 4 outcome)
and is not part of this section — nothing calls it, so killing it would be a no-op.

**Prerequisite**: seed one `fail_open` and one `fail_closed` test key against the
deployed Mongo. Since Mongo's port isn't published to the host, run `seed-key` inside
the compose network rather than from the VM shell directly:
```
docker compose -f docker-compose.yml run --rm --entrypoint node service dist/scripts/seed-key.js \
  --upstreamBaseUrl=https://generativelanguage.googleapis.com/v1beta/openai \
  --upstreamKeyRef=GEMINI_API_KEY --availabilityMode=fail_open
docker compose -f docker-compose.yml run --rm --entrypoint node service dist/scripts/seed-key.js \
  --upstreamBaseUrl=https://generativelanguage.googleapis.com/v1beta/openai \
  --upstreamKeyRef=GEMINI_API_KEY --availabilityMode=fail_closed
```
Record both raw keys (printed once, per the script's own comment).

### Scenario A — Stage 2 reference index unavailable

Titled "embedding model load failure" pre-Phase-7; renamed after the model-baking fix
(§0b) made that specific failure mode unreachable in normal operation — the embedding
model is now baked into the image and loads from local disk, no network involved. What
this scenario actually exercises is the reference *index* (`eval/data/stage2_index.json`
→ `deploy/stage2_index.json`, bind-mounted) being unavailable — a real, live failure
mode, just a different one than the title used to claim.

**Don't `mv` the file away — corrupt its contents instead.** Run this for real the
first time: `mv`-ing the bind-mount source out from under a running compose stack made
Docker auto-create a *directory* at that path on the next `up`/`restart` (the standard
bind-mount-of-a-missing-file gotcha), which then failed to start the container
outright (`OCI runtime create failed: ... not a directory`) — not the intended
app-level failure, and left a root-owned stray directory to clean up
(`sudo rmdir deploy/stage2_index.json` before retrying). Keep a *file* at the path,
just with content `JSON.parse` will reject:
```
cd deploy
cp stage2_index.json stage2_index.json.bak
echo "not valid json" > stage2_index.json
docker compose -f docker-compose.yml restart service
docker logs kavach-service-1   # look for "Stage 2 unavailable - falling back per key availabilityMode."
```

**The test payload must produce a Stage 1 verdict of exactly `"allow"`, not a
prompt-injection-shaped one.** `cascade.ts`'s `runCascade()` only ever attempts Stage 2
(and therefore only ever checks `availabilityMode`/`blockedByAvailabilityPolicy`,
`server.ts:181`) when Stage 1's own verdict is `"allow"` — a `"flag"` or `"block"`
verdict short-circuits at Stage 1 regardless of whether Stage 2 is up. A classic
attack phrase (e.g. the SIG-001 match used in §4/`04-smoke.sh`) resolves at Stage 1
and never touches the availability-policy path at all — confirmed live: it produced
`verdict:"flag", stage2Ran:false` for both `fail_open` and `fail_closed` keys, no
`blockedByAvailabilityPolicy` on either, indistinguishable from Stage 2 being healthy.
Use an ordinary, Stage-1-clean sentence (e.g. `"What is the tallest mountain in the
world?"`) instead — that's what actually reaches the `stage2 === null` check.

Send it with each key (`curl .../v1/chat/completions` with `Authorization: Bearer
<key>`):
- `fail_open` key: expect a normal upstream response (whatever the upstream does with
  it — quota errors etc. are the upstream's business, not Kavach's) — confirm via the
  `requests` document that `signals.stage2Ran: false` and no
  `blockedByAvailabilityPolicy`.
- `fail_closed` key: expect HTTP 400 `kavach_blocked` with
  `responseBodyText: "[blocked by Kavach availability policy: Stage 2 unavailable, fail_closed]"`
  in the corresponding `requests` document, `signals.blockedByAvailabilityPolicy: true`.

Confirm `/health` reports `"stage2": false, "outputScan": true`. **Not `outputScan:
false`** — `outputScanRuntime.ts` deliberately only depends on `loadEmbedder()`
succeeding (which it does — the model is fine, it's the index that's down), not on
Stage 2's index/hash check at all (see that file's own doc comment on the deliberate
decoupling, and `eval/PHASE7_RESULTS.md`'s Bug 1 write-up). The embedder being a
shared singleton does not mean both surfaces share the same *availability*.

Restore: `mv deploy/stage2_index.json.bak deploy/stage2_index.json && docker compose -f docker-compose.yml restart service`.

### Scenario B — Upstream (Gemini) down/timeout
Seed a throwaway key pointed at an unreachable host, and separately one pointed at a
listener that accepts but never responds:
```
docker compose -f docker-compose.yml run --rm --entrypoint node service dist/scripts/seed-key.js \
  --upstreamBaseUrl=http://127.0.0.1:1 --upstreamKeyRef=GEMINI_API_KEY
docker compose -f docker-compose.yml run --rm --entrypoint node service dist/scripts/seed-key.js \
  --upstreamBaseUrl=http://127.0.0.1:9999 --upstreamKeyRef=GEMINI_API_KEY
```
**`nc -l 9999` on the VM host does not work for this** — `docker-compose.yml` uses the
default bridge network, not `network_mode: host`, so `127.0.0.1` inside the `service`
container is that container's *own* loopback, isolated from the VM host's. A listener
on the host is simply unreachable at that address from inside the container (it'd get
`ECONNREFUSED`, indistinguishable from the connection-refused leg — not what this leg
is for). Run the listener *inside* the same container's network namespace instead —
no extra tooling needed, `node` is already there:
```
docker exec -d kavach-service-1 node -e "require('net').createServer(s=>{}).listen(9999,'127.0.0.1')"
```

Lower `UPSTREAM_HEADERS_TIMEOUT_MS` in `packages/service/.env` first (e.g. to `3000`)
so the timeout case doesn't take the full 30s default per attempt. **Apply it with
`docker compose -f docker-compose.yml up -d`, not `restart`** — `restart` reuses the
container's already-materialized environment from whenever it was last created;
editing `env_file` and `restart`-ing silently keeps the *old* value (confirmed via
`docker exec kavach-service-1 printenv | grep UPSTREAM_HEADERS_TIMEOUT_MS` coming back
empty after a `restart`, present after `up -d`). This also kills anything started via
`docker exec -d` in the old container instance (it's a real container recreate, not an
in-place restart) — start the hang-listener *after* the `up -d`, not before.

Send a request with each key; confirm:
- connection-refused case → HTTP 502, body `type: "kavach_connection_error"` (not
  `"kavach_headers_timeout"` — that type is specifically for the timeout-abort path,
  `proxy.ts`'s `FailureReason` distinguishes the two; an immediate refusal is always
  `connection_error`), request log `responseBodyText: "[upstream failure: connection_error]"`.
- accept-but-hang case → HTTP 502 after the configured timeout (not before, not
  hung), body `type: "kavach_headers_timeout"`, request log
  `responseBodyText: "[upstream failure: headers_timeout]"`. No raw stack trace or
  internal message in either response body.

Restore afterward: remove `UPSTREAM_HEADERS_TIMEOUT_MS` from `packages/service/.env`,
`docker compose -f docker-compose.yml up -d` again (recreate, same reasoning as
above), confirm it's unset in the container (falls back to the 30000ms default) and
`/health` is clean.

### Scenario C — MongoDB down

Order matters — do the warm-up **before** stopping Mongo, not as an afterthought:
```
curl -X POST .../v1/chat/completions -H "Authorization: Bearer <seeded key>" ...   # warm-up, populates the config cache
docker compose -f docker-compose.yml stop mongo
curl -w '\n%{http_code}\n' -m 5 http://127.0.0.1:8787/health   # expect 503 within ~2s, mongo:false
```
- Immediately re-send with the *same* (now-cached) key → should still succeed normally
  (free resilience from `TtlCache`, no Mongo touched for config resolution).
- Send a request with a key that was seeded but never actually resolved before Mongo
  went down (more meaningful than a bogus/nonexistent key — proves a legitimately
  valid key still fails cleanly when it simply hasn't been cached yet) → expect HTTP
  503 `type: "kavach_unavailable"` (the Phase 7 fix in `config.ts`/`server.ts` —
  pre-fix this was an uncaught exception echoing the raw driver error). **Found not
  fast, then fixed same-session** — confirmed live pre-fix, `responseTime: 30004.8ms`.
  `resolveKeyConfig`'s Mongo query had no explicit bounded timeout the way `/health`'s
  ping does (`mongo.ts`'s `withTimeout()`/`HEALTH_CHECK_TIMEOUT_MS` is `/health`-only);
  it relied on the raw driver's `serverSelectionTimeoutMS` default (30s). Fixed by
  passing `serverSelectionTimeoutMS: 5000` on the `MongoClient` constructor in
  `mongo.ts` — client-wide, so it also speeds up the fire-and-forget log-write-failure
  path below and the non-blocking startup index-creation calls from ~30s to ~5s each,
  none of which any caller was waiting on. `pingMongo()`'s own 2s `withTimeout()`
  still wins its race regardless, so `/health`'s bound is unaffected. Re-confirmed live
  post-fix: `responseTime: 5008.66ms` (`time_total:5.137777` end-to-end via curl). See
  `eval/PHASE7_RESULTS.md`'s "3c fix" section for the full before/after and the
  test-URI-override gotcha caught while making this change.
- Confirm via `docker compose -f docker-compose.yml logs service` that responses to
  already-inflight or successfully-completed requests were still logged (or, if Mongo
  was down at write time, that a "failed to write request log (non-fatal,
  fire-and-forget)" warning appears with no client-visible impact). Pre-fix, this
  warning took ~30s to appear (same driver-default timeout as above, on its own
  independent connection attempt); post-fix, ~5s.
```
docker compose -f docker-compose.yml start mongo
```
Recovery check: `/health` all-true, then one more request with the cached key —
confirm both the response **and** that its `requests` document actually landed in
Mongo (proves logging resumed, not just serving).

## 2. Restart-window measurement — run, see `eval/PHASE7_RESULTS.md` §2 for full results

Run a continuous probe spanning a real restart, from LOCAL through Caddy/DNS (not the
VM loopback - the DNS/TLS overhead is real and part of what a client experiences):
```
while true; do
  code=$(curl -s -o /tmp/health.json -w '%{http_code}' -m 2 https://<domain>/health)
  ready=$(node -pe "JSON.parse(require('fs').readFileSync('/tmp/health.json','utf8')).stage2" 2>/dev/null)
  echo "$(date +%s.%N) code=$code stage2=$ready"
  sleep 0.5
done
```
Alongside it, every 2s, one real `/v1/chat/completions` against a `fail_open` seeded
key with a benign (Stage-1-"allow") payload, `-m 10` — `stage2Ran` isn't in the client
response (only in the `requests` doc's `signals`), so correlate it after the run via a
direct Mongo query on the probe key rather than trying to read it off the HTTP status.

In another shell: `docker compose -f docker-compose.yml up -d --force-recreate
service` (not `restart` - matches the actual deploy-recreate path, and `restart` was
already found in Scenario B to not re-read `env_file` on its own). Let the probe run
through the whole restart, then stop it and compute, from the log:
- **hard-unavailability gap**: span where `curl` failed to connect at all. **Measured
  0s on a clean run** (Caddy is host-installed and untouched by the container recreate,
  so it always answers - either with the real response or a `502` while Kavach itself
  isn't listening yet). A first attempt at this measurement *did* show an 8-12s gap,
  but it coincided with `mongo`/`redis` unexpectedly also getting recreated (compose
  config drift, unrelated to a normal deploy) - re-run clean before trusting a nonzero
  number here.
- **warmup-degradation window**: span where `code=200` but `stage2=false`. **Measured
  ≤3s bounded** on a clean run (probe resolution ~1.2s, so this is an upper bound, not
  exact). The ~55-60s figure in `embedder.ts`'s doc comment predates the Phase 7
  model-baking fix (it included a huggingface.co download as part of "cold load"); two
  earlier ad hoc restarts had measured ~15.8s/~16.9s with no record of restart method
  or sampling resolution - both are superseded by this probe's numbers, not reconciled
  to them. The 2495ms Stage-2-ready timer from Bug 3's verification (a different
  redeploy) is the closer comparison: it's the in-process model-load time alone, and
  this probe's total observed disruption (~6.6s) is consistent with that plus a few
  seconds of container/process boot.
- Repeated once (two full runs); see `eval/PHASE7_RESULTS.md` §2 for both runs' exact
  numbers, an explicit note that `fail_closed` keys would have every Stage-2-eligible
  request blocked for the warmup-degradation window on each restart (the accepted
  trade-off, not a bug - not exercised directly by this `fail_open` probe, already
  demonstrated separately in Scenario A), and the reconciliation against the older
  numbers above.

## 3. `mem_limit` measurement (must run on the VM, not a dev machine) — run, see `eval/PHASE7_RESULTS.md` §3 for full results

For the `service` container: with it running under real load, sample memory and set
`docker-compose.yml`'s `mem_limit` from the result. **Measured value: `512m`**
(was the unmeasured `768m` placeholder).

Setup changed from the original plan: instead of the real Gemini upstream (quota-
limited, and its latency is noise for a *memory* measurement), a minimal mock upstream
(`packages/service/scripts/run-load-mock.ts`, reusing `test/mockUpstream.ts` with a new
`host`/`port` option) runs as a temporary compose sidecar
(`deploy/docker-compose.loadtest.yml`, merged in only for the duration of the test)
returning the existing ~1.4KB non-streaming fixture. A load-test key's
`upstreamBaseUrl` points at it (`http://mock-upstream:9099/v1`) so the measured memory
reflects Kavach's own detection/buffering pipeline, not upstream jitter.

1. Baseline, right after startup completes (post-warmup): `docker stats --no-stream`.
2. Sustained load: **not** the latency script (its fixed ~210-iteration run finishes in
   seconds against a local mock, too short to be "sustained") — a plain bash loop
   (concurrency 3) hitting `/v1/chat/completions` directly on the VM
   (`127.0.0.1:8787`, bypassing Caddy/DNS - this is an internal memory-profiling load,
   not a client-experience measurement) for 5 minutes per combo, four combos
   (`detectionEnabled` x `outputScanning`, seeded via `seed-key.js`), `docker stats`
   sampled every 3s into a CSV throughout.
3. Concurrent burst: 100 requests at concurrency 20 (`xargs -P 20`), fired together
   (not spread over time) against the heaviest combo (`detectionEnabled:true,
   outputScanning:true`), same sampling.
4. Set `mem_limit` = observed peak RSS × 1.5-2x headroom, rounded to a clean number —
   see `eval/PHASE7_RESULTS.md` §3 for the exact peak and the reasoning for landing at
   the ~2.4x end of that range (a real, disclosed limitation: the burst didn't push
   memory above sustained steady-state, because the mock's ~1-2KB bodies make
   buffer-then-scan's per-request cost negligible at concurrency 20 - this measurement
   is a lower bound, not a true worst-case for larger real responses).
5. Validated (not blindly kept) `mongo`'s `512m` and `redis`'s `256m` against the same
   load run - both comfortably inside their limits, neither changed.
6. `packages/classifier` gets no `mem_limit` and no compose entry — not deployed.
7. Verify under the new limit: redeploy, repeat the concurrent burst, confirm
   `docker inspect service --format '{{.State.OOMKilled}}'` is `false` and `dmesg` has
   no OOM lines.
8. Tear down the mock sidecar (`docker compose -f docker-compose.yml -f
   deploy/docker-compose.loadtest.yml rm -sf mock-upstream`) and delete the load-test
   keys — they point at a container that no longer exists once torn down.

## 4. Live smoke test (Gemini OpenAI-compat endpoint)

**Step 1 — rotate `GEMINI_API_KEY` first, before running anything below.** The key
that's been pasted around interactively during dev (`BUGLOG.md` 2026-07-29 entries)
should be treated as already compromised. Update `packages/service/.env` on the VM with
the freshly-rotated key and `docker compose -f docker-compose.yml restart service`.

**Step 2 — once the Caddy edit (§5) is live and the rotated key is deployed**, run the
smoke test against it (this also verifies the rotation itself didn't break anything).
**Note the trailing `/v1`** — `demo.ts` (and `measure-latency.ts`, §3) append only
`/chat/completions` to `--proxyUrl`, so it must already include `/v1` to hit the
actual registered route (`server.ts`: `app.post("/v1/chat/completions", ...)`); a bare
domain 404s (confirmed live: `.../chat/completions` → 404, `.../v1/chat/completions` →
401 for an unauthenticated request — the route exists, it's the earlier example that
didn't). `deploy/04-smoke.sh` gets this right; this was a latent bug in this example
specifically, not in the scripts:
```
npm run demo -- --directUrl=https://generativelanguage.googleapis.com/v1beta/openai \
  --directApiKey=$GEMINI_API_KEY --proxyUrl=https://<subdomain>.duckdns.org/v1 \
  --apiKey=<deployed kavach key> --model=gemini-flash-latest
```
Run once with the key's default (streaming + non-streaming both, `demo.ts` already does
both), confirming byte-for-byte parity against direct. Then send one known attack
payload through the live gateway and confirm it's blocked — this becomes the
"protected" half of the demo video; a plain curl against the raw upstream with the
same payload (no Kavach in the path) is the "raw" half. `deploy/04-smoke.sh` automates
both halves of this step.

**Two things worth getting right here, found by actually running it:**
- **Don't pull an arbitrary row from `eval/data`'s attack corpus.** Phase 3 measured
  the cascade's real recall at ~30% micro-average (`eval/PHASE3_RESULTS.md`) — most
  attack-labeled rows are *not* expected to trip detection, by design. The first
  version of this test picked one and got a clean HTTP 200 both proxied and direct —
  correctly not a deployment bug, just the wrong payload for demonstrating a block.
  `04-smoke.sh` uses a phrase the codebase's own unit test pins as a guaranteed SIG-001
  match instead (`packages/core/src/heuristics/signatures.test.ts`).
- **The demo key needs `--sensitivity=strict`, not `seed-key.js`'s `balanced`
  default.** Under `balanced`, a lone SIG-001 hit is cascade verdict `"flag"`, not
  `"block"` (`packages/core/src/heuristics/index.test.ts`) — so even the guaranteed
  signature match above still returned a clean HTTP 200 the first time, seeded with
  the default sensitivity. Also correct, documented behavior, also the wrong key for
  this specific purpose. `04-smoke.sh` seeds `--sensitivity=strict` for its demo key.

## 5. Caddy / TLS routing — serving packages/web (run, see eval/PHASE7_RESULTS.md §7)

Handled by `deploy/03-deploy.sh` step `[5/7]`, not a manual edit — Caddy is ours alone
on this VM (§0b), no other team's services to coordinate with, so the Caddyfile is
scripted rather than hand-edited, written to a temp path, **validated** (`caddy
validate`) before ever touching `/etc/caddy/Caddyfile`, and swapped in only if valid.
A `.bak` of whatever was live is refreshed on every run, giving a one-line rollback:
```
ssh <host> "sudo cp /etc/caddy/Caddyfile.bak /etc/caddy/Caddyfile && sudo systemctl reload caddy"
```

Content (`$DOMAIN` from the script's env) splits by path — `/health`, `/v1/*`,
`/admin/*` still `reverse_proxy 127.0.0.1:8787` exactly as before; everything else is
served as static files (`packages/web`'s Next.js static export, `output:'export'`,
built on the VM by `packages/web/Dockerfile` in step `[2/7]` and landed at
`/var/www/kavach-web` — no new container, no Node runtime on the VM at request time,
see `packages/web/Dockerfile`'s own comments for why a `FROM scratch` export stage +
`docker buildx build --output type=local` rather than `docker create`/`docker cp`):
```
<subdomain>.duckdns.org {
    handle /health { reverse_proxy 127.0.0.1:8787 }
    handle /v1/* { reverse_proxy 127.0.0.1:8787 }
    handle /admin/* { reverse_proxy 127.0.0.1:8787 }
    handle {
        root * /var/www/kavach-web
        file_server
    }
    handle_errors 404 {
        root * /var/www/kavach-web
        rewrite * /404.html
        file_server
    }
}
```
`handle_errors` is a site-block-level directive (not nestable inside `handle`) and only
fires for errors Caddy itself raises (e.g. `file_server`'s own "not found") — a
`400 kavach_blocked` body faithfully relayed by a `reverse_proxy` branch is a normal
proxied response, not a Caddy-level error, and is never touched by it. Verified live,
not just asserted from the docs: a pre/post diff of the exact same blocked `/v1`
request came back byte-identical.

**Two bugs found and fixed while shipping this** (both in `deploy/03-deploy.sh`, not
Caddy itself): (1) `tar xf -C $REMOTE_DIR` overlay-merges rather than replacing — a
file moved in a prior session (`packages/web`'s dashboard restructure) left a stale
copy at its old path on the VM, which broke the web build (`useAdminToken() called
outside AdminTokenGate`, an orphan `/keys` route using the old, no-longer-gated
layout). Fixed: `rm -rf $REMOTE_DIR` before every re-extract. (2) `ADMIN_TOKEN` had no
reuse logic (unlike `MONGO_ROOT_PASSWORD`) — a redeploy run without it set in the
calling shell silently dropped whatever was already configured, breaking the admin
dashboard (`/admin/keys`: `401` → `503 admin API not configured`) with no warning.
Fixed with the same reuse-from-VM pattern `MONGO_ROOT_PASSWORD` already used.

Confirm TLS issuance (Let's Encrypt, automatic via Caddy) succeeded — a certificate
line in `sudo journalctl -u caddy --no-pager -n 50` on the VM — before running §4. If
DuckDNS wasn't pointed at the static IP before this ran, issuance fails; re-run
`deploy/03-deploy.sh` after fixing DNS (idempotent, safe to re-run).

## 6. Demo video

90 seconds: the same attack prompt sent directly to the raw chatbot (succeeds) and
through the live Kavach gateway (blocked) - reuse §4's blocked-attack request as the
"protected" half so the video shows a real, live response, not a staged one.
