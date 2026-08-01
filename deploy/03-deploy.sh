#!/usr/bin/env bash
# Kavach Phase 7 — build & deploy (deploy/PHASE7_RUNBOOK.md §0b/§4/§5).
#
# Runs from LOCAL. Syncs the repo to the VM, builds the service image ON the VM
# (memory-capped, before any containers are up), generates .env files on the VM from
# locally-sourced secrets (never committed, never echoed - see deploy/root.env.template
# and deploy/service.env.template for the shape), writes the Caddyfile, and brings the
# stack up. Idempotent - safe to re-run.
#
# Why remote build instead of `docker save | ssh ... docker load`: avoids shipping a
# multi-hundred-MB tarball over the link, avoids local/remote image mismatches, and
# keeps the VM's own Docker build cache warm for later re-deploys. The tradeoff is the
# VM's own RAM has to survive the build - see NODE_OPTIONS below and the plan-B note
# if it OOMs anyway.
#
# Repo transfer is tar+ssh, not rsync, despite rsync being the initial plan: MSYS2's
# rsync (Git Bash doesn't ship one) forks itself internally to spawn its ssh child,
# and that fork() emulation needs real inheritable console handles for
# stdin/stdout/stderr - it fails with "dup() in/out/err failed" whenever the parent's
# handles are pipes rather than a real console, which is exactly how this script's
# invoking shell (and most automation/CI shells) capture output. Confirmed this is
# not a sandbox/permission issue - same failure with sandboxing disabled entirely.
# tar+ssh has no such internal fork(): the local `tar` process pipes straight into the
# already-working ssh transport via normal shell piping. Costs full re-transfer each
# run instead of rsync's incremental resync, which is fine given the payload is a few
# MB after excludes.
#
# Windows note: uses the OpenSSH alias from `gcloud compute config-ssh`, NOT
# `gcloud compute scp/ssh` directly. On Windows, gcloud shells out to PuTTY's
# pscp/plink, which prompt interactively ("Store key in cache?") to accept the
# host key on first connection - with no TTY (e.g. run from an agent/CI shell)
# that prompt just hangs/fails with no useful error. Run
# `gcloud compute config-ssh --project=<project>` once (writes a real
# ~/.ssh/config entry with the right IdentityFile/HostKeyAlias) and use plain
# ssh/scp/rsync against the resulting alias, as this script does - avoids PuTTY
# entirely.
#
# Prereqs (set in the calling shell - never committed):
#   DOMAIN=<subdomain>.duckdns.org   required
#   GEMINI_API_KEY=...               required; falls back to reading it out of a
#                                     local packages/service/.env if unset
#   MONGO_ROOT_USERNAME=...          optional, default "kavach"
#   MONGO_ROOT_PASSWORD=...          optional; generated (and never printed) if unset
#   ADMIN_TOKEN=...                  optional; unset disables /admin/* routes (env.ts)
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-kavach-472}"
ZONE="${ZONE:-asia-south1-a}"
INSTANCE_NAME="${INSTANCE_NAME:-kavach-vm}"
HOST="${INSTANCE_NAME}.${ZONE}.${PROJECT_ID}"
REMOTE_DIR="~/kavach"

: "${DOMAIN:?Set DOMAIN=<subdomain>.duckdns.org before running}"

if [ -z "${GEMINI_API_KEY:-}" ]; then
  if [ -f packages/service/.env ] && grep -q '^GEMINI_API_KEY=' packages/service/.env; then
    GEMINI_API_KEY="$(grep '^GEMINI_API_KEY=' packages/service/.env | head -1 | cut -d= -f2-)"
    echo "GEMINI_API_KEY not set in environment - sourced from local packages/service/.env"
  else
    echo "ERROR: GEMINI_API_KEY not set and not found in packages/service/.env" >&2
    exit 1
  fi
fi

