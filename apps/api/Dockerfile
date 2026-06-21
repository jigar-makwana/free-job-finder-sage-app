# syntax=docker/dockerfile:1

# --- Build stage: install all deps and compile TypeScript ---
FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- Production deps stage: install only runtime dependencies ---
FROM node:20-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# --- Runtime stage: minimal image, non-root user ---
FROM node:20-slim AS runtime
# NODE_ENV is intentionally not pinned here. Set NODE_ENV=production via the
# deployment so the config secret guard activates only with real secrets.
ENV PORT=4000
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Bundled OCR language data (tesseract.js reads this offline; see lib/fileText.ts).
COPY tessdata ./tessdata
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
