(() => {
  let socketIoLoader;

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
          window.dispatchEvent(new CustomEvent('overlay:event', { detail: event }));
          if (event?.type === 'status') {
            updateStatus({
              state: event.data?.live === true ? 'connected' : event.data?.state || 'connecting',
              message: event.data?.message || event.data?.motivo,
            });
          }
          if (typeof onEvent === 'function') onEvent(event);
        });
      } catch (error) {
        if (!disconnected) updateError(error);
      }
    })();

    return {
      disconnect() {
        disconnected = true;
        if (socket) socket.disconnect();
      },
    };
  }

  window.OverlayClient = { connect };
})();
