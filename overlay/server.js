require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { io: connectToApi } = require('socket.io-client');
const { Client, LocalAuth } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const {
  getOverlayAssetsDirectory,
  getOverlayTemplate,
  listOverlayTemplates,
} = require('./templates');
const { createErrorReporter } = require('./error-reporter');

const PORT = Number(process.env.OVERLAY_PORT || 8080);
const { GAS_API_URL, GAS_API_KEY, OVERLAY_GATEWAY_KEY } = process.env;
if (!OVERLAY_GATEWAY_KEY) throw new Error('Configura OVERLAY_GATEWAY_KEY en .env');
const pwaDirectory = path.join(__dirname, 'pwa');
const OTP_LIFETIME_MS = 5 * 60 * 1000;
const OTP_CHALLENGE_RETENTION_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_RATE_WINDOW_MS = 60 * 60 * 1000;
const OTP_PHONE_SEND_LIMIT = 3;
const OTP_IP_SEND_LIMIT = 10;
const OTP_MAX_ATTEMPTS = 5;
const REGISTRATION_AUDIT_COOLDOWN_MS = 5 * 60 * 1000;
const REGISTRATION_AUDIT_MAX_PER_HOUR = 500;
const app = express();
const errorReporter = createErrorReporter({
  source: 'overlay',
  secrets: [GAS_API_KEY, OVERLAY_GATEWAY_KEY],
});
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 10000,
  pingTimeout: 20000,
});
const whatsapp = new Client({
  authStrategy: new LocalAuth({
    clientId: 'registration',
    dataPath: path.join(__dirname, '.wwebjs_auth'),
  }),
  puppeteer: {
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-sandbox', '--disable-setuid-sandbox'],
  },
});
const registrationChallenges = new Map();
const registrationSendAttempts = new Map();
const auditAttempts = new Map();
let registrationAuditTimes = [];
const otpSecret = crypto.randomBytes(32);
let whatsappReady = false;
let whatsappState = 'starting';
let whatsappQrDataUrl = null;
const sentWhatsappMessages = [];
const WHATSAPP_HISTORY_LIMIT = 100;

whatsapp.on('qr', (qr) => {
  whatsappState = 'qr';
  whatsappQrDataUrl = null;
  void QRCode.toDataURL(qr).then((dataUrl) => {
    whatsappQrDataUrl = dataUrl;
  }).catch((error) => {
    whatsappState = 'error';
    console.error('[WhatsApp] No se pudo generar el QR para el panel:', error.message);
  });
});
whatsapp.on('ready', () => {
  whatsappReady = true;
  whatsappState = 'connected';
  whatsappQrDataUrl = null;
  console.info('[WhatsApp] Sesión de registro conectada.');
});
whatsapp.on('auth_failure', (message) => {
  whatsappReady = false;
  whatsappState = 'auth_failure';
  whatsappQrDataUrl = null;
  console.error('[WhatsApp] Falló la autenticación:', message);
});
whatsapp.on('disconnected', (reason) => {
  whatsappReady = false;
  whatsappState = 'disconnected';
  whatsappQrDataUrl = null;
  console.error('[WhatsApp] Sesión desconectada:', reason);
});
void whatsapp.initialize().catch((error) => {
  whatsappState = 'error';
  console.error('[WhatsApp] No se pudo iniciar el cliente:', error.message);
});

setInterval(limpiarEstadoRegistro, 60 * 1000).unref();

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

function coincideClaveOverlay(value) {
  const recibida = Buffer.from(String(value || ''));
  const esperada = Buffer.from(OVERLAY_GATEWAY_KEY);
  return recibida.length === esperada.length && crypto.timingSafeEqual(recibida, esperada);
}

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

