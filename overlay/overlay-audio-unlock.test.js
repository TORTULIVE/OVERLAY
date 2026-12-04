const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

test('retries blocked audio on touch without template-specific code', async () => {
  let userActivated = false;
  let tonesPlayed = 0;
  let wakeLockRequests = 0;
  let wakeLockReleases = 0;
  const listeners = {};
  const windowListeners = {};
  const wakeLockListeners = {};

  class HTMLMediaElement {
    constructor(src) {
      this.src = src;
      this.currentSrc = src;
      this.playing = false;
    }

    play() {
      if (!userActivated) return Promise.reject(new Error('autoplay blocked'));
      this.playing = true;
      return Promise.resolve();
    }

    pause() {
      this.playing = false;
    }
  }
  class HTMLAudioElement extends HTMLMediaElement {}

  const document = {
    visibilityState: 'visible',
    addEventListener(type, handler) {
      listeners[type] = handler;
    },
  };
  const wakeLock = {
    addEventListener(type, handler) { wakeLockListeners[type] = handler; },
    release() {
      wakeLockReleases += 1;
      return Promise.resolve();
    },
  };
  class AudioContext {
    constructor() {
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = {};
    }

    resume() {
      if (!userActivated) return Promise.reject(new Error('gesture required'));
      this.state = 'running';
      return Promise.resolve();
    }

    createGain() {
      return {
        gain: {
          value: 0,
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }

    createOscillator() {
      return {
        frequency: { value: 0 },
        connect() {},
        start() { tonesPlayed += 1; },
        stop() {},
      };
    }
  }
  const window = {
    AudioContext,
    addEventListener(type, handler) { windowListeners[type] = handler; },
    removeEventListener(type) { delete windowListeners[type]; },
  };
  const navigator = {
    wakeLock: {
      request(type) {
        assert.equal(type, 'screen');
        wakeLockRequests += 1;
        return Promise.resolve(wakeLock);
      },
    },
  };
  const script = fs.readFileSync(path.join(__dirname, 'overlay-audio-unlock.js'), 'utf8');
  vm.runInNewContext(script, { HTMLMediaElement, HTMLAudioElement, document, window, navigator });
  await new Promise(setImmediate);
  assert.equal(wakeLockRequests, 1);

  const startupSound = new HTMLAudioElement('/template/chime.mp3');
  await assert.rejects(startupSound.play(), /autoplay blocked/);

  userActivated = true;
  listeners.touchstart();
  await new Promise(setImmediate);
  assert.equal(startupSound.playing, true);

  const nextEventSound = new HTMLAudioElement('/template/gift.mp3');
  await nextEventSound.play();
  assert.equal(nextEventSound.playing, true);

  windowListeners['overlay:event']({ detail: { type: 'gift' } });
  assert.equal(tonesPlayed, 3);
  assert.equal(await window.OverlayAudio.playTestTone(880), true);
  assert.equal(tonesPlayed, 4);

  document.visibilityState = 'hidden';
  listeners.visibilitychange();
  await new Promise(setImmediate);
  assert.equal(wakeLockReleases, 1);
  document.visibilityState = 'visible';
  listeners.visibilitychange();
  await new Promise(setImmediate);
  assert.equal(wakeLockRequests, 2);

  wakeLockListeners.release();
  await new Promise(setImmediate);
  assert.equal(wakeLockRequests, 3);

  windowListeners.pagehide();
  await new Promise(setImmediate);
  assert.equal(wakeLockReleases, 2);
  windowListeners.pageshow();
  await new Promise(setImmediate);
  assert.equal(wakeLockRequests, 4);
});
