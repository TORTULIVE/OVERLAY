FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    OVERLAY_PORT=8080 \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium chromium-sandbox ca-certificates fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
RUN mkdir -p /app/.wwebjs_auth \
    && chown -R node:node /app/.wwebjs_auth
USER node

EXPOSE 8080
CMD ["npm", "start"]