function validarDatosRegistro(body) {
  const usuario = String(body?.usuario || '').trim().replace(/^@/, '').toLowerCase();
  const whatsapp = String(body?.whatsapp || '').trim();
  const pais = String(body?.pais || '').trim().toUpperCase();
  const ubicacion = body?.geolocalizacion;
  const latitude = Number(ubicacion?.latitude);
  const longitude = Number(ubicacion?.longitude);
  if (!/^[a-z0-9._]{2,24}$/.test(usuario)
    || !/^\+[1-9]\d{6,14}$/.test(whatsapp)
    || !/^[A-Z]{2}$/.test(pais)
    || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    return null;
  }
  return {
    usuario,
    whatsapp,
    pais,
    geolocalizacion: {
      latitude,
      longitude,
      accuracy: Number.isFinite(Number(ubicacion.accuracy)) ? Number(ubicacion.accuracy) : null,
      timestamp: Number.isFinite(Number(ubicacion.timestamp)) ? Number(ubicacion.timestamp) : null,
    },
  };
}

async function enviarGAS(datos) {
  const response = await fetch(GAS_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...datos, apiKey: GAS_API_KEY }),
  });
  if (!response.ok) throw new Error(`GAS respondió HTTP ${response.status}`);
  return response.json();
}

function obtenerIpCliente(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function resumirIp(ip) {
  return crypto.createHmac('sha256', otpSecret).update(String(ip)).digest('hex').slice(0, 16);
}

function enmascararWhatsapp(whatsapp) {
  return `***${String(whatsapp).replace(/\D/g, '').slice(-4)}`;
}

function hashCodigo(verificationId, codigo) {
  return crypto.createHmac('sha256', otpSecret)
    .update(`${verificationId}:${codigo}`)
    .digest('hex');
}

function codigoCoincide(verificationId, codigo, codigoGuardado) {
  if (!/^\d{6}$/.test(codigo)) return false;
  const recibido = Buffer.from(hashCodigo(verificationId, codigo), 'hex');
  const guardado = Buffer.from(codigoGuardado, 'hex');
  return recibido.length === guardado.length && crypto.timingSafeEqual(recibido, guardado);
}

function obtenerIntentosRecientes(key, now = Date.now()) {
  const recent = (registrationSendAttempts.get(key) || [])
    .filter((timestamp) => timestamp > now - OTP_RATE_WINDOW_MS);
  if (recent.length) registrationSendAttempts.set(key, recent);
  else registrationSendAttempts.delete(key);
  return recent;
}

function reservarEnvioCodigo(whatsappNumber, ip) {
  const now = Date.now();
  const phoneKey = `phone:${whatsappNumber}`;
  const ipKey = `ip:${ip}`;
  const phoneAttempts = obtenerIntentosRecientes(phoneKey, now);
  const ipAttempts = obtenerIntentosRecientes(ipKey, now);
  if (phoneAttempts.length && now - phoneAttempts[phoneAttempts.length - 1] < OTP_RESEND_COOLDOWN_MS) {
    return {
      tipo: 'limite_numero',
      motivo: 'resend_cooldown',
      retryAfterMs: OTP_RESEND_COOLDOWN_MS - (now - phoneAttempts[phoneAttempts.length - 1]),
    };
  }
  if (phoneAttempts.length >= OTP_PHONE_SEND_LIMIT) {
    return {
      tipo: 'limite_numero',
      motivo: 'hourly_phone_send_limit',
      retryAfterMs: phoneAttempts[0] + OTP_RATE_WINDOW_MS - now,
    };
  }
  if (ipAttempts.length >= OTP_IP_SEND_LIMIT) {
    return {
      tipo: 'limite_ip',
      motivo: 'hourly_ip_send_limit',
      retryAfterMs: ipAttempts[0] + OTP_RATE_WINDOW_MS - now,
    };
  }
  if ((!registrationSendAttempts.has(phoneKey) || !registrationSendAttempts.has(ipKey))
    && registrationSendAttempts.size >= 10000) {
    return {
      tipo: 'limite_global',
      motivo: 'rate_limit_capacity',
      retryAfterMs: OTP_RATE_WINDOW_MS,
    };
  }
  registrationSendAttempts.set(phoneKey, [...phoneAttempts, now]);
  registrationSendAttempts.set(ipKey, [...ipAttempts, now]);
  return null;
}

async function registrarFalloRegistro({ tipo, usuario, whatsapp, ip, motivo }) {
  const now = Date.now();
  const ipHash = resumirIp(ip);
  const auditKey = `${tipo}:${ipHash}`;
  const previous = auditAttempts.get(auditKey) || 0;
  if (now - previous < REGISTRATION_AUDIT_COOLDOWN_MS) return;
  registrationAuditTimes = registrationAuditTimes
    .filter((timestamp) => timestamp > now - OTP_RATE_WINDOW_MS);
  if (registrationAuditTimes.length >= REGISTRATION_AUDIT_MAX_PER_HOUR) {
    console.error('[Registro] Se alcanzó el límite horario de auditorías en RegistroError.');
    return;
  }
  auditAttempts.set(auditKey, now);
  registrationAuditTimes.push(now);
  try {
    const result = await enviarGAS({
      accion: 'registrar_error_registro',
      registro: {
        fechaHora: new Date().toISOString(),
        tipo,
        usuario,
        whatsapp: enmascararWhatsapp(whatsapp),
        ipHash,
        motivo,
      },
    });
    if (!result || result.ok !== true) {
      throw new Error('GAS no confirmó el registro del intento fallido');
    }
  } catch (error) {
    console.error('[Registro] No se pudo guardar el intento fallido en RegistroError:', error.message);
  }
}

function limpiarEstadoRegistro() {
  const now = Date.now();
  registrationChallenges.forEach((challenge, id) => {
    if (challenge.expiresAt + OTP_CHALLENGE_RETENTION_MS <= now) registrationChallenges.delete(id);
  });
  registrationSendAttempts.forEach((timestamps, key) => {
    const recent = timestamps.filter((timestamp) => timestamp > now - OTP_RATE_WINDOW_MS);
    if (recent.length) registrationSendAttempts.set(key, recent);
    else registrationSendAttempts.delete(key);
  });
  auditAttempts.forEach((timestamp, key) => {
    if (timestamp <= now - REGISTRATION_AUDIT_COOLDOWN_MS) auditAttempts.delete(key);
  });
  registrationAuditTimes = registrationAuditTimes
    .filter((timestamp) => timestamp > now - OTP_RATE_WINDOW_MS);
}

app.get('/favicon.ico', (req, res) => res.sendStatus(204));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/overlay-client.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'overlay-client.js'));
});
app.get('/__overlays.json', (req, res) => res.json(listOverlayTemplates()));
app.get('/internal/whatsapp', (req, res) => {
  if (!coincideClaveOverlay(req.headers['x-overlay-gateway-key'])) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const phone = whatsappReady ? whatsapp.info?.wid?.user : null;
  res.set('Cache-Control', 'no-store');
  return res.json({
    state: whatsappState,
    phone: phone ? `+${phone}` : null,
    qr: whatsappQrDataUrl,
    messages: sentWhatsappMessages,
  });
});
app.post('/register/request-code', async (req, res) => {
  const registro = validarDatosRegistro(req.body);
  if (!registro) {
    return res.status(400).json({
      error: 'invalid_input',
      message: 'Revisa el usuario, el número de WhatsApp y la ubicación.',
    });
  }
  if (!GAS_API_URL || !GAS_API_KEY) {
    return res.status(503).json({ error: 'gas_unconfigured', message: 'El registro no está disponible por el momento.' });
  }
  if (!whatsappReady) {
    return res.status(503).json({ error: 'whatsapp_unavailable', message: 'El envío de códigos no está disponible por el momento.' });
  }

  const ip = obtenerIpCliente(req);
  const limite = reservarEnvioCodigo(registro.whatsapp, ip);
  if (limite) {
    await registrarFalloRegistro({
      tipo: limite.tipo,
      usuario: registro.usuario,
      whatsapp: registro.whatsapp,
      ip,
      motivo: limite.motivo,
    });
    res.set('Retry-After', String(Math.ceil(limite.retryAfterMs / 1000)));
    return res.status(429).json({
      error: 'rate_limited',
      message: 'Espera antes de solicitar otro código.',
    });
  }

  try {
    const disponibilidad = await enviarGAS({ accion: 'verificar_registro', usuario: registro.usuario });
    if (disponibilidad?.error === 'invalid_action') {
      return res.status(503).json({
        error: 'gas_deployment_outdated',
        message: 'Actualiza el despliegue de GAS para habilitar la confirmación de registro.',
      });
    }
    if (disponibilidad?.error === 'invalid_input') {
      return res.status(400).json({ error: 'invalid_input', message: 'El usuario no es válido.' });
    }
    if (disponibilidad?.error === 'sheet_unavailable') {
      return res.status(503).json({ error: 'registration_unavailable', message: 'No se pudo consultar la hoja de usuarios.' });
    }
    if (disponibilidad?.disponible === false) {
      return res.status(409).json({
        error: 'user_exists',
        message: 'Este usuario ya está registrado o no se puede registrar.',
      });
    }
    if (!disponibilidad || disponibilidad.disponible !== true) {
      throw new Error('GAS devolvió una respuesta incompleta al comprobar el usuario');
    }
  } catch (error) {
    console.error('[Registro] No se pudo comprobar la disponibilidad del usuario:', error.message);
    return res.status(502).json({ error: 'registration_unavailable', message: 'No se pudo iniciar el registro.' });
  }

  const verificationId = crypto.randomUUID();
  const codigo = String(crypto.randomInt(100000, 1000000));
  const challenge = {
    ...registro,
    codeHash: hashCodigo(verificationId, codigo),
    expiresAt: Date.now() + OTP_LIFETIME_MS,
    attempts: 0,
    processing: false,
  };
  for (const [id, pending] of registrationChallenges) {
    if (pending.whatsapp === registro.whatsapp) registrationChallenges.delete(id);
  }
  registrationChallenges.set(verificationId, challenge);

  try {
    const numero = registro.whatsapp.replace(/\D/g, '');
    const text = `Tu código para confirmar el registro del overlay es: ${codigo}. Vence en 5 minutos. No lo compartas.`;
    await whatsapp.sendMessage(`${numero}@c.us`, text);
    sentWhatsappMessages.unshift({
      sentAt: new Date().toISOString(),
      recipient: enmascararWhatsapp(registro.whatsapp),
      text: text.replace(/\d{6}/g, '******'),
    });
    if (sentWhatsappMessages.length > WHATSAPP_HISTORY_LIMIT) {
      sentWhatsappMessages.length = WHATSAPP_HISTORY_LIMIT;
    }
  } catch (error) {
    registrationChallenges.delete(verificationId);
    console.error('[WhatsApp] No se pudo enviar el código de registro:', error.message);
    await registrarFalloRegistro({
      tipo: 'envio_fallido',
      usuario: registro.usuario,
      whatsapp: registro.whatsapp,
      ip,
      motivo: 'whatsapp_send_failed',
    });
    return res.status(503).json({ error: 'whatsapp_send_failed', message: 'No se pudo enviar el código. Inténtalo más tarde.' });
  }

  res.set('Cache-Control', 'no-store');
  return res.status(202).json({
    verificationId,
    message: 'Enviamos un código de 6 dígitos a tu WhatsApp.',
  });
});

