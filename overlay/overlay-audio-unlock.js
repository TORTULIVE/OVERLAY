(() => {
  const nativePlay = HTMLMediaElement.prototype.play;
  const pendingAudio = new Map();
  const sonidos = {
    comment: { notas: [523], onda: 'sine' },
    gift: { notas: [659, 784, 988], onda: 'triangle' },
    like: { notas: [880, 1047], onda: 'sine' },
    follow: { notas: [587, 784], onda: 'triangle' },
    share: { notas: [698, 880], onda: 'sine' },
    join: { notas: [440], onda: 'triangle' },
    status: { notas: [392, 523], onda: 'sine' },
    viewers: { notas: [784], onda: 'triangle' },
  };
  let interacted = false;
  let contextoAudio = null;
  let gananciaMaestra = null;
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

  function getAudioContext() {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return null;

    contextoAudio ||= new AudioContext();
    if (!gananciaMaestra) {
      gananciaMaestra = contextoAudio.createGain();
      gananciaMaestra.gain.value = 1;
      gananciaMaestra.connect(contextoAudio.destination);
    }
    return contextoAudio;
  }

  async function activateAudio() {
    retryPendingAudio();
    try {
      const context = getAudioContext();
      if (!context) return false;
      if (context.state !== 'running') await context.resume();
      return context.state === 'running';
    } catch (error) {
      console.error('No se pudo activar el audio del overlay:', error);
      return false;
    }
  }

  function playNote(frequency, waveform, startTime) {
    const oscillator = contextoAudio.createOscillator();
    const volume = contextoAudio.createGain();
    oscillator.type = waveform;
    oscillator.frequency.value = frequency;
    volume.gain.setValueAtTime(0.0001, startTime);
    volume.gain.exponentialRampToValueAtTime(1, startTime + 0.01);
    volume.gain.exponentialRampToValueAtTime(0.0001, startTime + 0.1);
    oscillator.connect(volume);
    volume.connect(gananciaMaestra);
    oscillator.start(startTime);
    oscillator.stop(startTime + 0.11);
  }

  function playEventSound(event) {
    const sound = sonidos[event?.type];
    if (!sound || !contextoAudio || contextoAudio.state !== 'running') return;

    const startTime = contextoAudio.currentTime + 0.01;
    sound.notas.forEach((frequency, index) => {
      playNote(frequency, sound.onda, startTime + index * 0.11);
    });
  }

  window.OverlayAudio = {
    async playTestTone(frequency) {
      if (!await activateAudio()) return false;
      playNote(Number(frequency), 'sine', contextoAudio.currentTime + 0.01);
      return true;
    },
  };

  window.addEventListener('overlay:event', (event) => playEventSound(event.detail));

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
    void activateAudio();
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
