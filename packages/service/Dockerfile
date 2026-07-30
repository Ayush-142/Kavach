# syntax=docker/dockerfile:1
#
# Phase 7 (KAVACH_ARCHITECTURE.md §9): image for packages/service only.
# packages/classifier (Stage 3) is deliberately NOT containerized - Phase 4 closed
# with Stage 3 measured, not deployed (`cascade.ts`/`server.ts` route Stages 1-2
# only, see eval/PHASE4_RESULTS.md), so there is nothing live for it to serve.
#
# node:24-slim (Debian glibc), not alpine: @kavach/core depends on
# @huggingface/transformers, which pulls in onnxruntime-node's prebuilt native
# binaries - those are built against glibc, not musl. This is a real
# compatibility requirement, not a style preference.
#
# Build from the repo root: `docker build -f packages/service/Dockerfile .`

FROM node:24-slim AS build
WORKDIR /app

# Install across the whole workspace first, from manifests only - this layer is
# cached independently of source changes.
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/service/package.json packages/service/package.json
COPY packages/web/package.json packages/web/package.json
COPY eval/harness/package.json eval/harness/package.json
RUN npm ci

# Only the packages the service actually needs at runtime. Build order is explicit:
# core has no in-repo deps, eval/harness depends on core, service depends on both -
# npm's own `--workspaces` build script does not guarantee this order.
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY eval/harness eval/harness
COPY packages/service packages/service
RUN npm run build -w packages/core \
 && npm run build -w eval/harness \
 && npm run build -w packages/service \
 && npm prune --omit=dev

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/core/package.json packages/core/package.json
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/eval/harness/package.json eval/harness/package.json
COPY --from=build /app/eval/harness/dist eval/harness/dist
COPY --from=build /app/packages/service/package.json packages/service/package.json
COPY --from=build /app/packages/service/dist packages/service/dist

# The Stage 2 reference index (eval/data/stage2_index.json) is intentionally NOT
# copied into the image - it's gitignored, train-derived, and bind-mounted at
# deploy time via STAGE2_INDEX_PATH (env.ts / stage2Runtime.ts). Same for .env:
# injected at runtime (env_file / --env-file), never baked in.

WORKDIR /app/packages/service
EXPOSE 8787
CMD ["node", "dist/src/server.js"]
