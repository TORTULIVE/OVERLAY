require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { TikTokLiveConnection } = require('tiktok-live-connector');
const { createErrorReporter } = require('./error-reporter');

const {
  PORT = 80,
  GAS_API_URL,
  GAS_API_KEY,
  SYNC_MS = 60000,
  ADMIN_KEY,
  OVERLAY_GATEWAY_KEY,
  OVERLAY_INTERNAL_URL = 'http://127.0.0.1:8080',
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

const app = express();
const errorReporter = createErrorReporter({
  source: 'api',
  secrets: [GAS_API_KEY, ADMIN_KEY, OVERLAY_GATEWAY_KEY],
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

  return { vence, activo: true, url };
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

  const conn = new TikTokLiveConnection(user, {
    processInitialData: false,
    enableExtendedGiftInfo: false,
    // sessionId: process.env.TIKTOK_SESSION_ID, // ayuda con límites
  });
  s.conn = conn;

  const reintentar = (ms = 30000) => {
    s.connected = false;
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
    emitir(user, 'status', { live: false });
    reintentar(60000);
  });
  conn.on('disconnected', () => {
    emitir(user, 'status', { live: false });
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
      console.log(`[${user}] conectado a room ${state.roomId}`);
      emitir(user, 'status', { live: true, roomId: state.roomId });
    })
    .catch((e) => {
      console.log(`[${user}] no está en vivo o falló: ${e?.message || e}`);
      errorReporter.report(e, { accion: 'tiktok_connect', usuario: user });
      reintentar(45000); // si aún no está en live, reintenta
    });
}

function iniciarSesion(user) {
  if (sessions.has(user)) return;
  sessions.set(user, { conn: null, timer: null, stopped: false, connected: false });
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
    data: { live: !!s?.connected },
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
app.get('/whatsapp', (req, res) => res.sendFile(path.join(__dirname, 'whatsapp.html')));
app.use('/admin', express.static(path.join(__dirname, 'public')));

const admin = (req, res, next) =>
  req.headers['x-admin-key'] === ADMIN_KEY ? next() : res.status(401).json({ error: 'no autorizado' });

app.get('/whatsapp/status', admin, async (req, res) => {
  try {
    const response = await fetch(`${OVERLAY_INTERNAL_URL.replace(/\/+$/, '')}/internal/whatsapp`, {
      headers: { 'x-overlay-gateway-key': OVERLAY_GATEWAY_KEY },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Overlay respondiÃ³ HTTP ${response.status}`);
    const status = await response.json();
    res.set('Cache-Control', 'no-store');
    return res.json(status);
  } catch (error) {
    console.error('[WhatsApp] No se pudo consultar el estado del overlay:', error.message);
    reportarError(error, req, res, { accion: 'whatsapp_status', estadoHttp: 503 });
    return res.status(503).json({ error: 'whatsapp_unavailable' });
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
    const client = { vence, activo, url };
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
      listados.set(user, {
        vence: fechaValida ? vence : null,
        activo: !!activo,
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

app.get('/status', admin, (req, res) => {
  res.json(estadoUsuarios());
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

server.listen(PORT, async () => {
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
