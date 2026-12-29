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
