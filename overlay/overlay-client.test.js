const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise(setImmediate);
  }
  assert.ok(predicate(), 'timed out waiting for shared overlay client');
}

test('shared OverlayClient sends comments and gifts to Piper using the active voice', async () => {
  const script = fs.readFileSync(path.join(__dirname, 'overlay-client.js'), 'utf8');
  const socketHandlers = new Map();
  const voiceRequests = [];
  const revokedUrls = [];
  let audioCount = 0;
  let receivedEvents = 0;
  let socketDisconnected = false;

  class MockAudio {
    constructor() {
      this.listeners = new Map();
      audioCount += 1;
    }

    addEventListener(type, handler) {
      this.listeners.set(type, handler);
    }

    play() {
      setImmediate(() => this.listeners.get('ended')?.());
      return Promise.resolve();
    }
  }

  const socket = {
    on(type, handler) {
      socketHandlers.set(type, handler);
    },
    disconnect() {
      socketDisconnected = true;
    },
  };
  const window = {
    io: () => socket,
    dispatchEvent() {},
  };

  vm.runInNewContext(script, {
    Audio: MockAudio,
    CustomEvent: class {
      constructor(type, options) {
        this.type = type;
        this.detail = options.detail;
      }
    },
    URL: {
      createObjectURL: () => `blob:voice-${audioCount}`,
      revokeObjectURL: (url) => revokedUrls.push(url),
    },
    console: { error() {}, info() {}, warn() {} },
    fetch: async (url, options) => {
      if (url === '/resolve') return { ok: true, json: async () => ({}) };
      if (url === '/voice/preferences?username=prueba_live') {
        return { ok: true, json: async () => ({ activeVoice: 1 }) };
      }
      if (url === '/voice/tts') {
        voiceRequests.push({ url, options });
        return { ok: true, blob: async () => Buffer.from('wav') };
      }
      throw new Error(`Unexpected request: ${url}`);
    },
    window,
  });

  const connection = window.OverlayClient.connect({
    username: 'prueba_live',
    onEvent: () => { receivedEvents += 1; },
  });
  await waitFor(() => socketHandlers.has('tiktok'));

  socketHandlers.get('tiktok')({
    type: 'comment',
    data: { nickname: 'Ana', comment: 'Hola' },
  });
  socketHandlers.get('tiktok')({
    type: 'gift',
    data: { nickname: 'Luis', giftName: 'Rosa', cantidad: 2 },
  });
  socketHandlers.get('tiktok')({ type: 'like', data: { likes: 1 } });

  await waitFor(() => voiceRequests.length === 2 && revokedUrls.length === 2);

  assert.deepEqual(voiceRequests.map(({ options }) => JSON.parse(options.body)), [
    { username: 'prueba_live', text: 'Ana comenta: Hola' },
    { username: 'prueba_live', text: 'Luis envió Rosa, cantidad 2' },
  ]);
  assert.equal(audioCount, 2);
  assert.equal(receivedEvents, 3);

  connection.disconnect();
  assert.equal(socketDisconnected, true);
});
