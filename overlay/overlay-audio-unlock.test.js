const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

test('retries blocked audio on touch without template-specific code', async () => {
  let userActivated = false;
  const listeners = {};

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
    addEventListener(type, handler) {
      listeners[type] = handler;
    },
  };
  const script = fs.readFileSync(path.join(__dirname, 'overlay-audio-unlock.js'), 'utf8');
  vm.runInNewContext(script, { HTMLMediaElement, HTMLAudioElement, document });

  const startupSound = new HTMLAudioElement('/template/chime.mp3');
  await assert.rejects(startupSound.play(), /autoplay blocked/);

  userActivated = true;
  listeners.touchstart();
  await new Promise(setImmediate);
  assert.equal(startupSound.playing, true);

  const nextEventSound = new HTMLAudioElement('/template/gift.mp3');
  await nextEventSound.play();
  assert.equal(nextEventSound.playing, true);
});