MONGO_ROOT_USERNAME="${MONGO_ROOT_USERNAME:-kavach}"
if [ -z "${MONGO_ROOT_PASSWORD:-}" ]; then
  # Idempotency bug found on the second real deploy: Mongo's image only applies
  # MONGO_INITDB_ROOT_PASSWORD on first init of an empty data volume - kavach_mongo_data
  # survives `docker compose up -d` across redeploys, so a freshly-generated password
  # here would stop matching what Mongo actually has stored, and every connection would
  # fail SCRAM auth ("storedKey mismatch") even though the container comes up "healthy".
  # Reuse whatever's already deployed; only generate fresh on a genuinely first deploy.
  EXISTING_PASSWORD="$(ssh "$HOST" "grep '^MONGO_ROOT_PASSWORD=' $REMOTE_DIR/.env 2>/dev/null | cut -d= -f2-" || true)"
  if [ -n "$EXISTING_PASSWORD" ]; then
    MONGO_ROOT_PASSWORD="$EXISTING_PASSWORD"
    echo "MONGO_ROOT_PASSWORD not set - reusing the value already deployed on the VM (Mongo's stored credentials only change on first volume init, not on every redeploy)"
  else
    # $REMOTE_DIR/.env missing is normal on a genuinely first deploy - but if the
    # kavach_mongo_data volume already exists, its real stored credentials are locked
    # in from whatever first init actually used and are NOT recoverable from this
    # state. Generating a fresh password here would silently recreate the exact
    # "storedKey mismatch" bug this whole check exists to prevent - fail loudly
    # instead of guessing.
    VOLUME_EXISTS="$(ssh "$HOST" 'docker volume ls -q --filter name=^kavach_mongo_data$' || true)"
    if [ -n "$VOLUME_EXISTS" ]; then
      echo "ERROR: no MONGO_ROOT_PASSWORD found in $REMOTE_DIR/.env on the VM, but the" >&2
      echo "kavach_mongo_data volume already exists. Mongo's real credentials are locked" >&2
      echo "in from first init and cannot be recovered from this state - generating a new" >&2
      echo "password here would just break auth again the same way. Fix one of:" >&2
      echo "  - restore the correct MONGO_ROOT_PASSWORD to $REMOTE_DIR/.env by hand, or" >&2
      echo "  - reset Mongo's password directly via mongosh, or" >&2
      echo "  - deliberately destroy the volume: ssh $HOST 'cd $REMOTE_DIR && docker" >&2
      echo "    compose -f docker-compose.yml down -v' (irreversibly deletes all Mongo" >&2
      echo "    data), then re-run this script." >&2
      exit 1
    fi
    MONGO_ROOT_PASSWORD="$(openssl rand -base64 24)"
    echo "MONGO_ROOT_PASSWORD not set and no existing VM deployment found - generated a random value (not printed; stored only in the VM's .env)"
  fi
fi

# Root-cause fix (found 2026-08-01, BUGLOG-class incident): this block MUST run before
# step [1/7]'s `rm -rf $REMOTE_DIR`, same as MONGO_ROOT_PASSWORD's block above. It was
# originally added (commit f7c4019) positioned inside step [4/7] instead - AFTER the
# wipe - which made it dead code: by the time it ran, $REMOTE_DIR/packages/service/.env
# had already been deleted by the wipe and freshly re-extracted from a tarball that
# itself excludes .env/.env.* (see TAR_EXCLUDES below), so the file never existed for
# the grep to find, on every single run, regardless of what was actually deployed
# previously. That commit's own tar-overlay-staleness fix (the rm -rf itself) is what
# silently destroyed a real ADMIN_TOKEN that had been deployed during Phase 6 staging -
# the reuse logic that was supposed to prevent exactly that loss never had a chance to
# run correctly. Moving it here, alongside MONGO_ROOT_PASSWORD's identical pattern,
# fixes the ordering for this variable and any future secret that needs the same
# reuse-before-wipe treatment.
if [ -z "${ADMIN_TOKEN:-}" ]; then
  EXISTING_ADMIN_TOKEN="$(ssh "$HOST" "grep '^ADMIN_TOKEN=' $REMOTE_DIR/packages/service/.env 2>/dev/null | cut -d= -f2-" || true)"
  if [ -n "$EXISTING_ADMIN_TOKEN" ]; then
    ADMIN_TOKEN="$EXISTING_ADMIN_TOKEN"
    echo "ADMIN_TOKEN not set - reusing the value already deployed on the VM"
  else
    echo "ADMIN_TOKEN not set and none found already deployed - /admin/* routes will be disabled (env.ts)"
  fi
