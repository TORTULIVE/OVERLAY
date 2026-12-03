const SPREADSHEET_ID = '19hLLHY-qqAI5pLch39mMxWYB4QTXKBQUZSVk7eClIiA';
const SHEET_NAME = 'Usuario';
const DIAS_SERVICIO = 30;
const DIAS_PRUEBA = 8;
const USER_HEADERS = [
  'usuario',
  'estado',
  'whatsapp',
  'pais_registro',
  'geolocalizacion_registro',
  'fecha_registro',
  'fecha_vencimiento',
  'fecha_pago',
  'enlace_google_maps',
];

const CONFIG_SHEET_NAME = 'Config';
const LOG_SHEET_NAME = 'Log';
const REGISTRATION_ERROR_SHEET_NAME = 'RegistroError';
const CONFIG_HEADERS = ['clave', 'valor'];
const CONFIG_DEFAULTS = [
  ['API_URL', 'http://localhost'],
  ['OVERLAY_URL', 'http://localhost:8080'],
];

const LOG_HEADERS = [
  'timestamp',
  'tipo',
  'sessionId',
  'usuario',
  'ip',
  'geolocalizacion',
  'userAgent',
  'conectadoEn',
  'desconectadoEn',
  'duracionMs',
  'evento',
  'detalleEvento',
  'eventosTotales',
  'eventosPorTipo',
  'estadisticas',
  'motivo',
  'enlace_google_maps',
];
const ERROR_SHEET_NAME = 'error';
const ERROR_HEADERS = [
  'fecha_hora',
  'origen',
  'accion',
  'metodo',
  'ruta',
  'estado_http',
  'codigo',
  'mensaje',
  'detalle',
  'stack',
  'usuario',
];
const REGISTRATION_ERROR_HEADERS = [
  'fecha_hora',
  'tipo',
  'usuario',
  'whatsapp_mascarado',
  'ip_hash',
  'motivo',
];

function doPost(e) {
  const responder = (dato) =>
    ContentService.createTextOutput(JSON.stringify(dato))
      .setMimeType(ContentService.MimeType.JSON);

  try {
    const contenido = (e && e.postData && e.postData.contents) || '{}';
    const body = JSON.parse(contenido);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return responder(false);
    }
    const apiKey = PropertiesService.getScriptProperties().getProperty('API_KEY');
    if (!apiKey || body.apiKey !== apiKey) {
      console.warn('doPost: API key ausente o incorrecta');
      return responder(false);
    }
    if (body.accion === 'listar') {
      try {
        return responder(listarUsuarios());
      } catch (error) {
        if (error.message === 'Config debe contener API_URL y OVERLAY_URL válidas') {
          return responder({ error: 'config_incomplete' });
        }
        throw error;
      }
    }
    if (body.accion === 'crear') return responder(crearUsuario(body));
    if (body.accion === 'actualizar_estado_usuario') {
      return responder(actualizarEstadoUsuario(body));
    }
    if (body.accion === 'verificar_registro') return responder(verificarRegistro(body.usuario));
    if (body.accion === 'registrar_prueba') return responder(registrarPrueba(body));
    if (body.accion === 'registrar_error_registro') {
      return responder(registrarErrorRegistro(body.registro));
    }
    if (body.accion === 'inicializar') return responder(inicializarHojas());
    if (body.accion && body.accion !== 'validar') {
      return responder({ error: 'invalid_action' });
    }

    const usuario = normalizar(body.usuario);
    if (!usuario) return responder(false);

    const hoja = obtenerHojaUsuarios();
    const columnas = obtenerColumnasUsuarios(hoja);
    const filas = hoja.getDataRange().getValues().slice(1);
    const indice = filas.findIndex((fila) => normalizar(fila[columnas.usuario]) === usuario);
    if (indice < 0) return responder(false);

    const fila = filas[indice];
    if (!estadoHabilitado(fila[columnas.estado])) return responder(false);
    const fechaPago = parseFecha(fila[columnas.fecha_pago] || fila[columnas.fecha_registro]);
    if (!fechaPago) return responder(false);

    const vence = calcularVencimientoUsuario(fila, fechaPago, columnas);
    if (!vence) return responder(false);
    if (vence < hoy()) return responder({ error: 'expired' });

    let urls;
    try {
      urls = obtenerUrlsConfiguradas();
    } catch (error) {
      if (error.message === 'Config debe contener API_URL y OVERLAY_URL válidas') {
        return responder({ error: 'config_incomplete' });
      }
      throw error;
    }
    const url = construirUrlUsuarioConConfig(usuario, urls);

    return responder({
      usuario,
      fecha_pago: fechaPagoTexto(fechaPago),
      vence: fechaPagoTexto(vence),
      url,
      api_url: urls.apiUrl,
      activo: true,
    });
  } catch (error) {
    console.error('doPost ERROR: ' + (error && error.stack ? error.stack : String(error)));
    return responder({ error: 'server_error' });
  }
}

