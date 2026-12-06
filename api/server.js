require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const {
  IsLiveRouteConfig,
  RouteConfig,
  RoomIdRouteConfig,
  TikTokLiveConnection,
} = require('tiktok-live-connector');
const { createErrorReporter } = require('./error-reporter');
const {
  configureLocalSignerRoutes,
  startLocalTikTokSigner,
} = require('./local-tiktok-signer');

const {
  PORT = 80,
  HOST = '0.0.0.0',
  GAS_API_URL,
  GAS_API_KEY,
  EVOLUTION_API_URL = '',
  EVOLUTION_API_KEY = '',
  EVOLUTION_INSTANCE = '',
  SYNC_MS = 60000,
  ADMIN_KEY,
  OVERLAY_GATEWAY_KEY,
  OVERLAY_ORIGINS = '*',
  OVERLAY_TEMPLATES = '',
} = process.env;

if (!ADMIN_KEY) throw new Error('Configura ADMIN_KEY en .env');
if (!OVERLAY_GATEWAY_KEY) throw new Error('Configura OVERLAY_GATEWAY_KEY en .env');

const overlayTemplates = [...new Set(OVERLAY_TEMPLATES.split(',')
  .map((slug) => slug.trim().toLowerCase())
  .filter(Boolean))];
if (overlayTemplates.some((slug) => !/^[a-z0-9][a-z0-9-]*$/.test(slug))) {
  throw new Error('OVERLAY_TEMPLATES solo puede contener slugs con letras, números y guiones');
}

const OTP_LIFETIME_MS = 5 * 60 * 1000;
const OTP_CHALLENGE_RETENTION_MS = 5 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_RATE_WINDOW_MS = 60 * 60 * 1000;
const OTP_PHONE_SEND_LIMIT = 3;
const OTP_IP_SEND_LIMIT = 10;
const OTP_MAX_ATTEMPTS = 5;
const REGISTRATION_AUDIT_COOLDOWN_MS = 5 * 60 * 1000;
const REGISTRATION_AUDIT_MAX_PER_HOUR = 500;
const registrationChallenges = new Map();
const registrationSendAttempts = new Map();
const auditAttempts = new Map();
let registrationAuditTimes = [];
const otpSecret = crypto.randomBytes(32);

const app = express();
const errorReporter = createErrorReporter({
  source: 'api',
  secrets: [GAS_API_KEY, ADMIN_KEY, OVERLAY_GATEWAY_KEY, EVOLUTION_API_KEY],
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
setInterval(limpiarEstadoRegistro, 60 * 1000).unref();
const server = http.createServer(app);
const allowedOverlayOrigins = OVERLAY_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
const io = new Server(server, {
  cors: {
    origin: allowedOverlayOrigins.length === 1 && allowedOverlayOrigins[0] === '*'
      ? '*'
      : allowedOverlayOrigins,
  },
  pingInterval: 10000,
  pingTimeout: 20000,
});

// Namespace del panel admin: recibe TODOS los eventos de todos los usuarios
const adminNs = io.of('/admin');
adminNs.use((socket, next) => {
  if (socket.handshake.auth?.key === ADMIN_KEY) return next();
  errorReporter.report(new Error('no autorizado'), {
    accion: 'socket_admin_auth',
    ruta: '/admin',
    codigo: 'unauthorized',
  });
  return next(new Error('no autorizado'));
});
const stats = new Map(); // user -> { comentarios, regalos, diamantes, likes }
const overlaySockets = new Map(); // user -> active overlay socket id

// Usuarios conocidos: solo se agregan cuando GAS valida una conexión.
const clients = new Map();
let overlayBaseUrl = null;

function reportarError(error, req, res, contexto = {}) {
  if (res) res.locals.errorReported = true;
  errorReporter.report(error, {
    accion: contexto.accion || (req && req.method),
    metodo: req && req.method,
    ruta: req && req.path,
    estadoHttp: contexto.estadoHttp || (res && res.statusCode >= 400 ? res.statusCode : ''),
    codigo: contexto.codigo,
    usuario: contexto.usuario,
    detalle: contexto.detalle,
  });
}

async function enviarGAS(datos) {
  if (!GAS_API_URL || !GAS_API_KEY) {
    throw new Error('Configura GAS_API_URL y GAS_API_KEY en .env');
  }

  const response = await fetch(GAS_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...datos, apiKey: GAS_API_KEY }),
  });
  if (!response.ok) throw new Error(`GAS respondió HTTP ${response.status}`);
  return response.json();
}

