# Build context is the repository root:
#   docker build -f fetcher/Dockerfile -t retitle-fetcher .
FROM node:24-alpine

WORKDIR /app
# The one runtime dependency is undici (a connection pool per address family, IP_FAMILIES).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src/types.ts ./src/types.ts
COPY src/youtube/ ./src/youtube/
COPY fetcher/lib.ts fetcher/main.ts ./fetcher/

USER node
ENV NODE_ENV=production
CMD ["node", "fetcher/main.ts"]
