FROM node:24-bookworm-slim AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/backend/package.json apps/backend/package.json
COPY packages/types/package.json packages/types/package.json
RUN npm ci --workspace=backend --include-workspace-root
COPY packages/types ./packages/types
COPY apps/backend ./apps/backend
RUN npm exec --workspace=backend -- prisma generate
RUN npm run build --workspace=backend

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV FFMPEG_PATH=/usr/bin/ffmpeg
RUN apt-get update && apt-get install -y --no-install-recommends openssl ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/types ./packages/types
COPY --from=builder /app/apps/backend/dist ./apps/backend/dist
COPY --from=builder /app/apps/backend/prisma ./apps/backend/prisma
COPY --from=builder /app/apps/backend/package.json ./apps/backend/package.json
RUN mkdir -p /app/spool /app/snapshots && chown -R node:node /app/spool /app/snapshots
USER node
WORKDIR /app/apps/backend
EXPOSE 3001
CMD ["node", "dist/src/main.js"]
