# Contrato del overlay

## Servidor estatico

`overlay\server.js` escucha en `OVERLAY_PORT`, predeterminado `8080`, y en `HOST`, predeterminado `0.0.0.0`.
El servidor requiere `API_URL` con el origen de la API, `OVERLAY_GATEWAY_KEY` compartido con la API y `OVERLAY_ADMIN_KEY` para administrar plantillas. No necesita credenciales de GAS ni Evolution. `OVERLAYS_DIR` define el directorio de plantillas; por defecto es `overlay\overlays\`.

El envío de códigos de registro se realiza desde la API mediante Evolution API. El overlay no necesita configurar ni conoce sus credenciales.

Las rutas principales son:

| Metodo y ruta | Respuesta |
|---|---|
| `GET /` | Selector de plantillas |
| `GET /__overlays.json` | Array de slugs disponibles |
| `GET /admin/plantillas` | Administrador protegido de plantillas |
| `GET /admin/api/plantillas` | Lista publicada y archivada para el administrador |
| `POST /admin/api/plantillas/:slug/upload` | Valida y publica un ZIP de plantilla |
| `PATCH /admin/api/plantillas/:slug` | Archiva o restaura con `{ "archived": true/false }` |
| `DELETE /admin/api/plantillas/:slug` | Elimina permanentemente una plantilla y sus recursos |
| `POST /register/request-code` | Reenvía los datos de registro a la API; devuelve el desafío OTP o el alta de respaldo |
| `POST /register/confirm` | Reenvía a la API la confirmación del desafío OTP |
| `POST /resolve` | Valida un usuario y devuelve su fecha de vencimiento |
| `GET /voice/status` | Devuelve las voces locales disponibles |
| `GET /voice/preferences?username=USUARIO` | Consulta las dos voces y la voz activa del usuario |
| `PUT /voice/preferences` | Guarda las dos voces y la selección activa del usuario |
| `POST /voice/tts` | Valida al usuario y genera audio WAV localmente |
| `Socket.IO /` | Valida el usuario y retransmite sus eventos desde la API |
| `GET /manifest.webmanifest` | Manifiesto PWA |
| `GET /service-worker.js` | Service worker |
| `GET /icons/*` | Iconos PWA |
| `GET /<slug>/` | Plantilla correspondiente |
| `GET /<slug>/...` | Recursos de `overlay\overlays\<slug>\` |
| `GET /_plantilla/<slug>/` | Ruta compartida heredada; devuelve `carrera-pais-1` si existe como plantilla disponible |

Las plantillas que incluyen `/overlay-client.js` pronuncian automáticamente los comentarios y regalos mediante `POST /voice/tts`, usando la voz activa configurada para el usuario. No hace falta modificar cada plantilla; el resto de eventos solo se entrega a `onEvent`.

Los slugs se obtienen de los archivos `.html` heredados y de carpetas con `index.html` dentro de `OVERLAYS_DIR`. Se normalizan a minusculas y solo admiten letras, numeros y guiones.

## Administracion y publicación de plantillas

Abre `/admin/plantillas` en el dominio del overlay. La autenticación HTTP Basic usa el usuario fijo `admin` y la contraseña `OVERLAY_ADMIN_KEY`. Los cambios requieren origen del mismo dominio.

El ZIP se envía como cuerpo `application/zip` y puede contener `index.html` en la raíz o todos sus archivos bajo una única carpeta raíz. El HTML y sus recursos quedan en `OVERLAYS_DIR/<slug>/`; el selector los publica automáticamente. El slug admite hasta 64 letras minúsculas, números y guiones, empezando por letra o número. No se reemplaza una plantilla existente: primero hay que eliminarla o elegir otro slug.

Por seguridad, el servidor limita el ZIP comprimido a 25 MB, el contenido extraído a 100 MB, cada archivo a 25 MB y el total a 1000 archivos. Rechaza rutas fuera de la carpeta, duplicados, archivos cifrados y enlaces simbólicos. El contenido publicado es HTML estático; solo sube archivos de diseñadores de confianza.

**Archivar** impide que el slug aparezca en el selector y que se sirva la plantilla, pero conserva sus archivos y permite restaurarla. **Eliminar** borra la carpeta y no se puede deshacer desde el administrador.

Cada plantilla tiene una opción persistente para mostrar el indicador de conexión, habilitado al publicar. El indicador muestra el usuario de la URL y cambia entre verde (LIVE conectado), amarillo (conectando/reintentando) y rojo (fallo). Se actualiza desde el administrador sin volver a subir el ZIP.

El servidor inyecta el desbloqueo de audio en todas las plantillas. El navegador puede exigir una primera interacción del usuario; al tocar o hacer clic en el overlay, se reintentan los audios que fueron bloqueados.

En Docker, configura un volumen persistente montado en `/data/overlays` (el `Dockerfile` declara ese punto de montaje). La primera inicialización copia allí las plantillas incluidas en la imagen. Si no se monta almacenamiento persistente, el contenido subido puede perderse al reemplazar el contenedor. En desarrollo, el directorio predeterminado `overlay\overlays\` permite seguir usando plantillas guardadas en el repositorio.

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

Las plantillas nuevas se publican desde `/admin/plantillas` subiendo un ZIP. Cada overlay usa una carpeta `overlay\overlays\<slug>\` con `index.html` y sus recursos. Las plantillas antiguas guardadas como `overlay\overlays\<slug>.html` siguen siendo compatibles.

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

## Sintesis de voz para plantillas

El servidor del overlay ofrece síntesis de voz a las plantillas mediante estas rutas. La plantilla no necesita conocer el motor interno ni conectarse a otro servicio.

La plantilla llama a estas rutas del mismo dominio:

| Método y ruta del overlay | Función |
|---|---|
| `GET /voice/status` | Consulta las voces disponibles y la voz predeterminada |
| `GET /voice/preferences?username=USUARIO` | Consulta las dos voces y cuál está activa para el usuario |
| `PUT /voice/preferences` | Guarda las voces 1 y 2 y alterna cuál está activa |
| `POST /voice/tts` | Valida al usuario y devuelve el audio WAV |

Las preferencias usan los identificadores de voz y el número de la voz activa:

```json
{
  "username": "prueba_live",
  "voice1": "piper-es",
  "voice2": "piper-mx-ald",
  "activeVoice": 2
}
```

`GET /voice/status` devuelve el identificador predeterminado en `voice` y las voces seleccionables en `voices`:

```json
{
  "status": "ok",
  "engine": "Piper / espeak-ng",
  "voice": "piper-es",
  "voices": [
    "piper-es",
    "piper-mx-ald",
    "piper-mx-claude",
    "piper-ar-daniela",
    "es",
    "es-419"
  ]
}
```

En la página principal, el usuario elige un modelo para Voz 1 y otro para Voz 2. **Cambiar** alterna la voz activa; **Escuchar** reproduce una prueba. La selección se guarda por usuario y se aplica a sus plantillas en OBS. Los valores son identificadores técnicos, no nombres descriptivos.

`POST /voice/tts` recibe el usuario y una frase libre en `text`. Si omite `voice`, el servidor usa la voz activa guardada; si se incluye, ese modelo se usa solo para esa solicitud, como en la prueba de la página principal:

```json
{
  "username": "prueba_live",
  "text": "¡María envió 2 rosas!"
}
```

El overlay valida `username` con la API principal antes de leer o guardar preferencias y generar el audio. Si aún no se configuraron preferencias, Voz 1 usa `LOCAL_TTS_VOICE` (por defecto `piper-es`) y Voz 2 usa otra voz disponible. En caso de éxito, responde con audio WAV (`Content-Type: audio/wav`); los errores devuelven JSON con `error`.

Ejemplo de plantilla que pronuncia los regalos usando la voz activa configurada en la página principal:

```js
const username = new URLSearchParams(location.search).get("user");

async function speak(text) {
  const response = await fetch("/voice/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username,
      text,
    }),
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.error || "No se pudo generar el audio");
  }
  const audioUrl = URL.createObjectURL(await response.blob());
  const player = new Audio(audioUrl);
  player.addEventListener("ended", () => URL.revokeObjectURL(audioUrl), { once: true });
  await player.play();
}

// Dentro de onEvent, por ejemplo:
// if (event.type === "gift") {
//   const { nickname, giftName, cantidad } = event.data;
//   speak(`${nickname || event.user} envió ${cantidad || 1} ${giftName || "un regalo"}.`);
// }
```

El texto de `text` es una frase libre, no un objeto de evento ni SSML. Comprueba que los campos del evento existan y usa `textContent` para mostrarlos. El navegador reproduce el WAV; en móviles puede requerirse un primer toque. La plantilla no recibe secretos: el servidor del overlay usa su `OVERLAY_GATEWAY_KEY` únicamente para validar al usuario con la API principal.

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

El overlay no añade tonos ni sonidos arcade a los eventos. Cada plantilla puede reproducir sus propios archivos de audio; en móviles, el navegador puede exigir una interacción inicial y el cliente reintenta los audios HTML pendientes tras el primer toque o clic.

La PWA solicita mantener la pantalla encendida mientras está abierta y visible. El bloqueo se libera al ocultar o cerrar la página y se solicita de nuevo al volver. El navegador o el sistema operativo pueden denegarlo o liberarlo por ahorro de batería; la aplicación no puede mantener despierta la pantalla cuando está en segundo plano.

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
- Cachea la capa compartida `/overlay-chrome.js` del indicador y la marca
- Cachea plantillas cuando una respuesta contiene `X-Overlay-Template: true`
- No intercepta llamadas a `/socket.io/`
- Sirve recursos cacheados cuando el servidor es inaccesible
- Elimina versiones antiguas de cache al activarse

La interfaz guarda el usuario en `localStorage` como `overlayUsername`. Cuando se abre mediante `start_url: /`, el selector recupera y valida el usuario guardado, sin exigir que vuelva a escribirse. No se guarda la URL de API ni la ubicacion.

Al pulsar Conectar, la interfaz solicita un Screen Wake Lock. Al pulsar Desconectar se libera. El navegador puede rechazarlo o revocarlo automaticamente al cambiar de visibilidad.

La geolocalizacion y el Wake Lock requieren soporte del navegador y un contexto seguro: normalmente HTTPS, con excepcion de `localhost`.
