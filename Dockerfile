# The hosted live build: the hosted web export served by the service on the pinned Node.js, as a
# non-root user. See docs/hosting.md. Build from the repository root:
#   docker build -t cryptochat-hosted .
# The image holds no configuration or secret. The platform supplies every CRYPTOCHAT_* value.

# Node.js 24.18.1 (bundles npm 11.16.0), pinned by digest.
ARG NODE_IMAGE=node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7

FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 CI=1
COPY package.json package-lock.json .nvmrc ./
COPY apps/client/package.json apps/client/
COPY apps/service/package.json apps/service/
COPY packages/contracts/package.json packages/contracts/
COPY packages/fixtures/package.json packages/fixtures/
RUN npm ci --ignore-scripts --engine-strict --no-audit --no-fund
COPY . .
RUN npm run export:hosted

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
COPY package.json package-lock.json .nvmrc ./
COPY apps/client/package.json apps/client/
COPY apps/service/package.json apps/service/
COPY packages/contracts/package.json packages/contracts/
COPY packages/fixtures/package.json packages/fixtures/
# Only the service's own runtime dependencies: pg and nodemailer.
RUN npm ci --ignore-scripts --engine-strict --omit=dev --no-audit --no-fund \
      --workspace @cryptochat/service --include-workspace-root=false \
  && npm cache clean --force
COPY apps/service/src apps/service/src
COPY apps/service/migrations apps/service/migrations
COPY packages/contracts/src packages/contracts/src
COPY --from=build /app/apps/client/dist/hosted /app/web
ENV NODE_ENV=production \
    CRYPTOCHAT_DEPLOYMENT=hosted \
    CRYPTOCHAT_LISTEN_HOST=0.0.0.0 \
    CRYPTOCHAT_PORT=8080 \
    CRYPTOCHAT_WEB_ROOT=/app/web
# The official image's unprivileged user. It owns nothing in /app, so the code cannot be changed.
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "apps/service/src/main.ts"]