function crearUsuario(body) {
  const usuario = normalizar(body.usuario);
  const fechaPago = parseFecha(body.fecha_pago);
  if (!usuario || !fechaPago) return { error: 'invalid_input' };
  const url = construirUrlUsuario(usuario);
  if (!url) return { error: 'config_incomplete' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const hoja = obtenerHojaUsuarios();
    const columnas = obtenerColumnasUsuarios(hoja);
    const filas = hoja.getDataRange().getValues().slice(1);
    if (filas.some((fila) => normalizar(fila[columnas.usuario]) === usuario)) {
      return { error: 'duplicate' };
    }

    const vence = calcularVencimiento(fechaPago);
    agregarUsuario(hoja, columnas, {
      usuario,
      estado: true,
      fecha_pago: fechaPagoTexto(fechaPago),
      fecha_registro: new Date(),
      fecha_vencimiento: fechaPagoTexto(vence),
    });
    return {
      ok: true,
      usuario,
      fecha_pago: fechaPagoTexto(fechaPago),
      vence: fechaPagoTexto(vence),
      url,
      activo: vence >= hoy(),
    };
  } finally {
    lock.releaseLock();
  }
}

function actualizarEstadoUsuario(body) {
  const usuario = normalizar(body.usuario);
  if (!/^[a-z0-9._]{2,24}$/.test(usuario) || typeof body.activo !== 'boolean') {
    return { error: 'invalid_input' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const hoja = obtenerHojaUsuarios();
    const columnas = obtenerColumnasUsuarios(hoja);
    if (columnas.usuario === undefined || columnas.estado === undefined) {
      return { error: 'sheet_unavailable' };
    }
    const filas = hoja.getDataRange().getValues().slice(1);
    const indice = filas.findIndex((fila) => normalizar(fila[columnas.usuario]) === usuario);
    if (indice < 0) return { error: 'not_found' };

    hoja.getRange(indice + 2, columnas.estado + 1).setValue(body.activo);
    return { ok: true, usuario, habilitado: body.activo };
  } finally {
    lock.releaseLock();
  }
}

function verificarRegistro(valorUsuario) {
  const usuario = normalizar(valorUsuario);
  if (!/^[a-z0-9._]{2,24}$/.test(usuario)) return { error: 'invalid_input' };
  const hoja = buscarHojaUsuariosExistente();
  if (!hoja || hoja.getLastRow() === 0) return { disponible: true };
  const datos = hoja.getDataRange().getValues();
  const columnas = mapearColumnasUsuarios(datos[0].map((valor) => String(valor || '').trim()));
  if (columnas.usuario === undefined) return { error: 'sheet_unavailable' };
  const filas = datos.slice(1);
  const existe = filas.some((fila) => normalizar(fila[columnas.usuario]) === usuario);
  return { disponible: !existe };
}

function registrarPrueba(body) {
  const usuario = normalizar(body.usuario);
  const whatsapp = String(body.whatsapp || '').trim();
  const geolocalizacion = normalizarGeolocalizacion(body.geolocalizacion);
  const pais = paisDesdeWhatsapp(whatsapp, body.pais);
  if (!/^[a-z0-9._]{2,24}$/.test(usuario)
    || !/^\+[1-9]\d{6,14}$/.test(whatsapp)
    || !pais
    || !geolocalizacion) {
    return { error: 'invalid_input' };
  }
  let urls;
  try {
    urls = obtenerUrlsConfiguradas();
  } catch (error) {
    if (error.message === 'Config debe contener API_URL y OVERLAY_URL válidas') {
      return { error: 'config_incomplete' };
    }
    throw error;
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const hoja = obtenerHojaUsuarios();
    const columnas = obtenerColumnasUsuarios(hoja);
    const filas = hoja.getDataRange().getValues().slice(1);
    if (filas.some((fila) => normalizar(fila[columnas.usuario]) === usuario)) {
      return { error: 'duplicate' };
    }

    const fechaPago = hoy();
    const vence = new Date(fechaPago);
    vence.setDate(vence.getDate() + DIAS_PRUEBA);
    const fechaRegistro = new Date();
    agregarUsuario(hoja, columnas, {
      usuario,
      estado: true,
      whatsapp,
      pais_registro: pais,
      geolocalizacion_registro: JSON.stringify(geolocalizacion),
      enlace_google_maps: generarEnlaceGoogleMaps(geolocalizacion),
      fecha_registro: fechaRegistro,
      fecha_vencimiento: fechaPagoTexto(vence),
      fecha_pago: fechaPagoTexto(fechaPago),
    });
    return {
      ok: true,
      usuario,
      vence: fechaPagoTexto(vence),
      url: construirUrlUsuarioConConfig(usuario, urls),
      api_url: urls.apiUrl,
      activo: true,
    };
  } finally {
    lock.releaseLock();
  }
}

function listarUsuarios() {
  const urls = obtenerUrlsConfiguradas();
  const hoja = obtenerHojaUsuarios();
  const columnas = obtenerColumnasUsuarios(hoja);
  const filas = hoja.getDataRange().getValues().slice(1);
  const usuarios = filas
    .filter((fila) => normalizar(fila[columnas.usuario]))
    .map((fila) => {
      const usuario = normalizar(fila[columnas.usuario]);
      const fechaPago = parseFecha(fila[columnas.fecha_pago] || fila[columnas.fecha_registro]);
      const vence = fechaPago ? calcularVencimientoUsuario(fila, fechaPago, columnas) : null;
      return {
        usuario,
        fecha_pago: fechaPago ? fechaPagoTexto(fechaPago) : null,
        vence: vence ? fechaPagoTexto(vence) : null,
        url: construirUrlUsuarioConConfig(usuario, urls),
        habilitado: estadoHabilitado(fila[columnas.estado]),
        activo: estadoHabilitado(fila[columnas.estado]) && !!vence && vence >= hoy(),
      };
    });
  return { ok: true, usuarios };
}

function inicializarHojas() {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const hojaUsuarios = obtenerHojaUsuarios();
    const hojaConfig = obtenerHojaConfig();
    const hojaLog = obtenerHojaLog();
    const hojaError = obtenerHojaError();
    const hojaRegistroError = obtenerHojaRegistroError();
    const urls = obtenerUrlsConfiguradas();
    return {
      ok: true,
      hojas: [
        hojaUsuarios.getName(),
        hojaConfig.getName(),
        hojaLog.getName(),
        hojaError.getName(),
        hojaRegistroError.getName(),
      ],
      config: { API_URL: urls.apiUrl, OVERLAY_URL: urls.overlayUrl },
    };
  } finally {
    lock.releaseLock();
  }
}

