# Build context is the repository root:
#   docker build -f fetcher/Dockerfile -t retitle-fetcher .
FROM node:24-alpine

WORKDIR /app
COPY src/types.ts ./src/types.ts
COPY src/youtube/ ./src/youtube/
COPY fetcher/lib.ts fetcher/main.ts ./fetcher/

USER node
ENV NODE_ENV=production
CMD ["node", "fetcher/main.ts"]
