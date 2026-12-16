require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('node:os');
const crypto = require('crypto');
const { execFile } = require('node:child_process');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { Server } = require('socket.io');
const { io: connectToApi } = require('socket.io-client');
const { promisify } = require('node:util');
const {
  deleteOverlay,
  getOverlayAssetsDirectory,
  getOverlayPreferences,
  getOverlayTemplate,
  listAllOverlayTemplates,
  listOverlayTemplates,
  normalizarSlug,
  setOverlayPreferences,
} = require('./templates');
const { installOverlayZip } = require('./template-upload');
const { createErrorReporter } = require('./error-reporter');
const { getVoicePreferences, setVoicePreferences } = require('./voice-preferences');

const PORT = Number(process.env.OVERLAY_PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const {
  API_URL = '',
  OVERLAY_GATEWAY_KEY,
  OVERLAY_ADMIN_KEY,
  PIPER_BIN = 'piper',
  VOICE_MODELS_DIR = path.join(__dirname, 'voices'),
  LOCAL_TTS_VOICE = 'piper-es',
  WHATSAPP_CONTACT_NUMBER = '595981133313',
} = process.env;
if (!OVERLAY_GATEWAY_KEY) throw new Error('Configura OVERLAY_GATEWAY_KEY en .env');
if (!OVERLAY_ADMIN_KEY) throw new Error('Configura OVERLAY_ADMIN_KEY en .env');
const whatsappContactNumber = WHATSAPP_CONTACT_NUMBER.replace(/\D/g, '');
if (!/^[1-9]\d{6,14}$/.test(whatsappContactNumber)) {
  throw new Error('Configura WHATSAPP_CONTACT_NUMBER con el número internacional de WhatsApp.');
}
const pwaDirectory = path.join(__dirname, 'pwa');
const adminDirectory = path.join(__dirname, 'admin');
const packageVersion = require('./package.json').version;
const buildFingerprint = crypto.createHash('sha256')
  .update(fs.readFileSync(__filename))
  .update(fs.readFileSync(path.join(__dirname, 'index.html')))
  .update(fs.readFileSync(path.join(__dirname, 'overlay-client.js')))
  .update(fs.readFileSync(path.join(pwaDirectory, 'service-worker.js')))
  .update(fs.readFileSync(path.join(__dirname, 'overlays', 'visor-eventos.html')))
  .digest('hex')
  .slice(0, 8);
const appVersion = `${packageVersion}+${buildFingerprint}`;
const voiceModelsDirectory = path.resolve(VOICE_MODELS_DIR);
const piperModels = {
  'piper-es': path.join(voiceModelsDirectory, 'es_ES-davefx-medium.onnx'),
  'piper-mx-ald': path.join(voiceModelsDirectory, 'es_MX-ald-medium.onnx'),
  'piper-mx-claude': path.join(voiceModelsDirectory, 'es_MX-claude-high.onnx'),
  'piper-ar-daniela': path.join(voiceModelsDirectory, 'es_AR-daniela-high.onnx'),
};
const spanishVoices = [
  'piper-es',
  'piper-mx-ald',
  'piper-mx-claude',
  'piper-ar-daniela',
  'es',
  'es-419',
];
const execFileAsync = promisify(execFile);
const gitLfsPointerHeader = 'version https://git-lfs.github.com/spec/v1';
if (!spanishVoices.includes(LOCAL_TTS_VOICE)) {
  throw new Error('LOCAL_TTS_VOICE no es una voz disponible.');
}

function isGitLfsPointer(filePath) {
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(Buffer.byteLength(gitLfsPointerHeader));
    const bytesRead = fs.readSync(descriptor, header, 0, header.length, 0);
    return header.toString('utf8', 0, bytesRead) === gitLfsPointerHeader;
  } finally {
    fs.closeSync(descriptor);
  }
}

function createVoiceModelError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const app = express();
const errorReporter = createErrorReporter({
  source: 'overlay',
  secrets: [OVERLAY_GATEWAY_KEY, OVERLAY_ADMIN_KEY],
});
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 10000,
  pingTimeout: 20000,
});