function registrarErrorRegistro(registro) {
  const tiposPermitidos = [
    'limite_numero',
    'limite_ip',
    'limite_global',
    'envio_fallido',
    'codigo_vencido',
    'codigo_incorrecto',
    'intentos_agotados',
    'usuario_duplicado',
  ];
  if (!registro || typeof registro !== 'object' || Array.isArray(registro)) {
    return { error: 'invalid_input' };
  }
  const usuario = normalizar(registro.usuario);
  const whatsapp = String(registro.whatsapp || '').trim();
  const ipHash = String(registro.ipHash || '').trim().toLowerCase();
  const motivo = String(registro.motivo || '').trim();
  const timestamp = new Date(registro.fechaHora);
  if (!tiposPermitidos.includes(registro.tipo)
    || !/^[a-z0-9._]{2,24}$/.test(usuario)
    || !/^\*{3}\d{4}$/.test(whatsapp)
    || !/^[a-f0-9]{16}$/.test(ipHash)
    || !/^[a-z0-9_]{1,80}$/.test(motivo)
    || !Number.isFinite(timestamp.getTime())) {
    return { error: 'invalid_input' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const hoja = obtenerHojaRegistroError();
    hoja.appendRow([
      timestamp.toISOString(),
      registro.tipo,
      usuario,
      whatsapp,
      ipHash,
      motivo,
    ]);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function obtenerHojaUsuarios() {
  const spreadsheet = obtenerSpreadsheet();
  const nombreConfigurado = PropertiesService.getScriptProperties().getProperty('SHEET_NAME');
  let hoja = null;
  if (nombreConfigurado) {
    hoja = spreadsheet.getSheetByName(nombreConfigurado)
      || spreadsheet.insertSheet(nombreConfigurado);
  } else {
    const nombresExistentes = [SHEET_NAME, 'usuario', 'Usuarios', 'SHEET_NAME'];
    for (const nombre of nombresExistentes) {
      hoja = spreadsheet.getSheetByName(nombre);
      if (hoja) break;
    }
    if (!hoja) hoja = spreadsheet.insertSheet(SHEET_NAME);
  }
  asegurarEncabezadosUsuarios(hoja);
  return hoja;
}

function buscarHojaUsuariosExistente() {
  const spreadsheet = obtenerSpreadsheet();
  const nombreConfigurado = PropertiesService.getScriptProperties().getProperty('SHEET_NAME');
  if (nombreConfigurado) return spreadsheet.getSheetByName(nombreConfigurado);
  for (const nombre of [SHEET_NAME, 'usuario', 'Usuarios', 'SHEET_NAME']) {
    const hoja = spreadsheet.getSheetByName(nombre);
    if (hoja) return hoja;
  }
  return null;
}

function asegurarEncabezadosUsuarios(hoja) {
  let filas = hoja.getDataRange().getValues();
  if (!filas.length || !filas[0].some((valor) => String(valor || '').trim())) {
    hoja.getRange(1, 1, 1, USER_HEADERS.length).setValues([USER_HEADERS]);
    return;
  }

  let encabezados = filas[0].map((valor) => String(valor || '').trim());
  if (!encabezados.some((valor) => normalizarEncabezado(valor) === 'usuario')) {
    hoja.insertRowBefore(1);
    hoja.getRange(1, 1, 1, USER_HEADERS.length).setValues([USER_HEADERS]);
    return;
  }

  let columnas = mapearColumnasUsuarios(encabezados);
  for (let indice = 0; indice < encabezados.length; indice++) {
    if (canonicalizarEncabezado(encabezados[indice])) continue;
    const valores = filas.slice(1).map((fila) => fila[indice]).filter((valor) =>
      valor !== '' && valor !== null && valor !== undefined);
    if (!valores.length) continue;

    if (!columnas.whatsapp && valores.every((valor) => /^\+[1-9]\d{6,14}$/.test(String(valor).trim()))) {
      hoja.getRange(1, indice + 1).setValue('whatsapp');
      columnas.whatsapp = indice;
    } else if (!columnas.geolocalizacion_registro
      && valores.every((valor) => pareceGeolocalizacion(valor))) {
      hoja.getRange(1, indice + 1).setValue('geolocalizacion_registro');
      columnas.geolocalizacion_registro = indice;
    } else if (!columnas.fecha_pago && valores.every((valor) => !!parseFecha(valor))) {
      hoja.getRange(1, indice + 1).setValue('fecha_pago');
      columnas.fecha_pago = indice;
    } else if (columnas.whatsapp && !columnas.fecha_vencimiento
      && valores.every((valor) => !!parseFecha(valor))) {
      hoja.getRange(1, indice + 1).setValue('fecha_vencimiento');
      columnas.fecha_vencimiento = indice;
    }
  }

  filas = hoja.getDataRange().getValues();
  encabezados = filas[0].map((valor) => String(valor || '').trim());
  columnas = mapearColumnasUsuarios(encabezados);
  for (let indice = 0; indice < encabezados.length; indice++) {
    const canonico = canonicalizarEncabezado(encabezados[indice]);
    if (canonico && encabezados[indice] !== canonico) {
      hoja.getRange(1, indice + 1).setValue(canonico);
    }
  }

  let siguienteColumna = Math.max(hoja.getLastColumn(), encabezados.length);
  USER_HEADERS.forEach((encabezado) => {
    if (columnas[encabezado] !== undefined) return;
    siguienteColumna++;
    hoja.getRange(1, siguienteColumna).setValue(encabezado);
    columnas[encabezado] = siguienteColumna - 1;
  });

  const ultimaFila = hoja.getLastRow();
  if (ultimaFila < 2) return;
  const usuarios = hoja.getRange(2, columnas.usuario + 1, ultimaFila - 1, 1).getValues();
  const estados = hoja.getRange(2, columnas.estado + 1, ultimaFila - 1, 1).getValues();
  const telefonos = hoja.getRange(2, columnas.whatsapp + 1, ultimaFila - 1, 1).getValues();
  const paises = hoja.getRange(2, columnas.pais_registro + 1, ultimaFila - 1, 1).getValues();
  const vencimientos = hoja.getRange(2, columnas.fecha_vencimiento + 1, ultimaFila - 1, 1).getValues();
  const fechasPago = hoja.getRange(2, columnas.fecha_pago + 1, ultimaFila - 1, 1).getValues();
  const fechasRegistro = hoja.getRange(2, columnas.fecha_registro + 1, ultimaFila - 1, 1).getValues();
  const geolocalizaciones = hoja.getRange(
    2,
    columnas.geolocalizacion_registro + 1,
    ultimaFila - 1,
    1,
  ).getValues();
  const enlacesGoogleMaps = hoja.getRange(
    2,
    columnas.enlace_google_maps + 1,
    ultimaFila - 1,
    1,
  ).getValues();
  estados.forEach((fila, indice) => {
    if (!normalizar(usuarios[indice][0])) return;
    if (fila[0] === '' || fila[0] === null) hoja.getRange(indice + 2, columnas.estado + 1).setValue(true);
    if (!paises[indice][0] && /^\+[1-9]\d{6,14}$/.test(String(telefonos[indice][0] || ''))) {
      const pais = paisDesdeWhatsapp(String(telefonos[indice][0]), '');
      if (pais) hoja.getRange(indice + 2, columnas.pais_registro + 1).setValue(pais);
    }
    if (!vencimientos[indice][0]) {
      const inicio = parseFecha(fechasPago[indice][0] || fechasRegistro[indice][0]);
      if (inicio) {
        hoja.getRange(indice + 2, columnas.fecha_vencimiento + 1)
          .setValue(fechaPagoTexto(calcularVencimiento(inicio)));
      }
    }
    if (!enlacesGoogleMaps[indice][0]) {
      const enlace = generarEnlaceGoogleMaps(geolocalizaciones[indice][0]);
      if (enlace) {
        hoja.getRange(indice + 2, columnas.enlace_google_maps + 1).setValue(enlace);
      }
    }
  });
}

function mapearColumnasUsuarios(encabezados) {
  const columnas = {};
  encabezados.forEach((encabezado, indice) => {
    const canonico = canonicalizarEncabezado(encabezado);
    if (canonico && columnas[canonico] === undefined) columnas[canonico] = indice;
  });
  return columnas;
}

function normalizarEncabezado(valor) {
  return String(valor || '').trim().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[\s-]+/g, '_');
}

function canonicalizarEncabezado(valor) {
  const encabezado = normalizarEncabezado(valor);
  const alias = {
    usuario: ['usuario', 'usuario_tiktok', 'user', 'username', 'tiktok', 'tiktok_user'],
    estado: ['estado', 'status', 'activo', 'active'],
    whatsapp: ['whatsapp', 'telefono', 'phone', 'numero_whatsapp'],
    pais_registro: ['pais_registro', 'pais_de_registro', 'pais', 'country', 'country_registration'],
    geolocalizacion_registro: ['geolocalizacion_registro', 'geolocalizacion_del_registro', 'geolocalizacion', 'ubicacion', 'location'],
    enlace_google_maps: ['enlace_google_maps', 'google_maps', 'maps_url', 'ubicacion_google_maps'],
    fecha_registro: ['fecha_registro', 'fecha_de_registro', 'registration_date'],
    fecha_vencimiento: ['fecha_vencimiento', 'fecha_de_vencimiento', 'vencimiento', 'vence', 'expiry_date'],
    fecha_pago: ['fecha_pago', 'pago', 'payment_date'],
  };
  for (const canonico of Object.keys(alias)) {
    if (alias[canonico].includes(encabezado)) return canonico;
  }
  return null;
}

function obtenerColumnasUsuarios(hoja) {
  return mapearColumnasUsuarios(hoja.getRange(1, 1, 1, hoja.getLastColumn()).getValues()[0]);
}

function agregarUsuario(hoja, columnas, registro) {
  const fila = new Array(hoja.getLastColumn()).fill('');
  Object.keys(registro).forEach((campo) => {
    if (columnas[campo] !== undefined) fila[columnas[campo]] = registro[campo];
  });
  hoja.appendRow(fila);
}

function pareceGeolocalizacion(valor) {
  try {
    const ubicacion = typeof valor === 'string' ? JSON.parse(valor) : valor;
    return !!ubicacion && Number.isFinite(Number(ubicacion.latitude))
      && Number.isFinite(Number(ubicacion.longitude));
  } catch (_) {
    return false;
  }
}

function normalizarGeolocalizacion(valor) {
  if (!valor || typeof valor !== 'object') return null;
  const latitude = Number(valor.latitude);
  const longitude = Number(valor.longitude);
  const accuracy = Number(valor.accuracy);
  const timestamp = Number(valor.timestamp);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  return {
    latitude,
    longitude,
    accuracy: Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null,
    timestamp: Number.isFinite(timestamp) ? timestamp : null,
  };
}

function generarEnlaceGoogleMaps(valor) {
  let geolocalizacion = valor;
  if (typeof geolocalizacion === 'string') {
    try {
      geolocalizacion = JSON.parse(geolocalizacion);
    } catch (_) {
      return '';
    }
  }
  const ubicacion = normalizarGeolocalizacion(geolocalizacion);
  if (!ubicacion) return '';
  return `https://www.google.com/maps/search/?api=1&query=${ubicacion.latitude},${ubicacion.longitude}`;
}

function paisDesdeWhatsapp(whatsapp, paisIso) {
  const paises = 'PY|Paraguay|+595;AR|Argentina|+54;UY|Uruguay|+598;BR|Brasil|+55;CL|Chile|+56;BO|Bolivia|+591;PE|Perú|+51;CO|Colombia|+57;EC|Ecuador|+593;VE|Venezuela|+58;MX|México|+52;US|Estados Unidos|+1;CA|Canadá|+1;ES|España|+34;PT|Portugal|+351;GB|Reino Unido|+44;DE|Alemania|+49;FR|Francia|+33;IT|Italia|+39;NL|Países Bajos|+31;BE|Bélgica|+32;CH|Suiza|+41;AT|Austria|+43;IE|Irlanda|+353;SE|Suecia|+46;NO|Noruega|+47;DK|Dinamarca|+45;FI|Finlandia|+358;PL|Polonia|+48;UA|Ucrania|+380;RU|Rusia|+7;TR|Turquía|+90;IL|Israel|+972;SA|Arabia Saudita|+966;AE|Emiratos Árabes Unidos|+971;IN|India|+91;PK|Pakistán|+92;BD|Bangladés|+880;CN|China|+86;JP|Japón|+81;KR|Corea del Sur|+82;TH|Tailandia|+66;VN|Vietnam|+84;ID|Indonesia|+62;MY|Malasia|+60;PH|Filipinas|+63;SG|Singapur|+65;AU|Australia|+61;NZ|Nueva Zelanda|+64;ZA|Sudáfrica|+27;EG|Egipto|+20;NG|Nigeria|+234;KE|Kenia|+254;GH|Ghana|+233;CR|Costa Rica|+506;PA|Panamá|+507;GT|Guatemala|+502;HN|Honduras|+504;SV|El Salvador|+503;NI|Nicaragua|+505;DO|República Dominicana|+1;CU|Cuba|+53;PR|Puerto Rico|+1;JM|Jamaica|+1;IS|Islandia|+354;GR|Grecia|+30;RO|Rumanía|+40;CZ|Chequia|+420;HU|Hungría|+36;HR|Croacia|+385;MA|Marruecos|+212;ET|Etiopía|+251;TZ|Tanzania|+255'
    .split(';').map((entrada) => entrada.split('|'));
  const seleccionado = paises.find((pais) => pais[0] === String(paisIso || '').toUpperCase());
  if (seleccionado && whatsapp.startsWith(seleccionado[2])) return seleccionado[1];
  const encontrado = paises.sort((a, b) => b[2].length - a[2].length)
    .find((pais) => whatsapp.startsWith(pais[2]));
  return encontrado ? encontrado[1] : '';
}

function estadoHabilitado(valor) {
  const estado = String(valor === null || valor === undefined ? '' : valor).trim().toLowerCase();
  return !['false', 'falso', '0', 'no', 'inactivo'].includes(estado);
}

function obtenerHojaLog() {
  const spreadsheet = obtenerSpreadsheet();
  let hoja = spreadsheet.getSheetByName(LOG_SHEET_NAME);
  if (!hoja) {
    hoja = spreadsheet.insertSheet(LOG_SHEET_NAME);
    hoja.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]);
  }
  return hoja;
}