fi

echo ""
echo "== [1/7] tar repo -> $HOST:$REMOTE_DIR =="
# Excludes mirror .dockerignore's intent (secrets, build output, deps, eval corpora),
# minus eval/data/stage2_index.json which is transferred explicitly in step 2 instead
# - it's the one thing under eval/data/ that actually needs to reach the VM. GNU tar
# matches a slash-less --exclude pattern against any path component, same as rsync/
# gitignore semantics, so these don't need dockerignore's explicit '**/' prefixes.
#
# Additions beyond .dockerignore, which only has to think about the Docker build
# context: eval/scripts (462M measured - a Python .venv for corpus acquisition/
# preprocessing tooling, never touched by any Dockerfile or the running service) and
# .next (Next.js build cache under packages/web - rebuilt fresh by packages/web/
# Dockerfile every deploy, never useful to ship). Both are dev-only and irrelevant to
# the VM; leaving them in inflated a first real run from an expected few MB to
# 444MB/9712 files before this was caught. packages/web/out (its static export output)
# gets the same treatment for the same reason - a stale local export should never reach
# the VM, let alone a Docker build context.
TAR_EXCLUDES=(
  --exclude=.git --exclude=node_modules --exclude=dist --exclude=build
  --exclude=.next --exclude=packages/web/out --exclude='*.tsbuildinfo'
  --exclude=.env --exclude='.env.*'
  --exclude='*.token' --exclude=eval/data --exclude=eval/splits/test.manifest.jsonl
  --exclude=eval/scripts --exclude=.venv --exclude=packages/classifier/models
  --exclude=__pycache__ --exclude='*.pyc' --exclude=BUGLOG.md
)
REPO_TAR="$(mktemp)"
tar "${TAR_EXCLUDES[@]}" -cf "$REPO_TAR" .
TAR_FILES="$(tar -tf "$REPO_TAR" | wc -l)"
TAR_BYTES="$(wc -c < "$REPO_TAR")"
echo "payload: $TAR_FILES entries, $TAR_BYTES bytes"
# Bug found via this deploy (packages/web §7): `tar xf -C $REMOTE_DIR` overlay-merges
# onto whatever's already there - it never removes a file that existed in a PREVIOUS
# deploy's payload but not this one. A file move (e.g. packages/web's dashboard
# restructure) leaves the stale copy at its old path forever, silently, until it causes
# a real failure (here: a leftover packages/web/src/app/keys/page.tsx built as an
# orphan /keys route with no AdminTokenGate ancestor, since the also-stale-but-since-
# overwritten root layout.tsx no longer provides one - "useAdminToken() called outside
# AdminTokenGate", failing the whole build). Wipe $REMOTE_DIR before every re-extract so
# it always matches the current payload exactly - .env/packages/service/.env are
# regenerated in step 4 regardless, and deploy/stage2_index.json is re-scp'd in step 3,
# so nothing here needs to survive the wipe.
ssh "$HOST" "rm -rf $REMOTE_DIR && mkdir -p $REMOTE_DIR && tar xf - -C $REMOTE_DIR" < "$REPO_TAR"
rm -f "$REPO_TAR"

