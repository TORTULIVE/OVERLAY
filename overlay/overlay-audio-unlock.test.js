const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

test('retries template audio and keeps the screen awake while visible', async () => {
  let userActivated = false;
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
  const window = {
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
  assert.equal(window.OverlayAudio, undefined);
  assert.equal(windowListeners['overlay:event'], undefined);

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
