# syntax=docker/dockerfile:1
#
# Deployment image (KAVACH_ARCHITECTURE.md §9): image for packages/service only.
# packages/classifier (Stage 3) is deliberately NOT containerized - the Stage 3
# (classifier) work concluded with Stage 3 measured, not deployed (`cascade.ts`/
# `server.ts` route Stages 1-2 only), so there is nothing live for it to serve.
#
# node:24-slim (Debian glibc), not alpine: @kavach/core depends on
# @huggingface/transformers, which pulls in onnxruntime-node's prebuilt native
# binaries - those are built against glibc, not musl. This is a real
# compatibility requirement, not a style preference.
#
# Build from the repo root: `docker build -f packages/service/Dockerfile .`

FROM node:24-slim AS build
WORKDIR /app

# Deploy-time memory cap for npm ci/tsc on constrained VMs (deploy/03-deploy.sh passes
# --max-old-space-size on an e2-medium's 4GB). Empty ARG default -> empty ENV -> no
# effect on local/dev builds that don't pass --build-arg.
ARG NODE_OPTIONS
ENV NODE_OPTIONS=$NODE_OPTIONS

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

# Deployment fix: a fresh (never-locally-warmed) container failed Stage 2's startup hash
# check even though the model downloaded fine at runtime - a path bug in
# weightsSha256() (see embedder.ts's weightsFilePath() doc comment), only masked in
# local dev by a stale leftover file. Rather than rely on a runtime download at all
# (which also means a real dependency on huggingface.co being reachable from the
# deploy host, every cold start), bake the exact pinned artifact in at build time,
# sha256-verified against the same hash stage2Runtime.ts checks at startup - the build
# fails outright on a mismatch rather than shipping an unverified model. Layout mirrors
# transformers.js's own revision-scoped cache path, so the runtime pipeline() call
# finds it as a normal cache hit, no code change needed there. ~+22MB image size
# (measured: config/tokenizer/weights files for this one pinned model).
RUN node packages/service/scripts/bake-embedding-model.mjs node_modules/@huggingface/transformers/.cache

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