function obtenerHojaError() {
  const spreadsheet = obtenerSpreadsheet();
  let hoja = spreadsheet.getSheetByName(ERROR_SHEET_NAME);
  if (!hoja) {
    hoja = spreadsheet.insertSheet(ERROR_SHEET_NAME);
    hoja.getRange(1, 1, 1, ERROR_HEADERS.length).setValues([ERROR_HEADERS]);
  }
  return hoja;
}

function obtenerHojaRegistroError() {
  const spreadsheet = obtenerSpreadsheet();
  let hoja = spreadsheet.getSheetByName(REGISTRATION_ERROR_SHEET_NAME);
  if (!hoja) {
    hoja = spreadsheet.insertSheet(REGISTRATION_ERROR_SHEET_NAME);
    hoja.getRange(1, 1, 1, REGISTRATION_ERROR_HEADERS.length)
      .setValues([REGISTRATION_ERROR_HEADERS]);
  }
  return hoja;
}

function obtenerSpreadsheet() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID')
    || SPREADSHEET_ID;
  return SpreadsheetApp.openById(id);
}

function obtenerUrlsConfiguradas() {
  const hoja = obtenerHojaConfig();
  const valores = hoja.getDataRange().getValues().slice(1);
  const configuracion = {};
  valores.forEach((fila) => {
    const clave = String(fila[0] || '').trim().toUpperCase();
    if (clave) configuracion[clave] = String(fila[1] || '').trim();
  });

  const apiUrl = normalizarOrigen(configuracion.API_URL);
  const overlayUrl = normalizarOrigen(configuracion.OVERLAY_URL);
  if (!apiUrl || !overlayUrl) {
    throw new Error('Config debe contener API_URL y OVERLAY_URL válidas');
  }
  return { apiUrl, overlayUrl };
}

