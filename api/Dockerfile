# Kontekst budowania: katalog główny linkaro-mvp (potrzebne migracje i panel).
# Etapy: deps (wszystkie zależności) → build (produkcja, bez plików testowych) / test (uruchamia testy).
FROM node:22-alpine AS deps
WORKDIR /build
COPY api/package.json api/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY api/tsconfig.json api/tsconfig.test.json ./
COPY api/src ./src

# Testy: docker build --target test -f api/Dockerfile -t linkaro-api-test . && docker run --rm linkaro-api-test
FROM deps AS test
RUN npm run build:test
CMD ["npm", "test"]

FROM deps AS build
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY --from=build /build/package.json ./
COPY api/public ./public
COPY db/migrations ./migrations
USER node
EXPOSE 8787
CMD ["node", "dist/server.js"]
