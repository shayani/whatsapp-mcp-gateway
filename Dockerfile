# ==========================================
# Estágio 1: Build do Frontend Web (React + Vite)
# ==========================================
FROM node:22-bookworm-slim AS web-builder
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ==========================================
# Estágio 2: Build do Backend TypeScript
# ==========================================
FROM node:22-bookworm-slim AS server-builder
WORKDIR /app
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json .npmrc tsconfig.json ./
RUN npm ci
COPY src/ ./src
RUN npm run build:server
# Dependências de runtime já resolvidas e com addons nativos compilados neste
# estágio (better-sqlite3 >=13 não distribui prebuilds e exige toolchain).
RUN npm prune --omit=dev

# ==========================================
# Estágio 3: Runtime de Produção
# ==========================================
FROM node:22-bookworm-slim AS runner
WORKDIR /app

# Instalar FFmpeg (áudio/imagens) e poppler-utils (extração/renderização de PDF)
RUN apt-get update && apt-get install -y ffmpeg poppler-utils && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV PORT=8765
ENV DATA_DIR=/app/data

COPY package.json package-lock.json .npmrc ./
COPY --from=server-builder /app/node_modules ./node_modules

# Copiar arquivos compilados do backend e do frontend
COPY --from=server-builder /app/dist ./dist
COPY --from=web-builder /app/web/dist ./web-dist

# Volume de persistência
VOLUME ["/app/data"]

EXPOSE 8765

CMD ["node", "dist/index.js"]
