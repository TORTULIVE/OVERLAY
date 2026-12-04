(() => {
  const nativePlay = HTMLMediaElement.prototype.play;
  const pendingAudio = new Map();
  let interacted = false;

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

  function unlockAudio() {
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

  document.addEventListener('pointerdown', unlockAudio, true);
  document.addEventListener('touchstart', unlockAudio, { capture: true, passive: true });
  document.addEventListener('click', unlockAudio, true);
  document.addEventListener('keydown', unlockAudio, true);
})();
