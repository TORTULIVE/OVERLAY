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
      const wasMuted = audio.muted;
      audio.muted = true;
      let result;
      try {
        result = nativePlay.call(audio);
      } catch {
        audio.muted = wasMuted;
        remember(audio);
        continue;
      }

      const finish = () => {
        audio.pause();
        audio.muted = wasMuted;
      };
      if (result && typeof result.then === 'function') {
        result.then(finish, () => {
          audio.muted = wasMuted;
          remember(audio);
        });
      } else {
        finish();
      }
    }
  }

  document.addEventListener('pointerdown', unlockAudio, true);
  document.addEventListener('keydown', unlockAudio, true);
})();
