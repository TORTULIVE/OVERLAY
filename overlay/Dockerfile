FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    OVERLAY_PORT=8080

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
USER node

EXPOSE 8080
CMD ["npm", "start"]
