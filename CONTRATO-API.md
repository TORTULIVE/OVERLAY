# Contrato de la API

## Servidor

`api\server.js` crea una aplicacion Express y un servidor Socket.IO en el mismo proceso.

- Puerto HTTP: `PORT`, predeterminado `80`
- Interfaz de escucha: `HOST`, predeterminado `0.0.0.0`
- Namespace de overlays: raiz `/`
- Namespace administrativo: `/admin`
- Ping Socket.IO: cada `10` segundos
- Timeout de ping: `20` segundos

## Variables

| Variable | Uso |
|---|---|
| `PORT` | Puerto HTTP |
| `HOST` | Interfaz de escucha; predeterminado `0.0.0.0` |
| `GAS_API_URL` | Endpoint `POST` de Apps Script |
| `GAS_API_KEY` | Secreto compartido con GAS |
| `EVOLUTION_API_URL` | URL base de Evolution API |
| `EVOLUTION_API_KEY` | Clave enviada en el encabezado `apikey` |
| `EVOLUTION_INSTANCE` | Instancia de Evolution que envía los códigos |
| `ADMIN_KEY` | Secreto obligatorio del panel |
| `OVERLAY_GATEWAY_KEY` | Secreto compartido con el servidor de overlays para autenticar sus solicitudes y conexión |
| `SYNC_MS` | Intervalo de revalidacion; predeterminado `60000` |
| `OVERLAY_ORIGINS` | CORS opcional para clientes Socket.IO externos; el overlay integrado usa una conexión servidor a servidor |
| `OVERLAY_TEMPLATES` | Slugs mostrados por el panel, separados por comas; predeterminado: vacío |

Todas las solicitudes Node a GAS incluyen `apiKey: GAS_API_KEY`. La respuesta debe ser JSON.

Al iniciar, la API solicita la acción GAS `inicializar` para verificar el acceso a Sheets y crear `Log` y `error` vacías si faltan. `RegistroError` se reserva para fallos de verificación/envío y bloqueos anti-spam del registro; la API no escribe logs de sesiones ni eventos en Sheets.

## Autenticacion administrativa

El panel esta en `GET /`.

Las rutas administrativas reciben:

```http
x-admin-key: CLAVE_ADMINISTRATIVA
```

Sin clave o con una clave incorrecta responden `401`.

## Puente privado para el servidor de overlays

El servidor de overlays no se conecta a GAS ni accede a Sheets. Reenvía sus operaciones a estas rutas de la API con el encabezado:

```http
x-overlay-gateway-key: CLAVE_COMPARTIDA
```

La clave debe coincidir con `OVERLAY_GATEWAY_KEY`. Estas rutas son solo para comunicación entre servidores:

| Metodo y ruta | Contrato |
|---|---|
| `POST /overlay/resolve` | Valida una cuenta en GAS y devuelve usuario y vencimiento |
| `POST /overlay/register/request-code` | Valida los datos, aplica límites, comprueba disponibilidad y gestiona el envío OTP o el registro de respaldo |
| `POST /overlay/register/confirm` | Comprueba el desafío OTP y registra la prueba |

El overlay usa `API_URL` para localizar la API. La validación del formulario, los desafíos, el código OTP, los límites e intentos, el envío por Evolution y las auditorías se gestionan en la API. Si el envío OTP falla, la API registra sin OTP; si tiene éxito, solo registra tras confirmar el código. `GAS_API_URL`, `GAS_API_KEY` y las credenciales de Evolution solo se configuran en la API. Los desafíos viven en memoria, vencen a los 5 minutos y permiten 5 intentos; se limita el reenvío a uno por minuto, 3 por WhatsApp y 10 por IP por hora.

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
La sala privada de Socket.IO se crea y administra en la API, no en el servidor de overlays. Su nombre es el usuario normalizado; la API emite a esa sala los eventos de TikTok correspondientes.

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
- Une el socket servidor-a-servidor a la sala privada cuyo nombre es el usuario normalizado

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
