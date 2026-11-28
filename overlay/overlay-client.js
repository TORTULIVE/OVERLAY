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
        socket.on('connect', () => reportStatus({ state: 'connecting' }));
        socket.on('gateway_status', reportStatus);
        socket.on('connect_error', reportError);
        socket.on('disconnect', (reason) =>
          reportStatus({ state: 'disconnected', message: reason }));
        if (typeof onEvent === 'function') socket.on('tiktok', onEvent);
      } catch (error) {
        if (!disconnected) reportError(error);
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