app.use((req, res, next) => {
  res.on('finish', () => {
    if (res.statusCode >= 400 && !res.locals.errorReported) {
      errorReporter.report(new Error(`HTTP ${res.statusCode}`), {
        accion: req.method,
        metodo: req.method,
        ruta: req.path,
        estadoHttp: res.statusCode,
      });
    }
  });
  next();
});
app.use(express.json());

function reportarError(error, req, res, contexto = {}) {
  if (res) res.locals.errorReported = true;
  errorReporter.report(error, {
    accion: contexto.accion || (req && req.method),
    metodo: req && req.method,
    ruta: req && req.path,
    estadoHttp: contexto.estadoHttp || (res && res.statusCode >= 400 ? res.statusCode : ''),
    codigo: contexto.codigo,
    usuario: contexto.usuario,
  });
}

function administrarPlantillas(req, res, next) {
  const authorization = req.get('authorization') || '';
  const match = /^Basic ([A-Za-z0-9+/]+=*)$/.exec(authorization);
  let credentials = '';
  if (match) credentials = Buffer.from(match[1], 'base64').toString('utf8');

  const provided = Buffer.from(credentials);
  const expected = Buffer.from(`admin:${OVERLAY_ADMIN_KEY}`);
  const authorized = provided.length === expected.length
    && crypto.timingSafeEqual(provided, expected);
  if (authorized) return next();

  res.set('WWW-Authenticate', 'Basic realm="Administracion de plantillas", charset="UTF-8"');
  res.set('Cache-Control', 'no-store');
  return res.status(401).send('Autenticacion requerida.');
}

function validarOrigenAdmin(req, res, next) {
  try {
    const origin = new URL(req.get('origin') || '');
    if (origin.host !== req.get('host')) return res.sendStatus(403);
    return next();
  } catch {
    return res.sendStatus(403);
  }
}

function administrarMedianteGateway(req, res, next) {
  const provided = Buffer.from(req.get('x-overlay-gateway-key') || '');
  const expected = Buffer.from(OVERLAY_GATEWAY_KEY);
  const authorized = provided.length === expected.length
    && crypto.timingSafeEqual(provided, expected);
  if (authorized) return next();
  res.set('Cache-Control', 'no-store');
  return res.status(401).json({ error: 'no autorizado' });
}

