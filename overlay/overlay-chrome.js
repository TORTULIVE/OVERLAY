(() => {
  const script = document.currentScript;
  const indicatorEnabled = script?.dataset.indicator === 'true';
  const watermarkEnabled = script?.dataset.watermark === 'true';
  const username = (new URLSearchParams(location.search).get('user') || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();

  if (indicatorEnabled) {
    const indicator = document.createElement('a');
    const dot = document.createElement('span');
    const label = document.createElement('span');
    const selectorUrl = new URL('/', location.origin);
    if (username) selectorUrl.searchParams.set('user', username);
    indicator.id = 'overlay-connection-indicator';
    indicator.href = `${selectorUrl.pathname}${selectorUrl.search}`;
    indicator.title = 'Volver al selector para elegir otro overlay';
    indicator.setAttribute('aria-live', 'polite');
    indicator.append(dot, label);
    document.body.append(indicator);

    const style = document.createElement('style');
    style.textContent = `
      #overlay-connection-indicator {
        position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
        display: flex; align-items: center; gap: 8px; padding: 7px 11px;
        border: 1px solid rgba(255,255,255,.16); border-radius: 999px;
        background: rgba(15,18,24,.78); color: #fff;
        font: 600 13px/1.2 system-ui,sans-serif; letter-spacing: .01em;
        box-shadow: 0 2px 10px rgba(0,0,0,.24);
        text-decoration: none; pointer-events: auto; cursor: pointer;
      }
      #overlay-connection-indicator:hover {
        border-color: rgba(255,255,255,.4); background: rgba(15,18,24,.94);
      }
      #overlay-connection-indicator:focus-visible {
        outline: 2px solid #60a5fa; outline-offset: 3px;
      }
      #overlay-connection-indicator span:first-child {
        width: 9px; height: 9px; flex: 0 0 9px; border-radius: 50%;
        background: #facc15; box-shadow: 0 0 8px currentColor; color: #facc15;
      }
      #overlay-connection-indicator[data-state="connected"] span:first-child {
        background: #22c55e; color: #22c55e;
      }
      #overlay-connection-indicator[data-state="error"] span:first-child {
        background: #ef4444; color: #ef4444;
      }
      #overlay-connection-indicator[data-state="connecting"] span:first-child {
        animation: overlay-status-pulse 1.2s ease-in-out infinite;
      }
      @keyframes overlay-status-pulse { 50% { opacity: .35; } }
    `;
    document.head.append(style);

    function renderStatus(status = {}) {
      const state = status.state === 'connected'
        ? 'connected'
        : status.state === 'error' || !username
          ? 'error'
          : 'connecting';
      const text = state === 'connected'
        ? 'Conectado'
        : state === 'error'
          ? 'Error de conexión'
          : 'Conectando';
      indicator.dataset.state = state;
      indicator.setAttribute(
        'aria-label',
        `${text}: @${username || 'usuario no definido'}. Volver al selector para elegir otro overlay.`,
      );
      label.textContent = username ? `${text} · @${username}` : 'Usuario no definido';
    }

    renderStatus(window.__overlayConnectionState || { state: 'connecting' });
    window.addEventListener('overlay:connection-status', (event) => renderStatus(event.detail));
  }

  if (watermarkEnabled) {
    const position = script?.dataset.watermarkPosition || 'bottom-left';
    const [vertical, horizontal] = position.split('-');
    const watermark = document.createElement('a');
    watermark.href = 'https://tortu.live';
    watermark.target = '_blank';
    watermark.rel = 'noopener noreferrer';
    watermark.textContent = 'tortu.live';
    watermark.setAttribute('aria-label', 'Descarga juegos en tortu.live');
    Object.assign(watermark.style, {
      position: 'fixed',
      zIndex: '2147483646',
      [vertical]: vertical === 'bottom' && horizontal === 'right' && indicatorEnabled ? '54px' : '12px',
      [horizontal]: '12px',
      padding: '4px 8px',
      borderRadius: '6px',
      background: 'rgba(15,18,24,.58)',
      color: 'rgba(255,255,255,.78)',
      font: '600 12px/1.2 system-ui,sans-serif',
      letterSpacing: '.04em',
      textDecoration: 'none',
      pointerEvents: 'auto',
    });
    document.body.append(watermark);
  }
})();