async function inicializarHojasGAS() {
  const result = await enviarGAS({ accion: 'inicializar' });
  if (!result || result.ok !== true || !Array.isArray(result.hojas)) {
    throw new Error('GAS no confirmó la inicialización de las hojas');
  }
  overlayBaseUrl = normalizarUrl(result.config?.OVERLAY_URL);
  if (!overlayBaseUrl) throw new Error('GAS no devolvió una URL de overlay válida');
  console.log(`[GAS] Hojas verificadas: ${result.hojas.join(', ')}`);
}

function normalizarUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

async function solicitarAdminOverlay(ruta, method = 'GET', body) {
  if (!overlayBaseUrl) await inicializarHojasGAS();
  const response = await fetch(`${overlayBaseUrl.replace(/\/+$/, '')}${ruta}`, {
    method,
    headers: {
      'x-overlay-gateway-key': OVERLAY_GATEWAY_KEY,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `El overlay respondió HTTP ${response.status}`);
  }
  return data;
}

async function validarUsuarioGAS(user) {
  const result = await enviarGAS({ usuario: user });
  if (result === false || result?.error === 'expired') return null;
  if (!result || typeof result !== 'object' || result.activo !== true) {
    throw new Error('Respuesta inesperada de GAS');
  }

  const vence = new Date(`${result.vence}T00:00:00`);
  const url = normalizarUrl(result.url);
  if (!Number.isFinite(vence.getTime()) || !url) {
    throw new Error('La respuesta de GAS no incluye fecha o URL válidas');
  }

  return { vence, activo: true, habilitado: true, url };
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

function obtenerIpCliente(body, req) {
  const ipInformada = String(body?.clientIp || '').trim().slice(0, 128);
  return ipInformada || req.ip || req.socket.remoteAddress || 'unknown';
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

async function guardarPrueba(registro, ip) {
  const result = await enviarGAS({
    accion: 'registrar_prueba',
    usuario: registro.usuario,
    whatsapp: registro.whatsapp,
    pais: registro.pais,
    geolocalizacion: registro.geolocalizacion,
  });
  if (result?.error === 'duplicate') {
    await registrarFalloRegistro({
      tipo: 'usuario_duplicado',
      usuario: registro.usuario,
      whatsapp: registro.whatsapp,
      ip,
      motivo: 'registration_conflict',
    });
    return {
      status: 409,
      body: {
        error: 'user_exists',
        message: 'Este usuario ya está registrado. Si tienes tu enlace, ábrelo para continuar.',
      },
    };
  }
  if (result?.error === 'invalid_action') {
    return {
      status: 503,
      body: {
        error: 'gas_deployment_outdated',
        message: 'La versión publicada de GAS aún no permite completar el registro.',
      },
    };
  }
  if (result?.error === 'invalid_input') {
    return { status: 400, body: { error: 'invalid_input', message: 'Revisa los datos del registro.' } };
  }
  if (result?.error === 'config_incomplete') {
    return { status: 503, body: { error: 'registration_unconfigured', message: 'El servicio de registro no está configurado.' } };
  }
  if (result?.error === 'server_error') {
    return {
      status: 502,
      body: { error: 'gas_sheet_error', message: 'No se pudo guardar el registro. Inténtalo de nuevo más tarde.' },
    };
  }
  if (result === false) {
    return { status: 502, body: { error: 'gas_auth_error', message: 'GAS rechazó la solicitud.' } };
  }
  if (!result || result.ok !== true || result.activo !== true) {
    return { status: 502, body: { error: 'registration_failed', message: 'No se pudo completar el registro.' } };
  }

  const url = normalizarUrl(result.url);
  if (!url) throw new Error('GAS devolvió una URL incompleta');
  return {
    status: 201,
    body: { usuario: registro.usuario, vence: result.vence, url },
  };
}

// ---------- Gestor de sesiones TikTok ----------
// Cada usuario = su propia conexión + su propia "room" de socket.io => aislados
const sessions = new Map(); // user -> { conn, timer, stopped, connected }

function emitir(user, type, data) {
  const ev = { type, user, data, ts: Date.now() };
  io.to(user).emit('tiktok', ev);
  adminNs.emit('tiktok', ev);
  const st = stats.get(user) || { comentarios: 0, regalos: 0, diamantes: 0, likes: 0 };
  if (type === 'comment') st.comentarios++;
  if (type === 'gift') { st.regalos += data.cantidad || 1; st.diamantes += data.diamantes || 0; }
  if (type === 'like') st.likes += data.likes || 0;
  stats.set(user, st);
}

function identidadUsuario(data) {
  const usuario = data.user || {};
  const imagen = usuario.avatarThumb || usuario.avatarMedium || usuario.avatarLarge;
  return {
    userId: usuario.idStr || usuario.id || data.userId,
    nickname: usuario.nickname || data.nickname,
    uniqueId: usuario.displayId || usuario.uniqueId || data.uniqueId,
    avatar: imagen?.urlList?.[0] || data.profilePictureUrl || null,
  };
}

function conectar(user) {
  const s = sessions.get(user);
  if (!s || s.stopped) return;
  s.state = 'connecting';
  emitir(user, 'status', { live: false, state: s.state });

  const conn = new TikTokLiveConnection(user, {
    processInitialData: false,
    enableExtendedGiftInfo: false,
  });
  s.conn = conn;

  const reintentar = (ms = 30000, state = 'connecting') => {
    s.connected = false;
    s.state = state;
    emitir(user, 'status', { live: false, state });
    if (s.stopped) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => conectar(user), ms);
  };

  conn.on('chat', (d) =>
    emitir(user, 'comment', {
      ...identidadUsuario(d),
      comment: d.comment,
    }));

  conn.on('gift', (d) => {
    // Los regalos con racha (giftType 1) llegan repetidos; solo contar al terminar la racha
    const cantidad = Number(d.repeatCount) || 1;
    const giftType = d.gift?.type ?? d.giftDetails?.giftType ?? d.giftType;
    if (giftType === 1 && !d.repeatEnd) return;
    emitir(user, 'gift', {
      ...identidadUsuario(d),
      giftName: d.gift?.name || d.giftDetails?.giftName || d.giftName || `Regalo ${d.giftId}`,
      giftId: d.giftId || d.gift?.id,
      cantidad,
      diamantes: (Number(d.gift?.diamondCount ?? d.giftDetails?.diamondCount ?? d.diamondCount) || 0) * cantidad,
    });
  });

  conn.on('like', (d) =>
    emitir(user, 'like', {
      ...identidadUsuario(d),
      likes: d.likeCount ?? d.count,
      total: d.totalLikeCount ?? d.total,
    }));
  conn.on('follow', (d) =>
    emitir(user, 'follow', {
      ...identidadUsuario(d),
    }));
  conn.on('share', (d) =>
    emitir(user, 'share', {
      ...identidadUsuario(d),
    }));
  conn.on('member', (d) =>
    emitir(user, 'join', {
      ...identidadUsuario(d),
    }));
  conn.on('roomUser', (d) =>
    emitir(user, 'viewers', { viewerCount: d.viewerCount ?? d.totalUser ?? d.total }));

  conn.on('streamEnd', () => {
    reintentar(60000);
  });
  conn.on('disconnected', () => {
    reintentar(15000);
  });
  conn.on('error', (e) => {
    console.error(`[${user}] error:`, e?.message || e);
    errorReporter.report(e, { accion: 'tiktok_connection', usuario: user });
  });

  Promise.resolve()
    .then(() => conn.connect())
    .then((state) => {
      s.connected = true;
      s.state = 'connected';
      console.log(`[${user}] conectado a room ${state.roomId}`);
      emitir(user, 'status', { live: true, state: s.state, roomId: state.roomId });
    })
    .catch((e) => {
      console.log(`[${user}] no está en vivo o falló: ${e?.message || e}`);
      errorReporter.report(e, { accion: 'tiktok_connect', usuario: user });
      reintentar(45000, 'error');
    });
}

function iniciarSesion(user) {
  if (sessions.has(user)) return;
  sessions.set(user, {
    conn: null,
    timer: null,
    stopped: false,
    connected: false,
    state: 'connecting',
  });
  try {
    conectar(user);
  } catch (e) {
    sessions.delete(user);
    console.error(`[${user}] no se pudo crear la conexión TikTok:`, e.message);
    errorReporter.report(e, { accion: 'tiktok_session_start', usuario: user });
  }
}

function detenerSesion(user, expulsar = true) {
  const s = sessions.get(user);
  if (!s) return;
  s.stopped = true;
  clearTimeout(s.timer);
  try {
    s.conn?.disconnect();
  } catch (error) {
    errorReporter.report(error, { accion: 'tiktok_disconnect', usuario: user });
  }
  sessions.delete(user);
  if (expulsar) {
    io.in(user).emit('tiktok', { type: 'status', user, data: { live: false, motivo: 'servicio vencido' } });
    io.in(user).disconnectSockets(true);
  }
  console.log(`[${user}] sesión detenida`);
}

async function sincronizar() {
  for (const user of [...clients.keys()]) {
    try {
      const client = await validarUsuarioGAS(user);
      if (!client) {
        clients.delete(user);
        detenerSesion(user);
      } else {
        clients.set(user, client);
      }
    } catch (e) {
      console.error(`[${user}] error revalidando en GAS:`, e.message);
      errorReporter.report(e, { accion: 'validar_usuario', usuario: user });
    }
  }
}

function estadoUsuarios() {
  return [...clients].map(([user, client]) => ({
    user,
    vence: client.vence,
    activo: client.activo,
    habilitado: client.habilitado !== false,
    url: client.url,
    conectado: !!sessions.get(user)?.connected,
    clientesSocket: io.sockets.adapter.rooms.get(user)?.size || 0,
    stats: stats.get(user) || { comentarios: 0, regalos: 0, diamantes: 0, likes: 0 },
  }));
}

// ---------- Socket.IO: cada cliente solo ve su usuario ----------
io.use(async (socket, next) => {
  if (socket.handshake.auth?.gatewayKey !== OVERLAY_GATEWAY_KEY) {
    errorReporter.report(new Error('no autorizado'), {
      accion: 'socket_overlay_auth',
      ruta: '/socket.io',
      codigo: 'unauthorized_gateway',
    });
    return next(new Error('no autorizado'));
  }

  const { username } = socket.handshake.auth || {};
  const user = String(username || '').replace(/^@/, '').toLowerCase();
  if (!user) {
    errorReporter.report(new Error('Usuario requerido'), {
      accion: 'socket_auth',
      ruta: '/socket.io',
      codigo: 'missing_username',
    });
    return next(new Error('Usuario requerido'));
  }

  try {
    const client = await validarUsuarioGAS(user);
    if (!client) {
      errorReporter.report(new Error('Usuario no activo o sin pago vigente'), {
        accion: 'socket_auth',
        ruta: '/socket.io',
        codigo: 'user_inactive',
        usuario: user,
      });
      return next(new Error('Usuario no activo o sin pago vigente'));
    }

    clients.set(user, client);
    iniciarSesion(user);
    socket.data.user = user;
    next();
  } catch (e) {
    console.error(`[${user}] error validando en GAS:`, e.message);
    errorReporter.report(e, { accion: 'socket_validar_usuario', usuario: user });
    next(new Error('No se pudo validar usuario'));
  }
});

io.on('connection', (socket) => {
  const user = socket.data.user;
  const previousSocketId = overlaySockets.get(user);
  overlaySockets.set(user, socket.id);

  if (previousSocketId && previousSocketId !== socket.id) {
    io.sockets.sockets.get(previousSocketId)?.disconnect(true);
  }

  socket.join(user);
  const s = sessions.get(user);
  const initialStatus = {
    type: 'status',
    user,
    data: { live: !!s?.connected, state: s?.state || 'connecting' },
    ts: Date.now(),
  };
  socket.emit('tiktok', initialStatus);

  socket.on('disconnect', (reason) => {
    if (overlaySockets.get(user) !== socket.id) {
      return;
    }

    if (!sessions.has(user)) {
      overlaySockets.delete(user);
      return;
    }

    emitir(user, 'status', {
      live: false,
      motivo: reason === 'ping timeout'
        ? 'overlay sin respuesta durante 30 segundos'
        : 'overlay desconectado',
    });
    overlaySockets.delete(user);
    detenerSesion(user, false);
  });
});

// ---------- API REST de administración ----------
// Panel web en la raíz: http://TU_SERVIDOR/
app.get('/favicon.ico', (req, res) => res.sendStatus(204));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/admin', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.use('/admin', express.static(path.join(__dirname, 'public')));

const admin = (req, res, next) =>
  req.headers['x-admin-key'] === ADMIN_KEY ? next() : res.status(401).json({ error: 'no autorizado' });

const overlayGateway = (req, res, next) =>
  req.headers['x-overlay-gateway-key'] === OVERLAY_GATEWAY_KEY
    ? next()
    : res.status(401).json({ error: 'no autorizado' });

app.post('/overlay/resolve', overlayGateway, async (req, res) => {
  const usuario = String(req.body?.usuario || '').trim().replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9._]{2,24}$/.test(usuario)) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  try {
    const result = await enviarGAS({ usuario });
    if (result === false) return res.status(403).json({ error: 'inactive' });
    if (result?.error === 'expired') {
      return res.status(403).json({
        error: 'expired',
        message: 'Tu período de prueba o servicio venció. Escríbenos por WhatsApp para solicitar una ampliación.',
      });
    }
    const vence = new Date(`${result?.vence}T00:00:00`);
    if (result?.activo !== true || !Number.isFinite(vence.getTime())) {
      throw new Error('GAS devolvió una respuesta incompleta al validar el usuario');
    }
    return res.json({ usuario, vence: result.vence });
  } catch (error) {
    console.error(`[${usuario}] error validando usuario para el overlay:`, error.message);
    reportarError(error, req, res, {
      accion: 'overlay_resolve',
      codigo: 'gas_request_failed',
      usuario,
      estadoHttp: 502,
    });
    return res.status(502).json({ error: 'validation_unavailable' });
  }
});

