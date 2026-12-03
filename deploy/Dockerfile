# syntax=docker/dockerfile:1
#
# The Spool engine. Build from the repository root:
#   docker build -f deploy/Dockerfile -t spool-engine .
# Run with DATABASE_URL and SPOOL_API_KEY (at least 32 characters); it applies migrations
# on start and listens on 7070 for HTTP/1.1, HTTP/2, gRPC and gRPC-Web.

FROM node:24-slim AS build
WORKDIR /app
RUN npm install --global pnpm@12.9.1

# Every workspace manifest, so the frozen lockfile matches; only the engine's are installed.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY engine/package.json engine/
COPY proto/package.json proto/
COPY sdk-ts/package.json sdk-ts/
COPY chaos/package.json chaos/
COPY bench/package.json bench/
COPY examples/agent/package.json examples/agent/
COPY examples/hello/package.json examples/hello/
RUN pnpm install --frozen-lockfile --filter "@spool/engine..."

COPY proto/gen proto/gen
COPY engine engine
RUN pnpm --filter @spool/engine build
# A fresh production-only install: re-installing over the full tree would keep dev tooling.
RUN rm -rf node_modules engine/node_modules proto/node_modules \
 && pnpm install --frozen-lockfile --prod --filter "@spool/engine..."

FROM node:24-slim
ENV NODE_ENV=production \
    SPOOL_HOST=0.0.0.0
WORKDIR /app
# pnpm links packages from node_modules/.pnpm; COPY keeps the links.
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/proto/package.json proto/
COPY --from=build /app/proto/gen proto/gen
COPY --from=build /app/proto/node_modules proto/node_modules
COPY --from=build /app/engine/package.json engine/
COPY --from=build /app/engine/dist engine/dist
COPY --from=build /app/engine/drizzle engine/drizzle
COPY --from=build /app/engine/node_modules engine/node_modules
USER node
EXPOSE 7070
# The engine handles SIGTERM itself: it stops claiming, drains, then exits.
CMD ["node", "--enable-source-maps", "engine/dist/main.js"]