function obtenerHojaConfig() {
  const spreadsheet = obtenerSpreadsheet();
  let hoja = spreadsheet.getSheetByName(CONFIG_SHEET_NAME);
  if (!hoja) hoja = spreadsheet.insertSheet(CONFIG_SHEET_NAME);

  const primeraFila = hoja.getRange(1, 1, 1, CONFIG_HEADERS.length).getValues()[0];
  const encabezadosCorrectos = CONFIG_HEADERS.every(
    (encabezado, indice) => String(primeraFila[indice] || '').trim().toLowerCase() === encabezado,
  );
  if (!encabezadosCorrectos) {
    const filaVacia = primeraFila.every((valor) => valor === '' || valor === null);
    if (!filaVacia) hoja.insertRowBefore(1);
    hoja.getRange(1, 1, 1, CONFIG_HEADERS.length).setValues([CONFIG_HEADERS]);
  }

  const filas = hoja.getDataRange().getValues();
  CONFIG_DEFAULTS.forEach(([clave, valor]) => {
    const indice = filas.findIndex((fila, filaIndice) =>
      filaIndice > 0 && String(fila[0] || '').trim().toUpperCase() === clave);
    if (indice < 0) {
      hoja.appendRow([clave, valor]);
    } else if (!String(filas[indice][1] || '').trim()) {
      hoja.getRange(indice + 1, 2).setValue(valor);
    }
  });
  return hoja;
}

