FROM node:22-bookworm-slim

ARG GIT_SHA=main

ENV NODE_ENV=production \
    OVERLAY_PORT=8080 \
    OVERLAYS_DIR=/data/overlays \
    PIPER_BIN=/opt/piper/bin/piper \
    VOICE_MODELS_DIR=/app/voices \
    LOCAL_TTS_VOICE=piper-es

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      curl \
      espeak-ng \
      python3 \
      python3-venv \
    && python3 -m venv /opt/piper \
    && /opt/piper/bin/pip install --no-cache-dir piper-tts==1.9.2 \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
RUN set -eu; \
    if ! (cd /app/voices && sha256sum --check SHA256SUMS >/dev/null 2>&1); then \
      case "${GIT_SHA}" in \
        ''|*[!A-Za-z0-9._-]*) echo >&2 "Error: GIT_SHA no es válido para descargar los modelos Piper."; exit 1 ;; \
      esac; \
      echo "Los modelos Piper no están en el contexto; descargándolos de Git LFS (${GIT_SHA})."; \
      while read -r checksum model; do \
        echo "Descargando ${model}"; \
        curl --fail --location --retry 3 --connect-timeout 20 --silent --show-error \
          "https://media.githubusercontent.com/media/TORTULIVE/OVERLAY/${GIT_SHA}/overlay/voices/${model}" \
          --output "/app/voices/${model}.download"; \
        mv "/app/voices/${model}.download" "/app/voices/${model}"; \
      done < /app/voices/SHA256SUMS; \
    fi; \
    cd /app/voices && sha256sum --check SHA256SUMS \
      || { echo >&2 "Error: los modelos Piper faltan o no coinciden, incluso después de descargarlos desde Git LFS."; exit 1; }
RUN mkdir -p /data/overlays && chown node:node /data/overlays
VOLUME ["/data/overlays"]
USER node

EXPOSE 8080
CMD ["npm", "start"]
