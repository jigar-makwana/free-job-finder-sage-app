# syntax=docker/dockerfile:1

# Skip Playwright's browser download during npm — the runtime image already
# ships the matching Chromium build.
FROM node:20-slim AS build
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-slim AS deps
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Playwright base image: Node 20 + Chromium + system deps preinstalled.
# Tag must match the playwright npm version (1.49.1).
FROM mcr.microsoft.com/playwright:v1.49.1-jammy AS runtime
ENV PORT=4200
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
EXPOSE 4200
CMD ["node", "dist/index.js"]
