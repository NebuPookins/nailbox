# syntax=docker/dockerfile:1

# ---- Build the frontend bundle (needs the dev dependencies) ----
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY scripts ./scripts
COPY helpers ./helpers
COPY src ./src
RUN npm run build:frontend

# ---- Production dependencies only ----
FROM node:26-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---- Runtime ----
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
# Everything is owned by root, so the app can't rewrite its own code.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json main.mts ./
COPY helpers ./helpers
COPY models ./models
COPY services ./services
COPY src ./src
COPY public ./public
COPY --from=build /app/public/assets ./public/assets
# The only writable place. Mount a volume or bind mount here to keep the data.
RUN mkdir data && chown node:node data
USER node
EXPOSE 3000
# Run node directly (not through npm or the tsx CLI) so SIGTERM reaches the app.
CMD ["node", "--import", "tsx", "main.mts"]
