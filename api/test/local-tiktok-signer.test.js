const assert = require('node:assert/strict');
const http = require('node:http');
const { after, test } = require('node:test');
const {
  configureSignatureProvider,
  createSignatureBridge,
} = require('../local-tiktok-signer');

const servers = [];

async function listen(server) {
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
});

test('configures only the local signer and removes external fallbacks', () => {
  const signatureProvider = {
    config: {
      signProviderFallbackHosts: ['https://paid.example/'],
    },
  };
  configureSignatureProvider(signatureProvider, 54321);

  assert.equal(signatureProvider.config.signProviderHost, 'http://127.0.0.1:54321/');
  assert.deepEqual(signatureProvider.config.signProviderFallbackHosts, []);
});

test('adapts the local signer response to the connector format', async () => {
  let receivedUrl;
  const signer = http.createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', (chunk) => { data += chunk; });
      req.on('end', () => resolve(data));
    });
    receivedUrl = JSON.parse(body).url;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      data: {
        signed_url: 'https://webcast.tiktok.com/webcast/im/fetch/?X-Bogus=abc',
        cookies: 'ttwid=xyz; msToken=token-value',
        navigator: { user_agent: 'TikTok test agent' },
      },
    }));
  });
  const signerPort = await listen(signer);
  const bridge = createSignatureBridge(`http://127.0.0.1:${signerPort}`);
  const bridgePort = await listen(bridge);
  const sourceUrl = 'https://webcast.tiktok.com/webcast/im/fetch/?room_id=123';

  const response = await fetch(
    `http://127.0.0.1:${bridgePort}/webcast/sign_url?url=${encodeURIComponent(sourceUrl)}`,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    signedUrl: 'https://webcast.tiktok.com/webcast/im/fetch/?X-Bogus=abc',
    'User-Agent': 'TikTok test agent',
    msToken: 'token-value',
  });
  assert.equal(receivedUrl, sourceUrl);
});

test('rejects non-TikTok targets before forwarding them to the signer', async () => {
  let signerCalled = false;
  const signer = http.createServer((_req, res) => {
    signerCalled = true;
    res.writeHead(500).end();
  });
  const signerPort = await listen(signer);
  const bridge = createSignatureBridge(`http://127.0.0.1:${signerPort}`);
  const bridgePort = await listen(bridge);

  const response = await fetch(
    `http://127.0.0.1:${bridgePort}/webcast/sign_url?url=${encodeURIComponent('https://example.com/')}`,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_tiktok_url' });
  assert.equal(signerCalled, false);
});