app.post('/register/confirm', async (req, res) => {
  const verificationId = String(req.body?.verificationId || '');
  const codigo = String(req.body?.codigo || '').trim();
  if (!/^[\da-f-]{36}$/i.test(verificationId)) {
    return res.status(400).json({ error: 'invalid_verification', message: 'Solicita un código nuevo.' });
  }

  const challenge = registrationChallenges.get(verificationId);
  if (!challenge) {
    return res.status(410).json({ error: 'verification_expired', message: 'El código venció. Solicita uno nuevo.' });
  }
  const ip = obtenerIpCliente(req);
  if (Date.now() >= challenge.expiresAt) {
    registrationChallenges.delete(verificationId);
    await registrarFalloRegistro({
      tipo: 'codigo_vencido',
      usuario: challenge.usuario,
      whatsapp: challenge.whatsapp,
      ip,
      motivo: 'verification_expired',
    });
    return res.status(410).json({ error: 'verification_expired', message: 'El código venció. Solicita uno nuevo.' });
  }
  if (challenge.processing) {
    return res.status(409).json({ error: 'verification_in_progress', message: 'La confirmación ya está en curso.' });
  }

  challenge.processing = true;
  if (!codigoCoincide(verificationId, codigo, challenge.codeHash)) {
    challenge.attempts += 1;
    const agotado = challenge.attempts >= OTP_MAX_ATTEMPTS;
    if (agotado) registrationChallenges.delete(verificationId);
    try {
      await registrarFalloRegistro({
        tipo: agotado ? 'intentos_agotados' : 'codigo_incorrecto',
        usuario: challenge.usuario,
        whatsapp: challenge.whatsapp,
        ip,
        motivo: agotado ? 'maximum_code_attempts_reached' : 'verification_code_mismatch',
      });
    } finally {
      challenge.processing = false;
    }
    return res.status(agotado ? 429 : 400).json({
      error: agotado ? 'attempts_exceeded' : 'invalid_code',
      message: agotado
        ? 'Se agotaron los intentos. Solicita un código nuevo.'
        : 'El código no coincide.',
    });
  }

  try {
    const result = await enviarGAS({
      accion: 'registrar_prueba',
      usuario: challenge.usuario,
      whatsapp: challenge.whatsapp,
      pais: challenge.pais,
      geolocalizacion: challenge.geolocalizacion,
    });
    if (result?.error === 'duplicate') {
      registrationChallenges.delete(verificationId);
      await registrarFalloRegistro({
        tipo: 'usuario_duplicado',
        usuario: challenge.usuario,
        whatsapp: challenge.whatsapp,
        ip,
        motivo: 'registration_conflict',
      });
      return res.status(409).json({
        error: 'user_exists',
        message: 'Este usuario ya está registrado. Si tienes tu enlace, ábrelo para continuar.',
      });
    }
    if (result?.error === 'invalid_action') {
      return res.status(503).json({
        error: 'gas_deployment_outdated',
        message: 'La versión publicada de GAS aún no permite completar el registro.',
      });
    }
    if (result?.error === 'invalid_input') {
      registrationChallenges.delete(verificationId);
      return res.status(400).json({ error: 'invalid_input', message: 'Revisa los datos del registro.' });
    }
    if (result?.error === 'config_incomplete') {
      return res.status(503).json({ error: 'registration_unconfigured', message: 'El servicio de registro no está configurado.' });
    }
    if (result?.error === 'server_error') {
      return res.status(502).json({
        error: 'gas_sheet_error',
        message: 'No se pudo guardar el registro. Inténtalo de nuevo más tarde.',
      });
    }
    if (result === false) {
      return res.status(502).json({ error: 'gas_auth_error', message: 'GAS rechazó la solicitud.' });
    }
    if (!result || result.ok !== true || result.activo !== true) {
      return res.status(502).json({ error: 'registration_failed', message: 'No se pudo completar el registro.' });
    }

    const url = normalizarUrl(result.url);
    if (!url || !normalizarUrl(result.api_url)) {
      throw new Error('GAS devolvió URLs incompletas');
    }
    registrationChallenges.delete(verificationId);
    res.set('Cache-Control', 'no-store');
    return res.status(201).json({
      usuario: challenge.usuario,
      vence: result.vence,
      url,
    });
  } catch (error) {
    console.error('[Registro] No se pudo guardar la cuenta después de verificar el código:', error.message);
    reportarError(error, req, res, {
      accion: 'confirmar_registro',
      codigo: 'registration_failed',
      usuario: challenge.usuario,
      estadoHttp: 502,
    });
    return res.status(502).json({
      error: 'registration_unavailable',
      message: 'No se pudo guardar el registro. Puedes volver a confirmar con el mismo código.',
    });
  } finally {
    challenge.processing = false;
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
    const result = await validarUsuarioGAS(usuario);
    if (result.error === 'gas_unconfigured') {
      res.locals.motivoValidacion = 'gas_no_configurado';
      return res.status(503).json({ error: 'Configuración GAS incompleta en el servidor de overlays' });
    }
    if (result.error === 'inactive') {
      res.locals.motivoValidacion = 'usuario_inexistente_o_inactivo';
      return res.status(403).json({ error: 'Usuario no activo o sin pago vigente' });
    }
    if (result.error === 'expired') {
      res.locals.motivoValidacion = 'plazo_vencido';
      return res.status(403).json({
        error: 'expired',
        message: 'Tu período de prueba o servicio venció. Escríbenos por WhatsApp para solicitar una ampliación.',
      });
    }
    if (result.error === 'invalid_response') {
      res.locals.motivoValidacion = 'respuesta_gas_incompleta';
      return res.status(502).json({ error: 'GAS devolvió una configuración incompleta' });
    }

    res.locals.motivoValidacion = 'acceso_valido';
    res.set('Cache-Control', 'no-store');
    return res.json({ usuario, vence: result.vence });
  } catch (error) {
    console.error(`[${usuario}] error resolviendo configuración en GAS:`, error.message);
    res.locals.motivoValidacion = 'error_consultando_gas';
    reportarError(error, req, res, {
      accion: 'resolver_usuario',
      codigo: 'gas_request_failed',
      usuario,
      estadoHttp: 502,
    });
    return res.status(502).json({ error: 'No se pudo consultar la configuración en GAS' });
  }
});

