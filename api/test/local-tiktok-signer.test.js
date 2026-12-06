const assert = require('node:assert/strict');
const http = require('node:http');
const { after, test } = require('node:test');
const {
  configureLocalSignerRoutes,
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

test('configures local signing and disables Euler route fallbacks', () => {
  const routeConfig = {};
  const roomIdRouteConfig = {};
  const isLiveRouteConfig = {};

  configureLocalSignerRoutes({
    RouteConfig: routeConfig,
    RoomIdRouteConfig: roomIdRouteConfig,
    IsLiveRouteConfig: isLiveRouteConfig,
  }, 'http://127.0.0.1:54321');

  assert.equal(typeof routeConfig.fetchWebcastSignatureFromProvider, 'function');
  assert.equal(typeof routeConfig.fetchSignedWebSocketFromProvider, 'function');
  assert.equal(roomIdRouteConfig.skipFetchRoomIdFromEulerRoute, true);
  assert.equal(isLiveRouteConfig.skipFetchRoomIdFromEulerRoute, true);
});

test('adapts the local signer response to the connector format and stores msToken', async () => {
  const signedUrl = 'https://webcast.tiktok.com/webcast/im/fetch/?X-Bogus=abc';
  const signer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      signedUrl,
      'User-Agent': 'TikTok test agent',
      cookies: 'msToken=token-value; ttwid=ttwid-value',
      msToken: 'token-value',
    }));
  });
  const signerPort = await listen(signer);
  const routeConfig = {};
  configureLocalSignerRoutes({
    RouteConfig: routeConfig,
    RoomIdRouteConfig: {},
    IsLiveRouteConfig: {},
  }, `http://127.0.0.1:${signerPort}`);
  const cookies = [];
  const webClient = {
    cookieJar: {
      async setCookie(cookie, url) {
        cookies.push({ cookie, url });
      },
    },
  };
  const sourceUrl = 'http://webcast.tiktok.com/webcast/im/fetch/?room_id=123';

  const result = await routeConfig.fetchWebcastSignatureFromProvider({
    url: sourceUrl,
    userAgent: 'Fallback agent',
    webClient,
  });

  assert.deepEqual(result, {
    response: {
      signedUrl,
      userAgent: 'TikTok test agent',
      tokens: { msToken: 'token-value' },
    },
  });
  assert.deepEqual(cookies, [{
    cookie: 'msToken=token-value; ttwid=ttwid-value',
    url: signedUrl,
  }]);
});

test('fetches the initial webcast response through the connector web client', async () => {
  const routeConfig = {};
  configureLocalSignerRoutes({
    RouteConfig: routeConfig,
    RoomIdRouteConfig: {},
    IsLiveRouteConfig: {},
  }, 'http://127.0.0.1:54321');
  const fetchResult = { cursor: 'next-cursor' };
  const calls = [];
  const webClient = {
    async getDeserializedObjectFromWebcastApi(...args) {
      calls.push(args);
      return fetchResult;
    },
  };

  const result = await routeConfig.fetchSignedWebSocketFromProvider({
    webClient,
    roomId: '12345',
    cursor: 'previous-cursor',
  });

  assert.deepEqual(calls, [[
    'im/fetch/',
    { room_id: '12345', cursor: 'previous-cursor' },
    'ProtoMessageFetchResult',
    true,
  ]]);
  assert.deepEqual(result, { fetchResult, fetchResultCookieHeader: '' });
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

test('accepts the connector HTTP URL and returns a securely signed TikTok URL', async () => {
  let receivedUrl;
  const signer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    receivedUrl = JSON.parse(body).url;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      data: {
        signed_url: 'https://webcast.tiktok.com/webcast/im/fetch/?X-Bogus=abc&msToken=token-value',
        cookies: 'ttwid=xyz',
        navigator: { user_agent: 'TikTok test agent' },
      },
    }));
  });
  const signerPort = await listen(signer);
  const bridge = createSignatureBridge(`http://127.0.0.1:${signerPort}`);
  const bridgePort = await listen(bridge);
  const sourceUrl = 'http://webcast.tiktok.com/webcast/im/fetch/?room_id=123';

  const response = await fetch(
    `http://127.0.0.1:${bridgePort}/webcast/sign_url?url=${encodeURIComponent(sourceUrl)}`,
  );

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    signedUrl: 'https://webcast.tiktok.com/webcast/im/fetch/?X-Bogus=abc&msToken=token-value',
    'User-Agent': 'TikTok test agent',
    cookies: 'ttwid=xyz',
    msToken: 'token-value',
  });
  assert.equal(receivedUrl, sourceUrl.replace('http:', 'https:'));
});
