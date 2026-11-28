# Contrato de la API

## Servidor

`api\server.js` crea una aplicacion Express y un servidor Socket.IO en el mismo proceso.

- Puerto HTTP: `PORT`, predeterminado `80`
- Namespace de overlays: raiz `/`
- Namespace administrativo: `/admin`
- Ping Socket.IO: cada `10` segundos
- Timeout de ping: `20` segundos

## Variables

| Variable | Uso |
|---|---|
| `PORT` | Puerto HTTP |
| `GAS_API_URL` | Endpoint `POST` de Apps Script |
| `GAS_API_KEY` | Secreto compartido con GAS |
| `ADMIN_KEY` | Secreto obligatorio del panel |
| `OVERLAY_INTERNAL_URL` | URL interna del servidor de overlays para el panel WhatsApp; predeterminado `http://127.0.0.1:8080` |
| `OVERLAY_GATEWAY_KEY` | Secreto compartido con el servidor de overlays para autenticar su conexión |
| `SYNC_MS` | Intervalo de revalidacion; predeterminado `60000` |
| `OVERLAY_ORIGINS` | CORS opcional para clientes Socket.IO externos; el overlay integrado usa una conexión servidor a servidor |
| `OVERLAY_TEMPLATES` | Slugs mostrados por el panel, separados por comas; predeterminado: vacío |

Todas las solicitudes Node a GAS incluyen `apiKey: GAS_API_KEY`. La respuesta debe ser JSON.

Al iniciar, la API solicita la acción GAS `inicializar` para verificar el acceso a Sheets y crear `Log` y `error` vacías si faltan. `RegistroError` se reserva para fallos de verificación de WhatsApp y bloqueos anti-spam; la API no escribe logs de sesiones ni eventos en Sheets.

## Autenticacion administrativa

El panel esta en `GET /`.

Las rutas administrativas reciben:

```http
x-admin-key: CLAVE_ADMINISTRATIVA
```

Sin clave o con una clave incorrecta responden `401`.

La página `GET /whatsapp` presenta el estado de WhatsApp. `GET /whatsapp/status` exige `x-admin-key` y proxifica al servidor de overlays el estado de vinculación, el QR, el número emisor y los últimos mensajes enviados. El servidor de overlays protege su ruta interna con `OVERLAY_GATEWAY_KEY`; los datos no se cachean.

## REST administrativo

| Metodo y ruta | Contrato |
|---|---|
| `GET /status` | Devuelve los usuarios que existen en memoria |
| `GET /users` | Lista usuarios en GAS, reemplaza la memoria y devuelve el estado; no inicia TikTok |
| `POST /users` | Crea un usuario en GAS |
| `GET /overlays` | Devuelve los slugs configurados en `OVERLAY_TEMPLATES` |
| `POST /sync` | Revalida los usuarios cargados |
| `POST /restart/:user` | Reinicia TikTok si el usuario esta activo y tiene overlay conectado |

### Crear usuario

```http
POST /users
Content-Type: application/json
x-admin-key: CLAVE_ADMINISTRATIVA
```

```json
{
  "usuario": "prueba_live",
  "fecha_pago": "2026-12-31"
}
```

Responde `201`:

```json
{
  "usuario": "prueba_live",
  "fecha_pago": "2026-12-31",
  "vence": "2027-01-30",
  "url": "https://overlays.example.com/?user=prueba_live",
  "activo": true
}
```

El usuario debe existir y no contener espacios. La fecha debe existir y usar `YYYY-MM-DD`.

### Estado

`GET /status` y `GET /users` devuelven elementos como:

```json
{
  "user": "prueba_live",
  "vence": "2026-12-31T00:00:00.000Z",
  "activo": true,
  "url": "https://overlays.example.com/?user=prueba_live",
  "conectado": true,
  "clientesSocket": 1,
  "stats": {
    "comentarios": 12,
    "regalos": 3,
    "diamantes": 45,
    "likes": 80
  }
}
```

`conectado` indica que la conexion TikTok tiene una sesion activa, no solamente que existe un socket.

### Errores REST

| Codigo | Caso |
|---|---|
| `400` | Usuario o fecha invalida |
| `401` | Falta o no coincide `x-admin-key` |
| `404` | Usuario del reinicio inexistente o inactivo |
| `409` | Usuario duplicado u overlay desconectado |
| `502` | Error o respuesta inesperada de GAS |

## Socket.IO de overlay

El navegador se conecta al servidor de overlays. Ese servidor valida al usuario y mantiene la conexión de servidor a servidor con el namespace raíz de esta API, autenticándose con `OVERLAY_GATEWAY_KEY`. La API rechaza conexiones directas que no presenten ese secreto.

Handshake:

```js
io(apiUrl, {
  auth: {
    gatewayKey: process.env.OVERLAY_GATEWAY_KEY,
    username: 'prueba_live'
  }
});
```

Este handshake lo inicia el servidor de overlays; `OVERLAY_GATEWAY_KEY` nunca se envía al navegador.

Antes de aceptar el socket, la API:

- Normaliza el usuario quitando un `@` inicial y pasando a minusculas
- Lo revalida en GAS
- Agrega el usuario a memoria
- Inicia su conexion TikTok si no existe
- Une el socket a una sala privada con el nombre normalizado

No recorta otros espacios interiores. Un usuario vacio no puede conectarse.

Errores de handshake:

- `Usuario requerido`
- `Usuario no activo o sin pago vigente`
- `No se pudo validar usuario`

Una conexion nueva reemplaza al socket anterior del mismo usuario.

## Eventos `tiktok`

El usuario recibe eventos de su sala privada. El namespace `/admin` recibe los eventos de todos los usuarios.

```json
{
  "type": "comment",
  "user": "prueba_live",
  "data": {
    "userId": "1001",
    "nickname": "Nombre",
    "uniqueId": "usuario",
    "avatar": "https://example.com/avatar.jpg",
    "comment": "Hola"
  },
  "ts": 1795630000000
}
```

| Tipo | Datos principales |
|---|---|
| `status` | `live`, opcionalmente `roomId` o `motivo` |
| `comment` | Identidad del usuario y `comment` |
| `gift` | Identidad, `giftName`, `giftId`, `cantidad`, `diamantes` |
| `like` | Identidad, `likes`, `total` |
| `follow` | Identidad |
| `share` | Identidad |
| `join` | Identidad |
| `viewers` | `viewerCount` |

Al aceptar el socket se envia un evento `status` inicial cuyo valor `live` refleja la conexion TikTok actual.

## Namespace administrativo

```js
io(apiUrl + '/admin', {
  auth: { key: ADMIN_KEY }
});

socket.on('tiktok', (event) => {
  console.log(event);
});
```

Sin la clave correcta, Socket.IO rechaza el namespace con `no autorizado`.

## Estadisticas y errores

Las estadísticas de eventos y conexiones se mantienen en memoria para el panel administrativo. La API no guarda sesiones, validaciones ni errores en Sheets; los errores operativos se muestran únicamente en la consola del servidor. Las pestañas `Log` y `error` se crean con encabezados solo si no existen y no reciben filas de log.