io.use(async (socket, next) => {
  const usuario = String(socket.handshake.auth?.username || '').trim().replace(/^@/, '').toLowerCase();
  if (!usuario || /\s/.test(usuario)) return next(new Error('Usuario inválido'));

  try {
    const result = await validarUsuarioGAS(usuario);
    if (result.error === 'expired') return next(new Error('expired'));
    if (result.error === 'inactive') return next(new Error('Usuario no activo o sin pago vigente'));
    if (result.error) return next(new Error('No se pudo validar usuario'));

    socket.data.user = usuario;
    socket.data.apiUrl = result.apiUrl;
    return next();
  } catch (error) {
    reportarError(error, null, null, {
      accion: 'validar_usuario_socket',
      codigo: 'gas_request_failed',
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
app.get('/_plantilla/:slug', (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!listOverlayTemplates().includes(slug)) return res.sendStatus(404);
  const template = getOverlayTemplate('carrera-pais-1');
  if (!template) return res.sendStatus(503);
  res.set('X-Overlay-Template', 'true');
  return res.sendFile(template);
});
app.use('/:slug', (req, res, next) => {
  const template = getOverlayTemplate(req.params.slug);
  if (!template) return res.sendStatus(404);
  if (req.path === '/' || req.path.toLowerCase() === '/index.html') {
    res.set('X-Overlay-Template', 'true');
    return res.sendFile(template);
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

async function validarUsuarioGAS(usuario) {
  if (!GAS_API_URL || !GAS_API_KEY) return { error: 'gas_unconfigured' };

  const response = await fetch(GAS_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usuario, apiKey: GAS_API_KEY }),
  });
  if (!response.ok) throw new Error(`GAS respondió HTTP ${response.status}`);
  const result = await response.json();
  if (result === false) return { error: 'inactive' };
  if (result?.error === 'expired') return { error: 'expired' };

  const apiUrl = normalizarUrl(result?.api_url);
  const vence = new Date(`${result?.vence}T00:00:00`);
  if (result?.activo !== true || !Number.isFinite(vence.getTime()) || !apiUrl) {
    return { error: 'invalid_response' };
  }

  return { apiUrl, vence: result.vence };
}

async function inicializarHojasGAS() {
  const response = await fetch(GAS_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accion: 'inicializar', apiKey: GAS_API_KEY }),
  });
  if (!response.ok) throw new Error(`GAS respondió HTTP ${response.status}`);
  const result = await response.json();
  if (!result || result.ok !== true || !Array.isArray(result.hojas)) {
    throw new Error('GAS no confirmó la inicialización de las hojas');
  }
  console.log(`[GAS] Hojas verificadas: ${result.hojas.join(', ')}`);
}

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error('Error HTTP no controlado en overlays:', error.stack || error.message || error);
  reportarError(error, req, res, { accion: 'http_unhandled', estadoHttp: 500 });
  return res.status(500).json({ error: 'internal_error' });
});

server.listen(PORT, () => {
  console.log(`Servidor de overlays en puerto ${PORT}`);
  if (!GAS_API_URL || !GAS_API_KEY) {
    console.warn('Configura GAS_API_URL y GAS_API_KEY para verificar las hojas de Sheets');
    return;
  }
  void inicializarHojasGAS().catch((error) => {
    console.error('[GAS] No se pudieron verificar/inicializar las hojas:', error.message);
    errorReporter.report(error, { accion: 'inicializar_hojas' });
  });
});
