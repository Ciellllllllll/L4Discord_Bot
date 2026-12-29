# syntax=docker/dockerfile:1
FROM node:22.24.0-bookworm-slim AS build

WORKDIR /worker
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22.24.0-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /worker
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /worker/dist ./dist
RUN mkdir -p /data/adhd-videos && chown -R node:node /data/adhd-videos

USER node
ENV NODE_ENV=production
ENV MEDIA_WORKER_ADDR=0.0.0.0:8788
ENV MEDIA_WORKER_ALLOW_NON_LOOPBACK=1
ENV MEDIA_WORKER_VIDEO_DIR=/data/adhd-videos
EXPOSE 8788
CMD ["node", "dist/index.js"]