app.post('/overlay/register/request-code', overlayGateway, async (req, res) => {
  const registro = validarDatosRegistro(req.body);
  if (!registro) {
    return res.status(400).json({
      error: 'invalid_input',
      message: 'Revisa el usuario, el número de WhatsApp y la ubicación.',
    });
  }
  if (!GAS_API_URL || !GAS_API_KEY) {
    return res.status(503).json({
      error: 'registration_unavailable',
      message: 'El registro no está disponible por el momento.',
    });
  }
  const ip = obtenerIpCliente(req.body, req);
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
    const disponibilidad = await enviarGAS({
      accion: 'verificar_registro',
      usuario: registro.usuario,
    });
    if (disponibilidad?.error === 'invalid_action') {
      return res.status(503).json({
        error: 'gas_deployment_outdated',
        message: 'Actualiza el despliegue de GAS para habilitar el registro.',
      });
    }
    if (disponibilidad?.error === 'invalid_input') {
      return res.status(400).json({ error: 'invalid_input', message: 'El usuario no es válido.' });
    }
    if (disponibilidad?.error === 'sheet_unavailable') {
      return res.status(503).json({
        error: 'registration_unavailable',
        message: 'No se pudo consultar la hoja de usuarios.',
      });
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
    reportarError(error, req, res, {
      accion: 'verificar_disponibilidad_registro',
      codigo: 'registration_unavailable',
      usuario: registro.usuario,
      estadoHttp: 502,
    });
    return res.status(502).json({
      error: 'registration_unavailable',
      message: 'No se pudo iniciar el registro.',
    });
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
    const baseUrl = normalizarUrl(EVOLUTION_API_URL);
    if (!baseUrl || !EVOLUTION_API_KEY || !EVOLUTION_INSTANCE) {
      throw new Error('Evolution API no está configurada');
    }
    const response = await fetch(
      `${baseUrl.replace(/\/+$/, '')}/message/sendText/${encodeURIComponent(EVOLUTION_INSTANCE)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: EVOLUTION_API_KEY,
        },
        body: JSON.stringify({
          number: registro.whatsapp.replace(/\D/g, ''),
          text: `Tu código para confirmar el registro del overlay es: ${codigo}. Vence en 5 minutos. No lo compartas.`,
        }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw new Error(`Evolution API respondió HTTP ${response.status}`);
  } catch (error) {
    registrationChallenges.delete(verificationId);
    console.error('[Evolution API] No se pudo enviar el código de registro:', error.message);
    await registrarFalloRegistro({
      tipo: 'envio_fallido',
      usuario: registro.usuario,
      whatsapp: registro.whatsapp,
      ip,
      motivo: 'evolution_send_failed',
    });
    try {
      const resultado = await guardarPrueba(registro, ip);
      res.set('Cache-Control', 'no-store');
      return res.status(resultado.status).json(resultado.body);
    } catch (registroError) {
      console.error('[Registro] Evolution falló y tampoco se pudo guardar la cuenta:', registroError.message);
      reportarError(registroError, req, res, {
        accion: 'registrar_prueba_sin_otp',
        codigo: 'registration_failed',
        usuario: registro.usuario,
        estadoHttp: 502,
      });
      return res.status(502).json({
        error: 'registration_unavailable',
        message: 'No se pudo enviar el código ni guardar el registro.',
      });
    }
  }

  res.set('Cache-Control', 'no-store');
  return res.status(202).json({
    verificationId,
    message: 'Enviamos un código de 6 dígitos a tu WhatsApp.',
  });
});

app.post('/overlay/register/confirm', overlayGateway, async (req, res) => {
  const verificationId = String(req.body?.verificationId || '');
  const codigo = String(req.body?.codigo || '').trim();
  if (!/^[\da-f-]{36}$/i.test(verificationId)) {
    return res.status(400).json({ error: 'invalid_verification', message: 'Solicita un código nuevo.' });
  }

  const challenge = registrationChallenges.get(verificationId);
  if (!challenge) {
    return res.status(410).json({ error: 'verification_expired', message: 'El código venció. Solicita uno nuevo.' });
  }
  const ip = obtenerIpCliente(req.body, req);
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
    const resultado = await guardarPrueba(challenge, ip);
    if (resultado.status !== 201) {
      if (resultado.status === 400 || resultado.status === 409) {
        registrationChallenges.delete(verificationId);
      }
      return res.status(resultado.status).json(resultado.body);
    }
    registrationChallenges.delete(verificationId);
    res.set('Cache-Control', 'no-store');
    return res.status(201).json(resultado.body);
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

app.post('/users', admin, async (req, res) => {
  const usuario = String(req.body?.usuario || '').trim().replace(/^@/, '').toLowerCase();
  const fechaPago = String(req.body?.fecha_pago || '');
  const fecha = new Date(`${fechaPago}T00:00:00Z`);

  if (!usuario || /\s/.test(usuario)) {
    return res.status(400).json({ error: 'usuario inválido' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaPago)
    || !Number.isFinite(fecha.getTime())
    || fecha.toISOString().slice(0, 10) !== fechaPago) {
    return res.status(400).json({ error: 'fecha de pago inválida' });
  }

  try {
    const result = await enviarGAS({
      accion: 'crear',
      usuario,
      fecha_pago: fechaPago,
    });

    if (result?.error === 'duplicate') {
      return res.status(409).json({ error: 'El usuario ya existe' });
    }
    const url = normalizarUrl(result?.url);
    if (!result || result.ok !== true || !url) {
      return res.status(502).json({ error: 'Respuesta inesperada de GAS' });
    }

    const vence = new Date(`${result.vence}T00:00:00`);
    if (!Number.isFinite(vence.getTime())) {
      return res.status(502).json({ error: 'GAS devolvió una fecha de vencimiento inválida' });
    }

    const activo = result.activo === true;
    const client = { vence, activo, habilitado: true, url };
    clients.set(usuario, client);
    res.status(201).json({
      usuario,
      fecha_pago: fechaPago,
      vence: result.vence,
      url,
      activo,
    });
  } catch (e) {
    console.error('Error creando usuario en GAS:', e.message);
    reportarError(e, req, res, { accion: 'crear_usuario', usuario, estadoHttp: 502 });
    res.status(502).json({ error: 'No se pudo crear el usuario en GAS' });
  }
});

app.get('/users', admin, async (req, res) => {
  try {
    const result = await enviarGAS({ accion: 'listar' });
    if (!result || result.ok !== true || !Array.isArray(result.usuarios)) {
      throw new Error('Respuesta inesperada de GAS al listar usuarios');
    }

    const listados = new Map();
    for (const registro of result.usuarios) {
      const user = String(registro.usuario || '').trim().replace(/^@/, '').toLowerCase();
      if (!user) continue;

      const vence = registro.vence ? new Date(`${registro.vence}T00:00:00`) : null;
      const fechaValida = vence && Number.isFinite(vence.getTime());
      const url = normalizarUrl(registro.url);
      const activo = registro.activo === true && !!fechaValida && !!url;
      const habilitado = registro.habilitado === true;
      listados.set(user, {
        vence: fechaValida ? vence : null,
        activo: !!activo,
        habilitado,
        url,
      });
    }

    for (const user of clients.keys()) {
      if (!listados.has(user) || !listados.get(user).activo) detenerSesion(user);
    }
    clients.clear();
    for (const [user, client] of listados) clients.set(user, client);

    res.json(estadoUsuarios());
  } catch (e) {
    console.error('Error listando usuarios en GAS:', e.message);
    reportarError(e, req, res, { accion: 'listar_usuarios', estadoHttp: 502 });
    res.status(502).json({ error: 'No se pudieron listar los usuarios del Sheet' });
  }
});

app.patch('/users/:user/status', admin, async (req, res) => {
  const usuario = String(req.params.user || '').trim().replace(/^@/, '').toLowerCase();
  const { activo } = req.body || {};
  if (!/^[a-z0-9._]{2,24}$/.test(usuario) || typeof activo !== 'boolean') {
    return res.status(400).json({ error: 'usuario o estado inválido' });
  }

  try {
    const result = await enviarGAS({
      accion: 'actualizar_estado_usuario',
      usuario,
      activo,
    });
    if (result?.error === 'not_found') return res.status(404).json({ error: 'usuario no encontrado' });
    if (!result || result.ok !== true || result.habilitado !== activo) {
      throw new Error('Respuesta inesperada de GAS al actualizar el estado del usuario');
    }

    const client = clients.get(usuario);
    if (client) {
      client.habilitado = activo;
      if (!activo) {
        client.activo = false;
        detenerSesion(usuario);
      }
    } else if (!activo) {
      detenerSesion(usuario);
    }
    return res.json({ ok: true, usuario, habilitado: activo });
  } catch (error) {
    console.error(`[${usuario}] No se pudo actualizar el estado en GAS:`, error.message);
    reportarError(error, req, res, {
      accion: 'actualizar_estado_usuario',
      usuario,
      estadoHttp: 502,
    });
    return res.status(502).json({ error: 'No se pudo actualizar el estado del usuario' });
  }
});

app.get('/status', admin, (req, res) => {
  res.json(estadoUsuarios());
});

app.get('/admin/templates', admin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    return res.json(await solicitarAdminOverlay('/gateway/admin/templates'));
  } catch (error) {
    console.error('[Plantillas] No se pudo consultar el overlay:', error.message);
    reportarError(error, req, res, { accion: 'listar_plantillas_admin', estadoHttp: 502 });
    return res.status(502).json({ error: 'No se pudieron cargar las plantillas' });
  }
});

app.get('/admin/template-manager-url', admin, async (req, res) => {
  try {
    if (!overlayBaseUrl) await inicializarHojasGAS();
    return res.json({ url: new URL('/admin/plantillas', overlayBaseUrl).href });
  } catch (error) {
    console.error('[Plantillas] No se pudo obtener el enlace de administración:', error.message);
    reportarError(error, req, res, { accion: 'enlace_gestor_plantillas', estadoHttp: 502 });
    return res.status(502).json({ error: 'No se pudo obtener el enlace para administrar plantillas' });
  }
});

app.patch('/admin/templates/:slug', admin, async (req, res) => {
  const slug = String(req.params.slug || '').trim().toLowerCase();
  const { archived, indicatorEnabled, watermarkEnabled, watermarkPosition } = req.body || {};
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)
    || typeof archived !== 'boolean'
    || typeof indicatorEnabled !== 'boolean'
    || typeof watermarkEnabled !== 'boolean'
    || !['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(watermarkPosition)) {
    return res.status(400).json({ error: 'Las opciones de la plantilla no son válidas' });
  }

  try {
    return res.json(await solicitarAdminOverlay(
      `/gateway/admin/templates/${encodeURIComponent(slug)}`,
      'PATCH',
      { archived, indicatorEnabled, watermarkEnabled, watermarkPosition },
    ));
  } catch (error) {
    console.error(`[Plantillas] No se pudo actualizar ${slug}:`, error.message);
    reportarError(error, req, res, { accion: 'actualizar_plantilla_admin', estadoHttp: 502 });
    return res.status(502).json({ error: 'No se pudo actualizar la plantilla' });
  }
});

app.get('/overlays', admin, (req, res) => {
  res.json(overlayTemplates);
});

app.post('/restart/:user', admin, (req, res) => {
  const user = req.params.user.toLowerCase();
  if (!clients.get(user)?.activo) return res.status(404).json({ error: 'usuario no activo' });
  if (!overlaySockets.has(user)) return res.status(409).json({ error: 'overlay desconectado' });
  detenerSesion(user, false);
  iniciarSesion(user);
  res.json({ ok: true });
});

app.post('/sync', admin, async (req, res) => { await sincronizar(); res.json({ ok: true }); });

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error('Error HTTP no controlado:', error.stack || error.message || error);
  reportarError(error, req, res, { accion: 'http_unhandled' });
  return res.status(500).json({ error: 'internal_error' });
});

async function iniciarServidor() {
  const firmadorLocal = await startLocalTikTokSigner();
  configureLocalSignerRoutes(
    { RouteConfig, RoomIdRouteConfig, IsLiveRouteConfig },
    firmadorLocal.host,
  );
  process.once('exit', firmadorLocal.stop);

  server.listen(PORT, HOST, async () => {
    console.log(`Servidor en puerto ${PORT}`);
    if (!GAS_API_URL) console.warn('Configura GAS_API_URL en .env para validar usuarios');
    if (!GAS_API_KEY) console.warn('Configura GAS_API_KEY en .env para validar usuarios');
    if (GAS_API_URL && GAS_API_KEY) {
      void inicializarHojasGAS().catch((error) => {
        console.error('[GAS] No se pudieron verificar/inicializar las hojas:', error.message);
        errorReporter.report(error, { accion: 'inicializar_hojas' });
      });
    }
    setInterval(sincronizar, Number(SYNC_MS));
  });
}

void iniciarServidor().catch((error) => {
  console.error('[TikTok signer] No se pudo iniciar el firmador local:', error.message);
  errorReporter.report(error, { accion: 'tiktok_signer_start' });
  process.exitCode = 1;
});
