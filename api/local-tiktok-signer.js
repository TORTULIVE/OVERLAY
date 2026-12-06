const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SIGNATURE_TIMEOUT_MS = 60000;
const SIGNER_START_TIMEOUT_MS = 120000;

function isTikTokUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && (url.hostname === 'tiktok.com' || url.hostname.endsWith('.tiktok.com'));
  } catch {
    return false;
  }
}

function isSecureTikTokUrl(value) {
  try {
    return new URL(value).protocol === 'https:' && isTikTokUrl(value);
  } catch {
    return false;
  }
}

function getSecureTikTokUrl(value) {
  if (!isTikTokUrl(value)) return null;
  const url = new URL(value);
  url.protocol = 'https:';
  return url.toString();
}

function getCookie(cookieHeader, name) {
  const prefix = `${name}=`;
  const cookie = String(cookieHeader || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return cookie?.slice(prefix.length);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function createSignatureBridge(signerBaseUrl) {
  return http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || requestUrl.pathname !== '/webcast/sign_url') {
      return sendJson(res, 404, { error: 'not_found' });
    }

    const targetUrl = requestUrl.searchParams.get('url');
    const signingUrl = getSecureTikTokUrl(targetUrl);
    if (!signingUrl) {
      return sendJson(res, 400, { error: 'invalid_tiktok_url' });
    }

    try {
      const response = await fetch(new URL('/signature', signerBaseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: signingUrl }),
        signal: AbortSignal.timeout(SIGNATURE_TIMEOUT_MS),
      });
      const result = await response.json();
      const data = result?.data;
      const signedUrl = data?.signed_url;
      const userAgent = data?.navigator?.user_agent;
      const cookies = typeof data?.cookies === 'string' ? data.cookies : '';
      const msToken = getCookie(cookies, 'msToken')
        || (isSecureTikTokUrl(signedUrl) ? new URL(signedUrl).searchParams.get('msToken') : null);

      if (!response.ok || result.status !== 'ok'
        || !isSecureTikTokUrl(signedUrl)
        || typeof userAgent !== 'string'
        || !userAgent
        || !msToken) {
        const missing = [
          result.status !== 'ok' && 'status=ok',
          !isSecureTikTokUrl(signedUrl) && 'signed_url HTTPS',
          (typeof userAgent !== 'string' || !userAgent) && 'navigator.user_agent',
          !msToken && 'msToken',
        ].filter(Boolean);
        throw new Error(result?.message || `El firmador respondió HTTP ${response.status}; faltan datos válidos: ${missing.join(', ')}`);
      }

      return sendJson(res, 200, {
        signedUrl,
        'User-Agent': userAgent,
        cookies,
        msToken,
      });
    } catch (error) {
      console.error('[TikTok signer] No se pudo firmar la solicitud:', error.message);
      return sendJson(res, 502, { error: 'local_signature_failed', message: error.message });
    }
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSigner(child, port, getSpawnError) {
  const deadline = Date.now() + SIGNER_START_TIMEOUT_MS;
  let lastError;

  while (Date.now() < deadline) {
    if (getSpawnError()) throw getSpawnError();
    if (child.exitCode !== null) {
      throw new Error(`El firmador local terminó al iniciar (código ${child.exitCode})`);
    }

    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok && (await response.json()).ready === true) return;
    } catch (error) {
      lastError = error;
    }
    await wait(500);
  }

  throw new Error(`El firmador local no quedó listo a tiempo${lastError ? `: ${lastError.message}` : ''}`);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function configureLocalSignerRoutes({ RouteConfig, RoomIdRouteConfig, IsLiveRouteConfig }, signerHost) {
  RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
  IsLiveRouteConfig.skipFetchRoomIdFromEulerRoute = true;

  RouteConfig.fetchWebcastSignatureFromProvider = async ({ url, userAgent, webClient }) => {
    const endpoint = new URL('/webcast/sign_url', signerHost);
    endpoint.searchParams.set('url', String(url));
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(SIGNATURE_TIMEOUT_MS) });
    const signature = await response.json();
    const signedUrl = signature?.signedUrl;
    const signedUserAgent = signature?.['User-Agent'] || userAgent;
    const msToken = signature?.msToken;
    const cookieHeader = typeof signature?.cookies === 'string' && signature.cookies.trim()
      ? signature.cookies
      : `msToken=${msToken || ''}`;

    if (!response.ok || !isSecureTikTokUrl(signedUrl)
      || typeof signedUserAgent !== 'string'
      || !signedUserAgent
      || !msToken) {
      throw new Error(signature?.message || signature?.error || `El firmador local respondió HTTP ${response.status} sin los datos requeridos`);
    }

    await webClient.cookieJar.setCookie(cookieHeader, signedUrl);
    return {
      response: {
        signedUrl,
        userAgent: signedUserAgent,
        tokens: { msToken },
      },
    };
  };

  RouteConfig.fetchSignedWebSocketFromProvider = async ({ webClient, roomId, cursor }) => {
    const fetchResult = await webClient.getDeserializedObjectFromWebcastApi(
      'im/fetch/',
      { room_id: roomId, cursor: cursor || '' },
      'ProtoMessageFetchResult',
      true,
    );
    return { fetchResult, fetchResultCookieHeader: '' };
  };
}

async function startLocalTikTokSigner(env = process.env) {
  const port = Number(env.TIKTOK_SIGNER_PORT || 8081);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('TIKTOK_SIGNER_PORT debe ser un puerto válido');
  }

  const signerEntry = path.join(path.dirname(require.resolve('tiktok-signature')), 'server.mjs');
  const child = spawn(process.execPath, [signerEntry], {
    env: {
      ...env,
      PORT: String(port),
      PUPPETEER_EXECUTABLE_PATH: env.PUPPETEER_EXECUTABLE_PATH || '',
    },
    stdio: 'inherit',
  });
  let spawnError;
  child.once('error', (error) => { spawnError = error; });

  const bridge = createSignatureBridge(`http://127.0.0.1:${port}`);
  try {
    await waitForSigner(child, port, () => spawnError);
    const bridgePort = await listen(bridge);
    const host = `http://127.0.0.1:${bridgePort}`;

    let stopped = false;
    return {
      host,
      stop() {
        if (stopped) return;
        stopped = true;
        if (bridge.listening) bridge.close();
        if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
      },
    };
  } catch (error) {
    if (bridge.listening) bridge.close();
    if (child.exitCode === null) child.kill('SIGTERM');
    throw error;
  }
}

module.exports = {
  configureLocalSignerRoutes,
  createSignatureBridge,
  startLocalTikTokSigner,
};
