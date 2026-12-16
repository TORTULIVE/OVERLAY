(() => {
  let socketIoLoader;
  const MAX_VOICE_QUEUE = 4;

  function speechTextForEvent(event) {
    if (!event || !['comment', 'gift'].includes(event.type)) return '';
    const data = event.data || {};
    const nickname = String(data.nickname || data.uniqueId || 'Alguien')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40) || 'Alguien';

    if (event.type === 'comment') {
      const comment = String(data.comment || '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240);
      return comment ? `${nickname} comenta: ${comment}` : '';
    }

    const giftName = String(data.giftName || 'un regalo')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'un regalo';
    const quantity = Number(data.cantidad);
    const repetition = Number.isFinite(quantity) && Math.floor(quantity) > 1
      ? `, cantidad ${Math.min(Math.floor(quantity), 999)}`
      : '';
    return `${nickname} envió ${giftName}${repetition}`;
  }

  function createVoiceAnnouncer(username) {
    const queue = [];
    let processing = false;
    let disconnected = false;
    let voiceEnabled = true;

    const preferencesLoaded = fetch(`/voice/preferences?username=${encodeURIComponent(username)}`, { cache: 'no-store' })
      .then((response) => response.ok ? response.json() : null)
      .then((preferences) => {
        if (preferences && preferences.activeVoice === 0) {
          voiceEnabled = false;
          queue.length = 0;
        }
      })
      .catch(() => {});

    async function synthesizeAndPlay(text) {
      await preferencesLoaded;
      if (!voiceEnabled) return;
      const response = await fetch('/voice/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, text }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error([
          `HTTP ${response.status}`,
          result.code,
          result.details || result.error,
        ].filter(Boolean).join(': '));
      }

      const audioUrl = URL.createObjectURL(await response.blob());
      const audio = new Audio(audioUrl);
      try {
        await new Promise((resolve, reject) => {
          audio.addEventListener('ended', resolve, { once: true });
          audio.addEventListener('error', () => {
            reject(new Error(`Fallo de reproducción WAV (MediaError ${audio.error?.code || 'desconocido'}).`));
          }, { once: true });
          Promise.resolve(audio.play()).catch((error) => {
            if (error.name === 'NotAllowedError') {
              console.info('[OverlayClient] Audio pendiente; interactúa con la página para habilitarlo.');
              return;
            }
            reject(error);
          });
        });
      } finally {
        URL.revokeObjectURL(audioUrl);
      }
    }

    async function drainQueue() {
      if (processing) return;
      processing = true;
      try {
        while (!disconnected && queue.length) {
          try {
            await synthesizeAndPlay(queue.shift());
          } catch (error) {
            console.error('[OverlayClient] No se pudo pronunciar un evento:', error.message);
          }
        }
      } finally {
        processing = false;
      }
    }

    return {
      enqueue(event) {
        const text = speechTextForEvent(event);
        if (!text || disconnected) return;
        if (queue.length >= MAX_VOICE_QUEUE) {
          queue.shift();
          console.warn('[OverlayClient] Cola de voz llena; se descartó el evento más antiguo.');
        }
        queue.push(text);
        void drainQueue();
      },
      disconnect() {
        disconnected = true;
        queue.length = 0;
      },
    };
  }

  function loadSocketIo() {
    if (typeof window.io === 'function') return Promise.resolve();
    if (!socketIoLoader) {
      socketIoLoader = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/socket.io/socket.io.js';
        script.onload = resolve;
        script.onerror = () => {
          socketIoLoader = null;
          reject(new Error('No se pudo cargar el cliente de conexión'));
        };
        document.head.appendChild(script);
      });
    }
    return socketIoLoader;
  }

  function connect({ username, onEvent, onStatus, onError }) {
    let socket = null;
    let disconnected = false;
    const voiceAnnouncer = createVoiceAnnouncer(username);
    const reportError = typeof onError === 'function' ? onError : () => {};
    const reportStatus = typeof onStatus === 'function' ? onStatus : () => {};
    const updateStatus = (status) => {
      reportStatus(status);
      window.__overlayConnectionState = status;
      window.dispatchEvent(new CustomEvent('overlay:connection-status', { detail: status }));
    };
    const updateError = (error) => {
      reportError(error);
      updateStatus({ state: 'error', message: error.message });
    };
    updateStatus({ state: 'connecting' });

    void (async () => {
      try {
        const response = await fetch('/resolve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usuario: username }),
          cache: 'no-store',
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          const error = new Error(result.message || result.error || `HTTP ${response.status}`);
          error.code = result.error;
          throw error;
        }

        await loadSocketIo();
        if (disconnected) return;

        socket = window.io({ auth: { username } });
        socket.on('connect', () => updateStatus({ state: 'connecting' }));
        socket.on('gateway_status', (status) => updateStatus({
          ...status,
          state: status.state === 'connected' ? 'connecting' : status.state,
        }));
        socket.on('connect_error', updateError);
        socket.on('disconnect', (reason) => updateStatus({
          state: reason === 'io server disconnect' ? 'error' : 'connecting',
          message: reason,
        }));
        socket.on('tiktok', (event) => {
          if (event?.type === 'status') {
            updateStatus({
              state: event.data?.live === true ? 'connected' : event.data?.state || 'connecting',
              message: event.data?.message || event.data?.motivo,
            });
          }
          voiceAnnouncer.enqueue(event);
          if (typeof onEvent === 'function') onEvent(event);
        });
      } catch (error) {
        if (!disconnected) updateError(error);
      }
    })();

    return {
      disconnect() {
        disconnected = true;
        voiceAnnouncer.disconnect();
        if (socket) socket.disconnect();
      },
    };
  }

  window.OverlayClient = { connect };
})();
