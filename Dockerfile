# syntax=docker/dockerfile:1
FROM node:22.24.0-bookworm-slim AS app-build

WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
  npm ci --no-audit --no-fund --no-update-notifier
COPY tsconfig.json prompt.txt Bokete.json ./
COPY src ./src
RUN npm run build --no-update-notifier

FROM node:22.24.0-bookworm-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production

# リンクプレビューで、添付上限を超える動画の低画質版（映像と音声）を再エンコードせずに結合するため
RUN rm -f /etc/apt/apt.conf.d/docker-clean /etc/apt/apt.conf.d/70debconf \
  && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
  apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ffmpeg

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
  npm ci --omit=dev --no-audit --no-fund --no-update-notifier
COPY --from=app-build --chown=node:node /app/dist ./dist
COPY --from=app-build --chown=node:node /app/prompt.txt ./prompt.txt
COPY --from=app-build --chown=node:node /app/Bokete.json ./Bokete.json
COPY --chown=node:node assets ./assets
RUN mkdir -p /app/data/production && chown -R node:node /app/data

USER node
CMD ["node", "dist/index.js"]