async function enviarAPI(ruta, datos, timeoutMs = 10000) {
  const apiUrl = normalizarUrl(API_URL);
  if (!apiUrl || !OVERLAY_GATEWAY_KEY) {
    throw new Error('Configura API_URL y OVERLAY_GATEWAY_KEY en .env');
  }
  const response = await fetch(`${apiUrl.replace(/\/+$/, '')}${ruta}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-overlay-gateway-key': OVERLAY_GATEWAY_KEY,
    },
    body: JSON.stringify(datos),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json();
  return {
    status: response.status,
    body,
    retryAfter: response.headers.get('retry-after'),
  };
}

app.get('/favicon.ico', (req, res) => res.sendStatus(204));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/app-config.js', (req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.type('application/javascript').send(
    `window.APP_CONFIG = ${JSON.stringify({
      whatsappNumber: whatsappContactNumber,
      version: appVersion,
    })};`,
  );
});
app.get('/admin', (req, res) => {
  return res.redirect(302, '/admin/plantillas');
});
app.get('/admin/plantillas', administrarPlantillas, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(adminDirectory, 'plantillas.html'));
});
app.get('/admin/api/plantillas', administrarPlantillas, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(listAllOverlayTemplates());
});
app.get('/gateway/admin/templates', administrarMedianteGateway, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(listAllOverlayTemplates());
});
app.patch('/gateway/admin/templates/:slug', administrarMedianteGateway, (req, res) => {
  const slug = normalizarSlug(req.params.slug);
  const { archived, indicatorEnabled } = req.body || {};
  if (!slug
    || typeof archived !== 'boolean'
    || typeof indicatorEnabled !== 'boolean') {
    return res.status(400).json({ error: 'Las opciones de la plantilla no son válidas.' });
  }
  const preferences = { archived, indicatorEnabled };
  if (!setOverlayPreferences(slug, preferences)) {
    return res.status(404).json({ error: 'No se encontró la plantilla.' });
  }
  return res.json({ ok: true, slug, ...preferences });
});
app.post(
  '/admin/api/plantillas/:slug/upload',
  administrarPlantillas,
  validarOrigenAdmin,
  express.raw({ type: 'application/zip', limit: '25mb' }),
  async (req, res) => {
    const slug = normalizarSlug(req.params.slug);
    if (!slug) return res.status(400).json({ error: 'Identificador de plantilla inválido.' });
    if (!Buffer.isBuffer(req.body)) {
      return res.status(415).json({ error: 'Envía el archivo como application/zip.' });
    }
    try {
      await installOverlayZip(slug, req.body);
      return res.status(201).json({ ok: true, slug });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      if (error.code) {
        console.error('[Plantillas] No se pudo guardar el ZIP:', error.message);
        return res.status(500).json({ error: 'No se pudo guardar la plantilla.' });
      }
      return res.status(400).json({ error: error.message || 'El ZIP no es válido.' });
    }
  },
);
app.patch(
  '/admin/api/plantillas/:slug',
  administrarPlantillas,
  validarOrigenAdmin,
  (req, res) => {
    const slug = normalizarSlug(req.params.slug);
    const { archived, indicatorEnabled } = req.body || {};
    if (!slug
      || typeof archived !== 'boolean'
      || typeof indicatorEnabled !== 'boolean') {
      return res.status(400).json({ error: 'Las opciones de la plantilla no son válidas.' });
    }
    const preferences = { archived, indicatorEnabled };
    if (!setOverlayPreferences(slug, preferences)) {
      return res.status(404).json({ error: 'No se encontró la plantilla.' });
    }
    return res.json({ ok: true, slug, ...preferences });
  },
);
app.delete(
  '/admin/api/plantillas/:slug',
  administrarPlantillas,
  validarOrigenAdmin,
  (req, res) => {
    const slug = normalizarSlug(req.params.slug);
    if (!slug) return res.status(400).json({ error: 'Identificador de plantilla inválido.' });
    if (!deleteOverlay(slug)) return res.status(404).json({ error: 'No se encontró la plantilla.' });
    return res.json({ ok: true, slug });
  },
);
app.get('/overlay-client.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'overlay-client.js'));
});
app.get('/overlay-chrome.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'overlay-chrome.js'));
});
app.get('/overlay-audio-unlock.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'overlay-audio-unlock.js'));
});
app.get('/__overlays.json', (req, res) => res.json(listOverlayTemplates()));
app.post('/register/request-code', async (req, res) => {
  try {
    const result = await enviarAPI('/overlay/register/request-code', {
      ...req.body,
      clientIp: req.ip || req.socket.remoteAddress || 'unknown',
    }, 30000);
    if (result.retryAfter) res.set('Retry-After', result.retryAfter);
    res.set('Cache-Control', 'no-store');
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('[Registro] No se pudo reenviar la solicitud a la API:', error.message);
    reportarError(error, req, res, {
      accion: 'reenviar_solicitud_registro',
      codigo: 'api_request_failed',
      estadoHttp: 502,
    });
    return res.status(502).json({
      error: 'registration_unavailable',
      message: 'No se pudo iniciar el registro.',
    });
  }
});

app.post('/register/confirm', async (req, res) => {
  try {
    const result = await enviarAPI('/overlay/register/confirm', {
      ...req.body,
      clientIp: req.ip || req.socket.remoteAddress || 'unknown',
    }, 30000);
    if (result.retryAfter) res.set('Retry-After', result.retryAfter);
    res.set('Cache-Control', 'no-store');
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('[Registro] No se pudo reenviar la confirmación a la API:', error.message);
    reportarError(error, req, res, {
      accion: 'reenviar_confirmacion_registro',
      codigo: 'api_request_failed',
      estadoHttp: 502,
    });
    return res.status(502).json({
      error: 'registration_unavailable',
      message: 'No se pudo confirmar el registro. Inténtalo de nuevo.',
    });
  }
});
app.get('/manifest.webmanifest', (req, res) =>
  res.sendFile(path.join(pwaDirectory, 'manifest.webmanifest')));
app.get('/service-worker.js', (req, res) => {
  res.set('Service-Worker-Allowed', '/');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(pwaDirectory, 'service-worker.js'));
});
app.use('/icons', express.static(path.join(pwaDirectory, 'icons')));
app.post('/resolve', async (req, res) => {
  const usuario = String(req.body?.usuario || '').trim().replace(/^@/, '').toLowerCase();
  if (!usuario || /\s/.test(usuario)) {
    res.locals.motivoValidacion = 'usuario_invalido';
    return res.status(400).json({ error: 'usuario inválido' });
  }
  try {
    const result = await enviarAPI('/overlay/resolve', { usuario });
    res.set('Cache-Control', 'no-store');
    res.locals.motivoValidacion = result.status === 200
      ? 'acceso_valido'
      : result.body?.error === 'expired'
        ? 'plazo_vencido'
        : result.body?.error === 'inactive'
          ? 'usuario_inexistente_o_inactivo'
          : 'error_consultando_api';
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error(`[${usuario}] error resolviendo usuario mediante la API:`, error.message);
    res.locals.motivoValidacion = 'error_consultando_api';
    reportarError(error, req, res, {
      accion: 'resolver_usuario',
      codigo: 'api_request_failed',
      usuario,
      estadoHttp: 502,
    });
    return res.status(502).json({ error: 'No se pudo consultar el usuario en la API' });
  }
});

app.get('/voice/status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  return res.json({
    status: 'ok',
    engine: 'Piper / espeak-ng',
    voice: LOCAL_TTS_VOICE,
    voices: spanishVoices,
  });
});

function normalizarUsuarioVoz(value) {
  const username = String(value || '').trim().replace(/^@/, '').toLowerCase();
  return /^[a-z0-9._]{2,24}$/.test(username) ? username : null;
}

app.get('/voice/preferences', async (req, res) => {
  const username = normalizarUsuarioVoz(req.query.username);
  if (!username) return res.status(400).json({ error: 'Usuario inválido.' });

  try {
    const validation = await enviarAPI('/overlay/resolve', { usuario: username });
    if (validation.status !== 200) {
      return res.status(validation.status === 403 ? 403 : 400)
        .json({ error: 'El usuario del overlay no está autorizado.' });
    }
    res.set('Cache-Control', 'no-store');
    return res.json(getVoicePreferences(username, spanishVoices, LOCAL_TTS_VOICE));
  } catch (error) {
    console.error('[Voz] No se pudieron cargar las preferencias:', error.message);
    reportarError(error, req, res, {
      accion: 'leer_preferencias_voz',
      codigo: 'api_request_failed',
      usuario: username,
      estadoHttp: 502,
    });
    return res.status(502).json({ error: 'No se pudieron cargar las preferencias de voz.' });
  }
});

app.put('/voice/preferences', async (req, res) => {
  const username = normalizarUsuarioVoz(req.body?.username);
  const { voice1, voice2, activeVoice } = req.body || {};
  if (!username || !spanishVoices.includes(voice1) || !spanishVoices.includes(voice2)
    || ![0, 1, 2].includes(activeVoice)) {
    return res.status(400).json({ error: 'Las preferencias de voz no son válidas.' });
  }

  let validation;
  try {
    validation = await enviarAPI('/overlay/resolve', { usuario: username });
  } catch (error) {
    console.error('[Voz] No se pudo validar el usuario para guardar preferencias:', error.message);
    reportarError(error, req, res, {
      accion: 'guardar_preferencias_voz',
      codigo: 'api_request_failed',
      usuario: username,
      estadoHttp: 502,
    });
    return res.status(502).json({ error: 'No se pudieron guardar las preferencias de voz.' });
  }
  if (validation.status !== 200) {
    return res.status(validation.status === 403 ? 403 : 400)
      .json({ error: 'El usuario del overlay no está autorizado.' });
  }

  try {
    const preferences = setVoicePreferences(username, { voice1, voice2, activeVoice });
    res.set('Cache-Control', 'no-store');
    return res.json(preferences);
  } catch (error) {
    console.error('[Voz] No se pudieron guardar las preferencias:', error.message);
    reportarError(error, req, res, {
      accion: 'guardar_preferencias_voz',
      codigo: 'voice_preferences_write_failed',
      usuario: username,
      estadoHttp: 500,
    });
    return res.status(500).json({ error: 'No se pudieron guardar las preferencias de voz.' });
  }
});

app.post('/voice/tts', async (req, res) => {
  const username = normalizarUsuarioVoz(req.body?.username);
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!username || !text
    || (req.body?.voice !== undefined && typeof req.body.voice !== 'string')) {
    return res.status(400).json({ error: 'Usuario, texto o voz inválidos.' });
  }
  const preferences = getVoicePreferences(username, spanishVoices, LOCAL_TTS_VOICE);
  if (req.body.voice === undefined && preferences.activeVoice === 0) {
    return res.status(409).json({ error: 'La lectura de voz está desactivada.' });
  }
  const voice = req.body.voice === undefined
    ? preferences[`voice${preferences.activeVoice}`]
    : req.body.voice;
  if (typeof voice !== 'string' || !spanishVoices.includes(voice)) {
    return res.status(400).json({ error: 'Usuario, texto o voz inválidos.' });
  }

  let workDir;
  let modelPath;
  try {
    const validation = await enviarAPI('/overlay/resolve', { usuario: username });
    if (validation.status !== 200) {
      return res.status(validation.status === 403 ? 403 : 400)
        .json({ error: 'El usuario del overlay no está autorizado.' });
    }

    workDir = await mkdtemp(path.join(os.tmpdir(), 'overlay-voice-'));
    const audioPath = path.join(workDir, 'voz.wav');
    if (piperModels[voice]) {
      modelPath = piperModels[voice];
      if (!fs.existsSync(modelPath) || !fs.existsSync(`${modelPath}.json`)) {
        throw createVoiceModelError(
          'voice_model_missing',
          `No se encontró el modelo local para la voz ${voice}.`,
        );
      }
      if (isGitLfsPointer(modelPath)) {
        throw createVoiceModelError(
          'voice_model_lfs_pointer',
          'El modelo es un puntero Git LFS sin descargar.',
        );
      }
      const inputPath = path.join(workDir, 'texto.txt');
      await writeFile(inputPath, text, 'utf8');
      try {
        await execFileAsync(PIPER_BIN, [
          '-m', modelPath,
          '-i', inputPath,
          '-f', audioPath,
          '--length-scale', '1.08',
          '--sentence-silence', '0.2',
        ], { maxBuffer: 1024 * 1024, timeout: 60000 });
      } catch (error) {
        const detail = `${error.message}\n${error.stderr || ''}`;
        if (/InvalidProtobuf|Protobuf parsing failed|Load model from .*\.onnx failed/i.test(detail)) {
          throw createVoiceModelError(
            'voice_model_invalid',
            'Piper rechazó el modelo ONNX; verifica que Git LFS descargó el archivo completo.',
          );
        }
        throw error;
      }
    } else {
      await execFileAsync('espeak-ng', ['-v', voice, '-w', audioPath, text], {
        maxBuffer: 1024 * 1024,
        timeout: 60000,
      });
    }

    const audio = await readFile(audioPath);
    res.set({
      'Content-Type': 'audio/wav',
      'Content-Length': audio.length,
      'Cache-Control': 'no-store',
    });
    return res.send(audio);
  } catch (error) {
    const modelUnavailable = typeof error.code === 'string' && error.code.startsWith('voice_model_');
    const statusCode = modelUnavailable ? 503 : 502;
    if (modelUnavailable) {
      console.error(
        `[Voz] Modelo no disponible: voz=${voice} archivo=${path.basename(modelPath || 'desconocido')} codigo=${error.code} detalle=${error.message}`,
      );
    } else {
      console.error(`[Voz] No se pudo generar el audio (voz=${voice}):`, error.message);
    }
    reportarError(error, req, res, {
      accion: 'generar_audio',
      codigo: modelUnavailable ? error.code : 'voice_generation_failed',
      usuario: username,
      estadoHttp: statusCode,
    });
    return res.status(statusCode).json({
      error: modelUnavailable ? 'El modelo de voz no está disponible.' : 'No se pudo generar el audio.',
      code: modelUnavailable ? error.code : 'voice_generation_failed',
      details: modelUnavailable
        ? error.message
        : 'Error interno al generar el audio. Consulta los registros del servidor.',
    });
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
});

io.use(async (socket, next) => {
  const usuario = String(socket.handshake.auth?.username || '').trim().replace(/^@/, '').toLowerCase();
  if (!usuario || /\s/.test(usuario)) return next(new Error('Usuario inválido'));

  try {
    const result = await enviarAPI('/overlay/resolve', { usuario });
    if (result.status === 403 && result.body?.error === 'expired') return next(new Error('expired'));
    if (result.status === 403 && result.body?.error === 'inactive') {
      return next(new Error('Usuario no activo o sin pago vigente'));
    }
    if (result.status !== 200) return next(new Error('No se pudo validar usuario'));

    socket.data.user = usuario;
    socket.data.apiUrl = normalizarUrl(API_URL);
    return next();
  } catch (error) {
    reportarError(error, null, null, {
      accion: 'validar_usuario_socket',
      codigo: 'api_request_failed',
      usuario,
    });
    return next(new Error('No se pudo validar usuario'));
  }
});

io.on('connection', (socket) => {
  const { user, apiUrl } = socket.data;
  const apiSocket = connectToApi(apiUrl, {
    auth: { username: user, gatewayKey: OVERLAY_GATEWAY_KEY },
  });
  socket.emit('gateway_status', { state: 'connecting' });

  apiSocket.on('connect', () => {
    socket.emit('gateway_status', { state: 'connected' });
  });
  apiSocket.on('connect_error', (error) => {
    errorReporter.report(error, { accion: 'conectar_api_overlay', usuario: user });
    socket.emit('gateway_status', {
      state: 'error',
      message: 'No se pudo conectar al servicio en vivo.',
    });
  });
  apiSocket.on('tiktok', (event) => {
    if (event && event.user === user) socket.emit('tiktok', event);
  });
  apiSocket.on('disconnect', () => {
    socket.emit('gateway_status', { state: 'disconnected' });
  });
  socket.on('disconnect', () => apiSocket.disconnect());
});
app.get('/_plantilla/:slug', (req, res, next) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!listOverlayTemplates().includes(slug)) return res.sendStatus(404);
  const template = getOverlayTemplate('carrera-pais-1');
  if (!template) return res.sendStatus(503);
  return sendOverlayTemplate(template, slug, res, next);
});

function sendOverlayTemplate(template, slug, res, next) {
  fs.readFile(template, 'utf8', (error, html) => {
    if (error) return next(error);
    const preferences = getOverlayPreferences(slug);
    const audioUnlockScript = '<script src="/overlay-audio-unlock.js"></script>';
    const headTag = /<head\b[^>]*>/i;
    const bodyTag = /<body\b[^>]*>/i;
    if (headTag.test(html)) {
      html = html.replace(headTag, (tag) => `${tag}${audioUnlockScript}`);
    } else if (bodyTag.test(html)) {
      html = html.replace(bodyTag, (tag) => `${tag}${audioUnlockScript}`);
    } else {
      html = `${audioUnlockScript}${html}`;
    }
    if (preferences.indicatorEnabled) {
      const chromeScript = `<script src="/overlay-chrome.js" data-slug="${slug}" data-indicator="true"></script>`;
      const bodyEndTag = /<\/body\s*>/i;
      html = bodyEndTag.test(html)
        ? html.replace(bodyEndTag, `${chromeScript}</body>`)
        : `${html}${chromeScript}`;
    }
    res.set('Cache-Control', 'no-cache');
    res.set('X-Overlay-Template', 'true');
    return res.type('html').send(html);
  });
}

app.use('/:slug', (req, res, next) => {
  const template = getOverlayTemplate(req.params.slug);
  if (!template) return res.sendStatus(404);
  if (req.path === '/' || req.path.toLowerCase() === '/index.html') {
    return sendOverlayTemplate(template, req.params.slug, res, next);
  }

  const assetsDirectory = getOverlayAssetsDirectory(req.params.slug);
  if (!assetsDirectory || !fs.existsSync(assetsDirectory)) return res.sendStatus(404);
  res.set('X-Overlay-Template', 'true');
  return express.static(assetsDirectory)(req, res, next);
});

function normalizarUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error('Error HTTP no controlado en overlays:', error.stack || error.message || error);
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600
    ? error.status
    : 500;
  reportarError(error, req, res, { accion: 'http_unhandled', estadoHttp: status });
  return res.status(status).json({ error: status === 413 ? 'request_too_large' : 'internal_error' });
});

server.listen(PORT, HOST, () => {
  console.log(`Servidor de overlays en puerto ${PORT}`);
  if (!normalizarUrl(API_URL)) console.warn('Configura API_URL para conectar el overlay con la API');
});
