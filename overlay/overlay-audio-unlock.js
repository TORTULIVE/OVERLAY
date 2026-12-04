(() => {
  const nativePlay = HTMLMediaElement.prototype.play;
  const pendingAudio = new Map();
  let interacted = false;
  let wakeLock = null;
  let solicitudWakeLock = null;
  let paginaCerrando = false;

  function remember(audio) {
    pendingAudio.set(audio.currentSrc || audio.src || audio, audio);
  }

  HTMLMediaElement.prototype.play = function (...args) {
    if (!(this instanceof HTMLAudioElement)) return nativePlay.apply(this, args);
    if (!interacted) remember(this);

    const result = nativePlay.apply(this, args);
    if (result && typeof result.then === 'function') {
      result.then(
        () => pendingAudio.delete(this.currentSrc || this.src || this),
        () => remember(this),
      );
    }
    return result;
  };

  function retryPendingAudio() {
    interacted = true;
    const audioElements = [...pendingAudio.values()];
    pendingAudio.clear();

    for (const audio of audioElements) {
      let result;
      try {
        result = nativePlay.call(audio);
      } catch {
        remember(audio);
        continue;
      }

      if (result && typeof result.then === 'function') {
        result.catch(() => remember(audio));
      }
    }
  }

  async function keepScreenAwake() {
    if (!navigator.wakeLock || document.visibilityState !== 'visible' || wakeLock || solicitudWakeLock) return;

    try {
      solicitudWakeLock = navigator.wakeLock.request('screen')
        .then((lock) => {
          wakeLock = lock;
          lock.addEventListener('release', () => {
            wakeLock = null;
            if (!paginaCerrando && document.visibilityState === 'visible') void keepScreenAwake();
          });
        })
        .catch((error) => {
          console.warn('No se pudo mantener activa la pantalla:', error);
        })
        .finally(() => { solicitudWakeLock = null; });
      await solicitudWakeLock;
    } catch (error) {
      solicitudWakeLock = null;
      console.warn('No se pudo mantener activa la pantalla:', error);
    }
  }

  function onUserInteraction() {
    retryPendingAudio();
    void keepScreenAwake();
  }

  document.addEventListener('pointerdown', onUserInteraction, true);
  document.addEventListener('touchstart', onUserInteraction, { capture: true, passive: true });
  document.addEventListener('click', onUserInteraction, true);
  document.addEventListener('keydown', onUserInteraction, true);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void keepScreenAwake();
    else if (wakeLock) {
      const lock = wakeLock;
      wakeLock = null;
      void lock.release().catch((error) => {
        console.warn('No se pudo liberar el bloqueo de pantalla:', error);
      });
    }
  });
  window.addEventListener('pagehide', () => {
    paginaCerrando = true;
    if (!wakeLock) return;
    const lock = wakeLock;
    wakeLock = null;
    void lock.release().catch((error) => {
      console.warn('No se pudo liberar el bloqueo de pantalla:', error);
    });
  }, { once: true });
  window.addEventListener('pageshow', () => {
    paginaCerrando = false;
    void keepScreenAwake();
  });

  void keepScreenAwake();
})();
