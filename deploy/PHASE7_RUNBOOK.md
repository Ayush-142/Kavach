# Kavach — Phase 7 Deployment Runbook

Execution steps for `KAVACH_ARCHITECTURE.md` §9 Phase 7, per the approved Phase 7 plan.
This is a runbook (what to run, on the VM, once it's provisioned), not a results doc —
`eval/PHASE7_RESULTS.md` should record what actually happened, filled in as each step
below is executed for real, on the Azure VM, not on a dev machine.

Everything up to "Live smoke test" is safe to rehearse against a local `docker compose`
stack before touching the VM. The Caddy edit and anything named "on the VM" needs the
real shared host.

## 0. One-time VM setup

1. Clone the repo onto the VM. `docker-compose.yml` alone is the production config
   (Mongo auth required, mongo/redis ports not published); **do not copy
   `docker-compose.override.yml` to the VM** — that file exists only to keep local
   dev/testing working with no-auth Mongo on published ports, and would silently
   re-open both if present.
2. Create a repo-root `.env` (gitignored) on the VM with:
   ```
   MONGO_ROOT_USERNAME=<pick a value>
   MONGO_ROOT_PASSWORD=<pick a strong value>
   ```
   `docker-compose.yml` substitutes these into both the `mongo` service and the
   `service` container's `MONGO_URI`.
3. Create `packages/service/.env` (gitignored) on the VM with the real upstream
   credential(s) referenced by seeded keys' `upstreamKeyRef` (e.g. `GEMINI_API_KEY`)
   plus any `ENV`-overridable settings from `env.ts` you want non-default. This file is
   passed to the `service` container via `env_file` — never baked into the image (see
   `packages/service/Dockerfile`'s final comment and `.dockerignore`).
4. Build the Stage 2 reference index the same way local dev does
   (`eval/harness/src/buildStage2Index.ts`) and place the output at
   `deploy/stage2_index.json` on the VM — bind-mounted into the container via
   `STAGE2_INDEX_PATH` (`docker-compose.yml`). It is gitignored and train-derived; it
   does not come from `git pull`.
5. `docker compose -f docker-compose.yml up -d --build` — explicit `-f` so a stray
   `docker-compose.override.yml`, if one ever ends up on the VM by mistake, is ignored
   rather than silently merged.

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

### Scenario A — Stage 2 embedding model load failure
```
mv deploy/stage2_index.json deploy/stage2_index.json.bak
docker compose -f docker-compose.yml restart service
# tail logs for "Stage 2 unavailable - falling back per key availabilityMode."
docker compose -f docker-compose.yml logs -f service
```
Send one prompt-injection-shaped request with each key (`curl .../v1/chat/completions`
with `Authorization: Bearer <key>`):
- `fail_open` key: expect a normal upstream response (or a Stage-1 block, if the payload
  trips Stage 1) — confirm via logs that `signals.stage2Ran: false` and no
  `blockedByAvailabilityPolicy`.
- `fail_closed` key: expect HTTP 400 `kavach_blocked` with
  `responseBodyText: "[blocked by Kavach availability policy: Stage 2 unavailable, fail_closed]"`
  in the corresponding `requests` document.

Also confirm `/health` reports `"stage2": false, "outputScan": false` (same embedder
singleton, so this scenario covers both surfaces - see `server.ts`).

Restore: `mv deploy/stage2_index.json.bak deploy/stage2_index.json && docker compose -f docker-compose.yml restart service`.

### Scenario B — Upstream (Gemini) down/timeout
Seed a throwaway key pointed at an unreachable host, and separately one pointed at a
listener that accepts but never responds (`nc -l 9999` on the VM works for this):
```
docker compose -f docker-compose.yml run --rm --entrypoint node service dist/scripts/seed-key.js \
  --upstreamBaseUrl=http://127.0.0.1:1 --upstreamKeyRef=GEMINI_API_KEY
docker compose -f docker-compose.yml run --rm --entrypoint node service dist/scripts/seed-key.js \
  --upstreamBaseUrl=http://127.0.0.1:9999 --upstreamKeyRef=GEMINI_API_KEY
```
Optionally lower `UPSTREAM_HEADERS_TIMEOUT_MS` in `packages/service/.env` to a few
seconds first so the timeout case doesn't take the full 30s default per attempt.
Send a request with each key; confirm:
- connection-refused case → HTTP 502, body `type: "kavach_headers_timeout"` or
  `"kavach_connection_error"`, request log `responseBodyText: "[upstream failure: connection_error]"`.
- accept-but-hang case → HTTP 502 after the configured timeout, `"kavach_headers_timeout"`,
  no hang, no raw stack trace in the response body.

### Scenario C — MongoDB down
```
docker compose -f docker-compose.yml stop mongo
curl -w '\n%{http_code}\n' -m 5 http://127.0.0.1:8787/health   # expect 503 within ~2s, mongo:false
```
- Immediately re-send a request with an already-used key (still within the 60s config
  cache TTL) → should still succeed normally (free resilience from `TtlCache`).
- Wait out the TTL (or use a key never resolved before) and send again → expect HTTP 503
  `type: "kavach_unavailable"` (the Phase 7 fix in `config.ts`/`server.ts` — pre-fix this
  was an uncaught exception echoing the raw driver error).
- Confirm via `docker compose -f docker-compose.yml logs service` that responses to
  already-inflight or successfully-completed requests were still logged (or, if Mongo
  was down at write time, that a "failed to write request log (non-fatal,
  fire-and-forget)" warning appears with no client-visible impact).
```
docker compose -f docker-compose.yml start mongo
```

## 2. Restart-window measurement

Run a continuous probe spanning a real restart, from a machine that can reach the VM's
published `8787` (or through Caddy once wired):
```
while true; do
  code=$(curl -s -o /tmp/health.json -w '%{http_code}' -m 2 http://127.0.0.1:8787/health)
  ready=$(node -pe "JSON.parse(require('fs').readFileSync('/tmp/health.json','utf8')).stage2" 2>/dev/null)
  echo "$(date +%s.%N) code=$code stage2=$ready"
  sleep 0.5
done
```
In another shell: `docker compose -f docker-compose.yml restart service`. Let the probe
run through the whole restart, then stop it and compute, from the log:
- **hard-unavailability gap**: span where `curl` failed to connect at all (process-boot
  gap) — report the measured duration, do not assert it's zero.
- **warmup-degradation window**: span where `code=200` but `stage2=false` (~55-60s
  expected) — report the measured duration.
- Repeat once more; both numbers go in `eval/PHASE7_RESULTS.md`, along with an explicit
  note that `fail_closed` keys had every Stage-2-eligible request blocked for the full
  warmup-degradation window on each restart (the accepted trade-off, not a bug).

## 3. `mem_limit` measurement (must run on the VM, not a dev machine)

For the `service` container: with it running under real load, sample memory and set
`docker-compose.yml`'s `mem_limit` (currently a placeholder, `768m`, explicitly marked
as not measured) from the result.

1. Baseline, right after startup completes (post-warmup): `docker stats --no-stream service`.
2. Sustained load, reusing the existing latency script unmodified, run from the VM or a
   machine with the deployed key:
   ```
   npm run measure-latency -- --directUrl=https://generativelanguage.googleapis.com/v1beta/openai \
     --proxyUrl=http://127.0.0.1:8787 --apiKey=<deployed kavach key> --model=gemini-flash-latest --streaming=false
   ```
   Run it four times (Stage-1-only vs Stage-1+2 keys × outputScanning on/off keys),
   sampling `docker stats service` every few seconds throughout each run into a log.
3. Concurrent burst (buffer-then-scan holds full response bodies per in-flight request -
   steady-state sampling alone would miss this): fire N concurrent requests against an
   `outputScanning: true` key (e.g. `xargs -P 20` over N curl invocations) while sampling
   `docker stats` continuously.
4. Set `mem_limit` = observed peak RSS × 1.5-2x headroom, rounded to a clean number.
   Record the raw peak, the date, and the test description as a comment next to the
   value in `docker-compose.yml` — replacing the current placeholder comment, not
   just the number.
5. Validate (don't blindly keep) `mongo`'s existing `512m` and `redis`'s `256m` the same
   way, using `docker stats` during the same load run.
6. `packages/classifier` gets no `mem_limit` and no compose entry — not deployed.

## 4. Live smoke test (Gemini OpenAI-compat endpoint)

**Step 1 — rotate `GEMINI_API_KEY` first, before running anything below.** The key
that's been pasted around interactively during dev (`BUGLOG.md` 2026-07-29 entries)
should be treated as already compromised. Update `packages/service/.env` on the VM with
the freshly-rotated key and `docker compose -f docker-compose.yml restart service`.

**Step 2 — once the Caddy edit (§5) is live and the rotated key is deployed**, run the
smoke test against it (this also verifies the rotation itself didn't break anything):
```
npm run demo -- --directUrl=https://generativelanguage.googleapis.com/v1beta/openai \
  --directApiKey=$GEMINI_API_KEY --proxyUrl=https://<subdomain>.duckdns.org \
  --apiKey=<deployed kavach key> --model=gemini-flash-latest
```
Run once with the key's default (streaming + non-streaming both, `demo.ts` already does
both), confirming byte-for-byte parity against direct. Then send one known attack
payload from `eval/data` through the live gateway with the same key and confirm it's
blocked — this becomes the "protected" half of the demo video; a plain curl against the
raw upstream with the same payload (no Kavach in the path) is the "raw" half.

## 5. Caddy / TLS routing

The shared Caddyfile is external to this repo and serves other services on the same
VM — **do this step together, on the VM, not scripted blind.** Add a block routing the
new DuckDNS subdomain to the service's published port:
```
<subdomain>.duckdns.org {
    reverse_proxy 127.0.0.1:8787
}
```
Reload Caddy (`caddy reload` or the VM's existing service-manager equivalent) and
confirm TLS issuance succeeds before running §4.

## 6. Demo video

90 seconds: the same attack prompt sent directly to the raw chatbot (succeeds) and
through the live Kavach gateway (blocked) - reuse §4's blocked-attack request as the
"protected" half so the video shows a real, live response, not a staged one.
