FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    OVERLAY_PORT=8080 \
    OVERLAYS_DIR=/data/overlays

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
RUN mkdir -p /data/overlays && chown node:node /data/overlays
VOLUME ["/data/overlays"]
USER node

EXPOSE 8080
CMD ["npm", "start"]
