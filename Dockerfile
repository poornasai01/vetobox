FROM node:22-bookworm-slim AS frontend-build
WORKDIR /build/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --include=dev
COPY frontend/ ./
RUN npm run build

FROM node:22-bookworm-slim AS backend-build
WORKDIR /build/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --include=dev
COPY backend/ ./
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    VETOBOX_DATABASE_PATH=/app/data/vetobox.sqlite
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/*
RUN npm ci --omit=dev && npm cache clean --force \
    && mkdir -p /app/data && chown node:node /app/data
COPY --from=backend-build /build/backend/dist ./dist
COPY --from=frontend-build /build/frontend/dist /app/frontend/dist
COPY docker-entrypoint.sh /usr/local/bin/vetobox-entrypoint
RUN chmod 755 /usr/local/bin/vetobox-entrypoint
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"
ENTRYPOINT ["/usr/local/bin/vetobox-entrypoint"]
CMD ["node", "dist/index.js"]
