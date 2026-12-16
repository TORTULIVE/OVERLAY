FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    OVERLAY_PORT=8080 \
    OVERLAYS_DIR=/data/overlays \
    PIPER_BIN=/opt/piper/bin/piper \
    VOICE_MODELS_DIR=/app/voices \
    LOCAL_TTS_VOICE=piper-es

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      espeak-ng \
      python3 \
      python3-venv \
    && python3 -m venv /opt/piper \
    && /opt/piper/bin/pip install --no-cache-dir piper-tts==1.9.2 \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
RUN cd /app/voices && sha256sum --check SHA256SUMS \
    || { echo >&2 "Error: los modelos Piper faltan o no coinciden. Descarga los objetos Git LFS antes de construir la imagen."; exit 1; }
RUN mkdir -p /data/overlays && chown node:node /data/overlays
VOLUME ["/data/overlays"]
USER node

EXPOSE 8080
CMD ["npm", "start"]