echo ""
echo "== [2/7] building & exporting the web landing page =="
# Runs BEFORE the Caddyfile write/reload below (deliberately not just "before the
# service build") - if the static export didn't exist yet when Caddy reloaded pointing
# file_server at it, a first-ever deploy would serve empty-directory 404s on the whole
# main domain for the entire window until a later step finished. Building here removes
# that window rather than shrinking it.
#
# --target web-export + --output type=local extracts only the static export (see
# packages/web/Dockerfile's final `FROM scratch` stage) - not the build stage's
# 700MB+ node_modules (packages/service's onnxruntime-node/@huggingface deps, which
# `npm ci` resolves regardless of whether packages/web touches them, since it validates
# the whole workspace lockfile - see the Dockerfile's own comment). No leftover tagged
# image or stopped container the way `docker create`+`docker cp`+`docker rm` would leave
# on every deploy.
ssh "$HOST" "cd $REMOTE_DIR && docker buildx build -f packages/web/Dockerfile \
  --target web-export --build-arg NODE_OPTIONS=--max-old-space-size=2048 \
  --build-arg NEXT_PUBLIC_ADMIN_API_URL= \
  --build-arg NEXT_PUBLIC_DEMO_API_URL= \
  --output type=local,dest=/tmp/kavach-web-out ."
# rm -rf before repopulating, not an in-place overlay merge - an overlay never deletes
# files a since-changed export no longer produces (e.g. a removed route's old HTML
# would stay servable indefinitely with nothing ever erroring). caddy:caddy ownership
# confirmed as this VM's actual Caddy systemd user before relying on it here (not
# assumed from the upstream package's documented default).
ssh "$HOST" "sudo rm -rf /var/www/kavach-web && sudo mkdir -p /var/www/kavach-web \
  && sudo cp -r /tmp/kavach-web-out/. /var/www/kavach-web \
  && rm -rf /tmp/kavach-web-out \
  && sudo chown -R caddy:caddy /var/www/kavach-web"
ssh "$HOST" "sudo -u caddy test -r /var/www/kavach-web/index.html && echo 'caddy user can read /var/www/kavach-web: OK'"

echo ""
echo "== [3/7] Stage 2 index -> bind-mount path (deploy/stage2_index.json) =="
ssh "$HOST" "mkdir -p $REMOTE_DIR/deploy"
scp eval/data/stage2_index.json "$HOST:$REMOTE_DIR/deploy/stage2_index.json"
ssh "$HOST" "ls -lh $REMOTE_DIR/deploy/stage2_index.json"

echo ""
echo "== [4/7] generating .env files on the VM (secrets injected over ssh, never logged) =="
# ADMIN_TOKEN's reuse-check now runs before step [1/7] (see the block near
# MONGO_ROOT_PASSWORD above) - it used to live here, after the wipe that deletes the
# very file it read from, which made it a no-op. Kept only as a comment pointer so a
# future reader searching for "ADMIN_TOKEN" near the .env-writing step finds the real
# location instead of assuming it's missing.
ssh "$HOST" "cat > $REMOTE_DIR/.env" <<EOF
MONGO_ROOT_USERNAME=${MONGO_ROOT_USERNAME}
MONGO_ROOT_PASSWORD=${MONGO_ROOT_PASSWORD}
EOF
{
  echo "GEMINI_API_KEY=${GEMINI_API_KEY}"
  if [ -n "${ADMIN_TOKEN:-}" ]; then echo "ADMIN_TOKEN=${ADMIN_TOKEN}"; fi
} | ssh "$HOST" "cat > $REMOTE_DIR/packages/service/.env"
# `cat >` picks up the shell's default umask (022 on this VM -> 644, group/other
# readable) - tighten to owner-only. Two secrets files, one file each.
ssh "$HOST" "chmod 600 $REMOTE_DIR/.env $REMOTE_DIR/packages/service/.env"
echo "wrote $REMOTE_DIR/.env and $REMOTE_DIR/packages/service/.env on the VM, mode 600 (values not printed here)"