function construirUrlUsuario(usuario) {
  try {
    return construirUrlUsuarioConConfig(usuario, obtenerUrlsConfiguradas());
  } catch (error) {
    if (error.message === 'Config debe contener API_URL y OVERLAY_URL válidas') return null;
    throw error;
  }
}

function construirUrlUsuarioConConfig(usuario, urls) {
  return urls.overlayUrl + '/?user=' + encodeURIComponent(usuario);
}

function normalizarOrigen(valor) {
  const texto = String(valor || '').trim();
  const coincidencia = texto.match(/^(https?):\/\/([^\/?#@\s]+)\/?$/i);
  if (!coincidencia) return null;
  return coincidencia[1].toLowerCase() + '://' + coincidencia[2].toLowerCase();
}

function normalizar(valor) {
  return String(valor || '').trim().replace(/^@/, '').toLowerCase();
}

function parseFecha(valor) {
  if (valor instanceof Date && !isNaN(valor)) {
    return new Date(valor.getFullYear(), valor.getMonth(), valor.getDate());
  }

  const texto = String(valor || '').trim();
  let m = texto.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return crearFecha(+m[1], +m[2], +m[3]);

  m = texto.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return crearFecha(+m[3], +m[2], +m[1]);

  return null;
}

function crearFecha(anio, mes, dia) {
  const fecha = new Date(anio, mes - 1, dia);
  if (fecha.getFullYear() !== anio
    || fecha.getMonth() !== mes - 1
    || fecha.getDate() !== dia) {
    return null;
  }
  return fecha;
}

function calcularVencimiento(fechaPago) {
  const vencimiento = new Date(fechaPago);
  const dias = Number(PropertiesService.getScriptProperties().getProperty('DIAS_SERVICIO'))
    || DIAS_SERVICIO;
  vencimiento.setDate(vencimiento.getDate() + dias);
  return vencimiento;
}

function calcularVencimientoUsuario(fila, fechaPago, columnas) {
  const vencimiento = fila[columnas.fecha_vencimiento];
  if (vencimiento !== '' && vencimiento !== null && vencimiento !== undefined) {
    return parseFecha(vencimiento);
  }
  return calcularVencimiento(fechaPago);
}

function hoy() {
  const fecha = new Date();
  fecha.setHours(0, 0, 0, 0);
  return fecha;
}

function fechaPagoTexto(fecha) {
  return Utilities.formatDate(fecha, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function serializar(valor) {
  if (valor === undefined || valor === null || valor === '') return '';
  return typeof valor === 'string' ? valor : JSON.stringify(valor);
}
