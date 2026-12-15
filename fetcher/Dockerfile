# Build context is the repository root:
#   docker build -f fetcher/Dockerfile -t retitle-fetcher .
FROM node:24-alpine

# tini is PID 1 (see ENTRYPOINT).
RUN apk add --no-cache tini

WORKDIR /app
# The one runtime dependency is undici (a connection pool per address family, IP_FAMILIES).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/types.ts ./src/types.ts
COPY src/youtube/ ./src/youtube/
COPY fetcher/lib.ts fetcher/main.ts ./fetcher/

USER node
ENV NODE_ENV=production
# tini runs as PID 1 and reaps orphaned child processes, which node as PID 1 never does.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "fetcher/main.ts"]