echo ""
echo "== [5/7] writing Caddyfile (validated) and reloading Caddy =="
# /health, /v1/*, /admin/*, /demo/* -> service container, unchanged from before this
# split (demo/* added for the landing-page playground). Everything else -> the static
# export from step 2. Bare /admin, /v1, or /demo (no subpath) fall through to the
# static site - every route under these prefixes is a subpath (never bare /admin,
# /demo), so this is harmless today, but would silently lose to the API if packages/web
# ever added a page at exactly /admin, /v1, /demo, or /health.
ssh "$HOST" "cat > /tmp/Caddyfile.new" <<EOF
${DOMAIN} {
    handle /health {
        reverse_proxy 127.0.0.1:8787
    }
    handle /v1/* {
        reverse_proxy 127.0.0.1:8787
    }
    handle /admin/* {
        reverse_proxy 127.0.0.1:8787
    }
    handle /demo/* {
        reverse_proxy 127.0.0.1:8787
    }
    handle {
        root * /var/www/kavach-web
        file_server
    }

    # Site-block-level directive (not nestable inside a handle block). Only fires for
    # errors Caddy itself raises (e.g. file_server's own "not found") - never for a
    # response a reverse_proxy branch faithfully relayed from the service container, so
    # a 400 kavach_blocked JSON body from Kavach is a normal proxied response, not a
    # Caddy-level error, and cannot be intercepted here. root does not carry over from
    # the handle block above, so it's set again. /404.html (not /404/index.html) -
    # matches next build's actual static-export output, confirmed directly, not assumed
    # from trailingSlash:true alone.
    handle_errors 404 {
        root * /var/www/kavach-web
        rewrite * /404.html
        file_server
    }
}
EOF
ssh "$HOST" "caddy validate --config /tmp/Caddyfile.new --adapter caddyfile"
ssh "$HOST" "sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak 2>/dev/null; \
  sudo mv /tmp/Caddyfile.new /etc/caddy/Caddyfile && \
  sudo systemctl reload caddy || sudo systemctl restart caddy"
echo "If DuckDNS wasn't pointed at the static IP yet, cert issuance will fail here -"
echo "check: ssh $HOST sudo journalctl -u caddy --no-pager -n 50"
echo "Rollback if needed: ssh $HOST \"sudo cp /etc/caddy/Caddyfile.bak /etc/caddy/Caddyfile && sudo systemctl reload caddy\""

echo ""
echo "== [6/7] building the service image (memory-capped, before compose up) =="
# Deliberately a standalone build, not 'up --build': nothing else is competing for
# RAM yet (mongo/redis/service aren't running), and NODE_OPTIONS only needs to apply
# to this build, not the running container (see Dockerfile's ARG/ENV and
# docker-compose.yml's build.args).
if ! ssh "$HOST" "cd $REMOTE_DIR && NODE_OPTIONS=--max-old-space-size=2048 docker compose -f docker-compose.yml build service"; then
  echo "" >&2
  echo "Build failed on the VM - possible OOM on e2-medium's 4GB even with the cap." >&2
  echo "Plan B (documented, not automated here): build the image locally instead -" >&2
  echo "  docker build -f packages/service/Dockerfile -t kavach-service:latest ." >&2
  echo "  docker save kavach-service:latest | ssh $HOST docker load" >&2
  echo "then point docker-compose.yml's service.image at kavach-service:latest instead" >&2
  echo "of building on the VM. See deploy/PHASE7_RUNBOOK.md." >&2
  exit 1
fi

echo ""
echo "== [7/7] docker compose up -d =="
ssh "$HOST" "cd $REMOTE_DIR && docker compose -f docker-compose.yml up -d"
ssh "$HOST" "docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'"

echo ""
echo "== Verifying end-to-end =="
sleep 3
if curl -s -o /dev/null -w '%{url_effective} -> HTTP %{http_code}\n' "https://${DOMAIN}/health"; then
  :
else
  echo "curl failed - DNS may not have propagated yet, or cert issuance is still in progress; retry in a minute."
fi

echo ""
echo "== Done =="
echo "https://${DOMAIN}"
