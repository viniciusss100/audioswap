FROM node:22-alpine AS builder

WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runner

LABEL org.opencontainers.image.title="audioswap" \
      org.opencontainers.image.description="Stremio/Nuvio add-on that swaps or injects an audio track on demand using HTTP Range and FFmpeg." \
      org.opencontainers.image.source="https://github.com/viniciusss100/audioswap" \
      org.opencontainers.image.licenses="MIT"

RUN apk add --no-cache ffmpeg

WORKDIR /app
ENV NODE_ENV=production \
    PORT=7004 \
    HOST=0.0.0.0
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist

EXPOSE 7004
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null || exit 1

CMD ["node", "dist/src/index.js"]
