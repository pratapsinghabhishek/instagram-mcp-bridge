# Instagram MCP Bridge — backend image
# Node 24 is required (node:sqlite is built in for local dev).
# One runtime dependency: `pg`, used ONLY when DATABASE_URL is set
# (hosted Postgres path). Installed here via npm ci from package-lock.json.
FROM node:24-alpine

WORKDIR /app

# Copy only what the backend needs — no bridge code, no tests, no data.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations

# Non-root user (the `node` user ships in the official image).
# /app/data holds temp media (local storage); it must be writable.
# NOTE: on Render free tier the disk is ephemeral — OAuth states and
# tickets live in Postgres (DATABASE_URL), not in this directory.
RUN mkdir -p /app/data/media && chown -R node:node /app
USER node

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV MEDIA_DIR=/app/data/media
# DB_PATH is the local SQLite fallback; set DATABASE_URL (Render env var)
# to use Postgres instead. No DATABASE_URL is baked into the image.

EXPOSE 3000

# Liveness probe — /health never needs Meta credentials.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/server.js"]
