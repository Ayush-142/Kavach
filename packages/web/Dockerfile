# syntax=docker/dockerfile:1
#
# Phase 7 (KAVACH_ARCHITECTURE.md §9): builds packages/web's static export for Caddy to
# serve directly (deploy/03-deploy.sh, deploy/PHASE7_RUNBOOK.md §5) - no Node runtime on
# the VM at request time, no new compose service. Only ever built with
# `--target web-export --output type=local`; the `build` stage is never run as a
# container.
#
# Build from the repo root: `docker buildx build -f packages/web/Dockerfile --target web-export --output type=local,dest=<dir> .`

FROM node:24-slim AS build
WORKDIR /app

# Same memory-cap pass-through as packages/service/Dockerfile, same reason (deploy-time
# npm ci/build on a constrained VM).
ARG NODE_OPTIONS
ENV NODE_OPTIONS=$NODE_OPTIONS

# Mirrors packages/service/Dockerfile's manifest-then-source split byte-for-byte
# (including the manifest COPY list) so this layer's Docker build cache is shared with
# the service image's already-built `npm ci` layer when both are built in the same
# deploy run - packages/web itself depends on none of the other workspaces, but `npm ci`
# validates the whole lockfile regardless, so every workspace's package.json has to be
# present either way.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/service/package.json packages/service/package.json
COPY packages/web/package.json packages/web/package.json
COPY eval/harness/package.json eval/harness/package.json
RUN npm ci

COPY packages/web packages/web

# Baked in at build time (Next.js inlines NEXT_PUBLIC_* vars into the client bundle) -
# empty means same-origin (`/admin/...`), correct once web and service share a domain.
# Local dev keeps using NEXT_PUBLIC_ADMIN_API_URL=<deployed gateway> via .env.local
# (cross-origin, ADMIN_UI_ORIGIN's CORS allowlist - unaffected by this).
ARG NEXT_PUBLIC_ADMIN_API_URL=
ENV NEXT_PUBLIC_ADMIN_API_URL=$NEXT_PUBLIC_ADMIN_API_URL
# Same pattern for the public /demo/scan playground - empty means same-origin
# (`/demo/scan`), correct under the deployed Caddy path split (PHASE7_RUNBOOK.md §5).
ARG NEXT_PUBLIC_DEMO_API_URL=
ENV NEXT_PUBLIC_DEMO_API_URL=$NEXT_PUBLIC_DEMO_API_URL
RUN npm run build -w packages/web

# Nothing in this repo needs the build stage's 700MB+ node_modules (dominated by
# packages/service's onnxruntime-node/@huggingface deps, never touched by web) - this
# stage holds only the static export output, so `--output type=local` extracts just
# that.
FROM scratch AS web-export
COPY --from=build /app/packages/web/out /
