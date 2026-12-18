# syntax=docker/dockerfile:1

ARG NODE_VERSION=22.16.0
FROM node:${NODE_VERSION}-slim AS base

WORKDIR /app

ENV NODE_ENV=production

FROM base AS build

COPY --link package.json package-lock.json ./
RUN npm ci --include=dev

COPY --link . .

RUN npm run build
RUN npm prune --omit=dev

FROM base AS runtime

COPY --from=build --chown=node:node /app /app
RUN mkdir -p /app/logs && chown node:node /app/logs

USER node

CMD ["npm", "run", "start"]
