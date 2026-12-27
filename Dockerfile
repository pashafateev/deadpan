# One image with the built client and the server. See docs/handoff.md.
#
#   docker build -t deadpan .
#   scripts/docker-smoke.sh deadpan

FROM node:26-slim AS build
WORKDIR /repo
# Node images stopped bundling corepack in Node 25, so install it first. It
# then provides the pnpm version pinned by `packageManager` in package.json.
RUN npm install --global corepack@0.34 && corepack enable
# Manifests first, so the install layer is reused until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY client/package.json client/
COPY server/package.json server/
COPY shared/package.json shared/
RUN pnpm install --frozen-lockfile
COPY . .
# Stamps the client (#11) so pages left open across a deploy are told to
# reload: `--build-arg BUILD_VERSION=<git sha>`. Unset, the build time is used.
ARG BUILD_VERSION
RUN pnpm build
# The server's production dependencies only (the rules engine and ws); the
# server's own code is already bundled into server/dist/index.js.
RUN pnpm --filter @deadpan/server deploy --prod --legacy /deploy

FROM node:26-slim
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
# server/dist/index.js finds the client at ../../client/dist, so keep the
# repo's layout under /app.
WORKDIR /app
COPY --from=build /deploy/package.json server/package.json
COPY --from=build /deploy/node_modules server/node_modules
COPY --from=build /repo/server/dist server/dist
COPY --from=build /repo/client/dist client/dist
COPY scripts/docker-entrypoint.sh /usr/local/bin/deadpan-entrypoint
RUN mkdir /data && chown node:node /data
EXPOSE 8080
ENTRYPOINT ["deadpan-entrypoint"]
CMD ["node", "server/dist/index.js"]
