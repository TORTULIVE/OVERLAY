# Contrato del overlay

## Servidor estatico

`overlay\server.js` escucha en `OVERLAY_PORT`, predeterminado `8080`, y en `HOST`, predeterminado `0.0.0.0`.
El servidor requiere `API_URL` con el origen de la API y `OVERLAY_GATEWAY_KEY`, configurado con el mismo secreto que usa la API, para validar usuarios, registrar pruebas, solicitar códigos y crear la conexión privada entre ambos servicios. No necesita credenciales de GAS ni Evolution.

El envío de códigos de registro se realiza desde la API mediante Evolution API. El overlay no necesita configurar ni conoce sus credenciales.

Las rutas principales son:

| Metodo y ruta | Respuesta |
|---|---|
| `GET /` | Selector de plantillas |
| `GET /__overlays.json` | Array de slugs disponibles |
| `POST /register/request-code` | Reenvía los datos de registro a la API; devuelve el desafío OTP o el alta de respaldo |
| `POST /register/confirm` | Reenvía a la API la confirmación del desafío OTP |
| `POST /resolve` | Valida un usuario y devuelve su fecha de vencimiento |
| `Socket.IO /` | Valida el usuario y retransmite sus eventos desde la API |
| `GET /manifest.webmanifest` | Manifiesto PWA |
| `GET /service-worker.js` | Service worker |
| `GET /icons/*` | Iconos PWA |
| `GET /<slug>/` | Plantilla correspondiente |
| `GET /<slug>/...` | Recursos de `overlay\overlays\<slug>\` |
| `GET /_plantilla/<slug>/` | Ruta compartida heredada; devuelve `carrera-pais-1` si existe como plantilla disponible |

Los slugs se obtienen de los archivos `.html` de `overlay\overlays\`. Se normalizan a minusculas y solo admiten letras, numeros y guiones.

## URL universal

GAS genera enlaces con el siguiente formato:

```text
https://overlays.example.com/?user=prueba_live
```

El selector:

- Lee `user`
- Normaliza espacios exteriores, `@` inicial y mayusculas
- Envía `{ "usuario": "prueba_live" }` a `POST /resolve`
- Muestra plantillas solo si la API valida el usuario contra GAS
- Conserva el usuario al abrir una plantilla

No asigna ni persiste una plantilla predeterminada por usuario.

## Registro de cliente y prueba

La página principal solicita un usuario de TikTok (2-24 caracteres: letras, números, punto o guion bajo), WhatsApp y ubicación. El buscador de país muestra bandera y prefijo; el navegador normaliza el número a E.164, por ejemplo `+595981123456`.

```http
POST /register/request-code
Content-Type: application/json
```

```json
{
  "usuario": "prueba_live",
  "whatsapp": "+595981123456",
  "pais": "PY",
  "geolocalizacion": {
    "latitude": -25.3,
    "longitude": -57.6,
    "accuracy": 25,
    "timestamp": 1795630000000
  }
}
```

El servidor de overlays reenvía los datos del formulario a la API. La API valida el usuario, WhatsApp y ubicación; genera y guarda el desafío OTP; y solicita el envío a Evolution API. Si Evolution responde con HTTP exitoso, la API devuelve un identificador de desafío y la interfaz solicita el OTP; el código vence en 5 minutos y permite 5 intentos. Solo después de que el cliente envía el código correcto a `POST /register/confirm`, la API registra una única fila en GAS.

Si Evolution devuelve un error, no responde o no está configurado, la interfaz no solicita el OTP y la API registra la cuenta directamente. En ese flujo, no se valida la titularidad del número.

La API permite reenviar después de 60 segundos, con un máximo de 3 envíos por número y 10 por IP cada hora. Los intentos fallidos y límites se anotan en `RegistroError`, como máximo una vez cada 5 minutos por tipo e IP y con tope de 500 entradas por hora. La hoja guarda el número parcialmente oculto y un hash temporal de la IP; nunca registra el código ni los envíos exitosos. `Log` y `error` no se rellenan.

La confirmación incluye el identificador de desafío devuelto al pedir el código:

```http
POST /register/confirm
Content-Type: application/json
```

```json
{
  "verificationId": "8af17c2d-2a26-4d08-9c38-7d7a6406f031",
  "codigo": "123456"
}
```

Un usuario existente recibe `409`; el plazo no se reinicia ni se amplía. Si GAS devuelve `server_error`, el overlay indica que hay que revisar el nombre de la hoja y actualizar el despliegue de Apps Script.

Tras el alta, el navegador guarda el usuario en `localStorage` como `overlayUsername` y muestra las plantillas. En los siguientes inicios de la PWA, el selector recupera y vuelve a validar ese usuario.

El botón pequeño rojo **Quitar usuario** borra `overlayUsername` únicamente de ese dispositivo y vuelve al registro; no elimina la cuenta ni los datos guardados en Google Sheets. También está disponible desde la pantalla de la plantilla y desconecta el overlay antes de volver al inicio.

Si una cuenta existente venció, `POST /resolve` responde `403` con `error: "expired"`. El selector informa del vencimiento y muestra un enlace de WhatsApp para pedir una ampliación. El mismo contacto aparece en el registro y en la interfaz del overlay.

## Resolucion

Solicitud:

```http
POST /resolve
Content-Type: application/json
```

```json
{ "usuario": "prueba_live" }
```

Respuesta exitosa:

```json
{
  "usuario": "prueba_live",
  "vence": "2026-12-31"
}
```

El servidor de overlays reenvía la validación a la API mediante `POST /overlay/resolve`, autenticándose con `OVERLAY_GATEWAY_KEY`. La API realiza el POST autenticado a GAS. El overlay no configura `GAS_API_URL` ni `GAS_API_KEY` y no accede directamente a Sheets.
La API inicializa las hojas al arrancar; el servidor de overlays no envía acciones directamente a GAS.

Codigos de error:

| Codigo | Significado |
|---|---|
| `400` | Usuario invalido |
| `403` | Usuario inexistente, vencido o sin pago vigente |
| `502` | GAS sin respuesta valida o configuracion incompleta |
| `503` | Falta la configuración de API en el servidor de overlays |

Los errores de registro y validación se muestran en la consola del servidor; no se escriben en las pestañas `Log` ni `error`. Esas pestañas solo se crean con encabezados si todavía no existen.

## Plantillas

No se incluyen plantillas inicialmente. Agrega un archivo HTML estático a `overlay\overlays\`; el selector lo detectará y lo mostrará después de validar al usuario. Los recursos específicos pueden guardarse en una carpeta `overlay\overlays\<slug>\`.

## Eventos en vivo

El diseñador puede incluir el cliente gestionado por el servidor y trabajar con los eventos, sin configurar Socket.IO, GAS ni la URL de la API:

```html
<script src="/overlay-client.js"></script>
```

```js
const connection = window.OverlayClient.connect({
  username: 'prueba_live',
  onEvent(event) {
    // Aplicar las reglas de juego y actualizar la plantilla.
  },
});
```

El servidor de overlays valida el usuario mediante la API y, si está activo, conecta a la API desde el servidor usando `OVERLAY_GATEWAY_KEY`. La API crea y administra la sala Socket.IO del usuario normalizado; el overlay no crea salas, solo recibe los eventos de esa sala y los retransmite a la plantilla. La clave y la URL de la API nunca llegan al navegador. `connection.disconnect()` cierra la conexión.

El overlay muestra los eventos en una lista limitada a los ultimos 100 elementos y mantiene un detalle JSON de cada evento.

## Evento recibido

```json
{
  "type": "comment",
  "user": "prueba_live",
  "data": {
    "nickname": "Nombre",
    "uniqueId": "usuario",
    "avatar": "https://example.com/avatar.jpg",
    "comment": "Hola"
  },
  "ts": 1795630000000
}
```

Tipos emitidos por la API:

| Tipo | Informacion principal |
|---|---|
| `status` | Estado `live`; puede incluir `roomId` o `motivo` |
| `comment` | Usuario y `comment` |
| `gift` | Usuario, `giftName`, `giftId`, `cantidad`, `diamantes` |
| `like` | Usuario, `likes`, `total` |
| `follow` | Usuario |
| `share` | Usuario |
| `join` | Usuario |
| `viewers` | `viewerCount` |

La conexión privada entre API y overlay se une en la API a la sala del usuario autenticado y recibe únicamente sus eventos. El overlay valida de nuevo el usuario y entrega al navegador solo los eventos de esa cuenta.

## PWA

El manifiesto declara:

- Nombre: `TikTok LIVE Overlay`
- `start_url: /`
- `scope: /`
- `display: fullscreen`

El service worker:

- Cachea el manifiesto, iconos, selector y plantillas descubiertas
- Cachea el cliente compartido `/overlay-client.js`
- Cachea plantillas cuando una respuesta contiene `X-Overlay-Template: true`
- No intercepta llamadas a `/socket.io/`
- Sirve recursos cacheados cuando el servidor es inaccesible
- Elimina versiones antiguas de cache al activarse

La interfaz guarda el usuario en `localStorage` como `overlayUsername`. Cuando se abre mediante `start_url: /`, el selector recupera y valida el usuario guardado, sin exigir que vuelva a escribirse. No se guarda la URL de API ni la ubicacion.

Al pulsar Conectar, la interfaz solicita un Screen Wake Lock. Al pulsar Desconectar se libera. El navegador puede rechazarlo o revocarlo automaticamente al cambiar de visibilidad.

La geolocalizacion y el Wake Lock requieren soporte del navegador y un contexto seguro: normalmente HTTPS, con excepcion de `localhost`.
