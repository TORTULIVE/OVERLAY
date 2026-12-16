# TikTok Live - README

## Proposito

Este proyecto sirve un panel administrativo, una API en tiempo real y un selector de overlays para transmisiones de TikTok LIVE.

El sistema se compone de tres partes:

| Componente | Archivo principal | Funcion |
|---|---|---|
| API y panel | `api\server.js`, `api\index.html` | Administra usuarios, valida pagos, conecta TikTok LIVE y transmite eventos por Socket.IO |
| Servidor de overlays | `overlay\server.js`, `overlay\index.html` | Valida usuarios, sirve plantillas, retransmite eventos y genera audio TTS |
| Integracion Google | `gas\Code.gs` | Guarda usuarios, configura URLs y escribe registros de sesiones |

Documentacion tecnica:

- [Contrato de la API](CONTRATO-API.md)
- [Contrato GAS](CONTRATO-GAS.md)
- [Contrato del overlay](CONTRATO-OVERLAY.md)
- [Guia de plantillas para el diseñador](overlay/CONTRATO-PLANTILLAS.md)

## Requisitos

- Windows
- Node.js 22.19 o posterior
- Un proyecto Google Apps Script conectado a Google Sheets
- Permisos de red para las cuentas de TikTok LIVE

## Configuracion

Cada servicio tiene su propio archivo `.env`, que no debe subirse a Git. Copia los ejemplos y configura las variables:

```dotenv
# api\.env
PORT=80
HOST=0.0.0.0
GAS_API_URL=https://script.google.com/macros/s/IMPLEMENTACION/exec
GAS_API_KEY=secreto_compartido
EVOLUTION_API_URL=https://evolution.example.com
EVOLUTION_API_KEY=secreto_de_evolution
EVOLUTION_INSTANCE=nombre_de_instancia
ADMIN_KEY=clave_administrativa
OVERLAY_GATEWAY_KEY=secreto_compartido_api_overlay
SYNC_MS=60000
OVERLAY_TEMPLATES=
```

```dotenv
# overlay\.env
OVERLAY_PORT=8080
HOST=0.0.0.0
API_URL=https://api.example.com
WHATSAPP_CONTACT_NUMBER=595981133313
OVERLAY_GATEWAY_KEY=secreto_compartido_api_overlay
OVERLAY_ADMIN_KEY=secreto_largo_para_administrar_plantillas
PIPER_BIN=/opt/piper/bin/piper
VOICE_MODELS_DIR=./voices
LOCAL_TTS_VOICE=piper-es
```

| Variable | Uso |
|---|---|
| `PORT` | Puerto HTTP de la API; predeterminado `80` |
| `OVERLAY_PORT` | Puerto del servidor de overlays; predeterminado `8080` |
| `HOST` | Interfaz de red de escucha en ambos servicios; predeterminado `0.0.0.0`; usa `127.0.0.1` para desarrollo local |
| `API_URL` | En `overlay\.env`, origen público de la API que sirve de puente a GAS y Evolution |
| `WHATSAPP_CONTACT_NUMBER` | En `overlay\.env`, teléfono internacional de contacto de WhatsApp, solo dígitos y con código de país |
| `OVERLAY_ORIGINS` | Opcional en `api\.env`; CORS para clientes Socket.IO externos. El overlay integrado no la necesita |
| `OVERLAY_TEMPLATES` | En `api\.env`, slugs que muestra el panel, separados por comas |
| `GAS_API_URL` | En `api\.env`, URL pública de despliegue de Apps Script |
| `GAS_API_KEY` | En `api\.env`, secreto enviado a GAS |
| `OVERLAY_GATEWAY_KEY` | En ambos archivos, secreto para autenticar la conexión servidor a servidor |
| `OVERLAY_ADMIN_KEY` | En `overlay\.env`, contraseña para administrar las plantillas en `/admin/plantillas` |
| `PIPER_BIN` | En `overlay\.env`, ruta al ejecutable Piper incluido en la imagen |
| `VOICE_MODELS_DIR` | En `overlay\.env`, directorio de modelos Piper |
| `LOCAL_TTS_VOICE` | En `overlay\.env`, voz predeterminada para `/voice/tts` |
| `EVOLUTION_API_URL` | En `api\.env`, URL base de Evolution API |
| `EVOLUTION_API_KEY` | En `api\.env`, clave enviada en el encabezado `apikey` |
| `EVOLUTION_INSTANCE` | En `api\.env`, instancia de Evolution que enviará los códigos |
| `ADMIN_KEY` | En `api\.env`, clave obligatoria del panel y las rutas administrativas |
| `SYNC_MS` | En `api\.env`, milisegundos entre revalidaciones automaticas; predeterminado `60000` |

No incluyas secretos en el repositorio, páginas públicas ni URLs. Las claves administrativas solo deben ingresarlas los administradores y enviarse por HTTPS. Solo la API accede a GAS y Evolution; el overlay usa `API_URL` y se autentica ante la API con `OVERLAY_GATEWAY_KEY`, que debe coincidir en ambos servicios. `OVERLAY_ADMIN_KEY` protege la administración de plantillas. GAS debe tener el mismo `GAS_API_KEY` que la API en la propiedad de script `API_KEY`.
El contenedor del overlay incluye Piper, espeak-ng y los modelos de voz en `overlay\voices`; la plantilla usa `/voice/status` y `/voice/tts` en el mismo servidor. No necesita otra API de voz ni un secreto en el HTML.
En la página principal, cada usuario puede configurar Voz 1 y Voz 2, alternar la voz activa y escuchar una muestra. Las preferencias se guardan en `OVERLAYS_DIR`, por lo que persisten con el volumen `/data/overlays` del contenedor.
Después de modificar `gas\Code.gs`, actualiza el despliegue de la aplicación web de Apps Script para habilitar la disponibilidad de usuarios, las pruebas de 8 días y la auditoría de intentos fallidos. Reinicia los servidores Node para aplicar los cambios locales.

Al iniciar, la API prueba la conexión con GAS y crea las hojas faltantes. El overlay no accede a GAS ni a Sheets: reenvía las solicitudes de validación y registro a la API mediante `OVERLAY_GATEWAY_KEY`. `Log` y `error` se crean vacías con encabezados solo si no existen. `RegistroError` se crea para guardar fallos de verificación/envío y bloqueos anti-spam, con el WhatsApp enmascarado y una IP resumida; nunca se almacena el código enviado. `Config` se crea inicialmente así:

| clave | valor |
|---|---|
| `API_URL` | `http://localhost` |
| `OVERLAY_URL` | `http://localhost:8080` |

En producción, reemplaza ambos valores por los orígenes públicos. Deben ser URLs `http` o `https` sin credenciales ni ruta adicional.

## Inicio

Instala cada servicio por separado desde la raiz:

```bat
cd api
npm install
copy .env.example .env
npm start
```

En otra terminal, instala e inicia el overlay:

```bat
cd overlay
npm install
copy .env.example .env
npm start
```

Los archivos `.bat` inician cada servicio desde su carpeta. Para iniciar ambos juntos, configura los dos `.env` e instala las dependencias en ambas carpetas; luego, desde la raiz:

```bat
iniciar-servidores.bat
```

El lanzador conjunto detiene procesos que ocupen los puertos configurados, espera hasta 30 segundos a que ambos servidores estén disponibles, abre el panel y el selector, y detiene ambos al salir.

Para publicar solo uno, sube el repositorio y ejecuta `npm install` dentro de `api` o `overlay`, respectivamente. Cada carpeta tiene su propio `package.json`, lockfile y `.env.example`; el `.env` real y `node_modules` están excluidos de Git.

## Despliegue del overlay en EasyPanel

1. Crea un servicio de tipo **App** conectado al repositorio y configura `overlay` como directorio raíz. EasyPanel encontrará `overlay/Dockerfile` automáticamente. Los modelos Piper están en Git LFS: el checkout debe descargar los objetos LFS antes de construir. El Dockerfile verifica sus SHA-256 y detiene el build con un error explícito si recibe punteros o archivos incompletos.
2. Expón el puerto interno `8080` y activa HTTPS en el dominio público.
3. En las variables de entorno del servicio, configura `OVERLAY_PORT=8080`, `API_URL`, `OVERLAY_GATEWAY_KEY` y un `OVERLAY_ADMIN_KEY` largo y único. El gateway debe coincidir con el configurado en la API; no agregues comillas.
4. Monta un volumen persistente en `/data/overlays` para conservar las plantillas y su estado entre despliegues.
5. Despliega el servicio y abre `https://TU_OVERLAY/admin/plantillas`. El navegador pedirá autenticación básica: usuario `admin` y la contraseña de `OVERLAY_ADMIN_KEY`.

Desde esa ruta puedes subir un ZIP, publicar, archivar/restaurar o eliminar plantillas y configurar por plantilla el indicador de conexión. El indicador usa verde para conexión LIVE, amarillo para conectar/reintentar y rojo para fallos. Un ZIP debe incluir `index.html` en la raíz o dentro de una única carpeta raíz. El primer volumen se inicializa con las plantillas incluidas en la imagen; las subidas posteriores quedan en el volumen y no requieren redeplegar.

La API es un servicio separado y también debe desplegarse. Usa `tiklive` para consultar el estado de la sala, obtener el `ttwid` anónimo y abrir directamente el WebSocket de TikTok LIVE; no requiere un firmador externo o local ni un navegador. TikTok puede bloquear su protocolo privado, especialmente desde direcciones IP de centros de datos, así que el despliegue no garantiza conectividad con salas LIVE.

1. Crea otro servicio **App** desde el mismo repositorio, esta vez con `api` como directorio raíz. EasyPanel usará `api/Dockerfile`.
2. Expón el puerto interno `8080` y asigna un dominio HTTPS para el panel.
3. Configura `PORT=8080`, `GAS_API_URL`, `GAS_API_KEY`, `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE`, `ADMIN_KEY` y `OVERLAY_GATEWAY_KEY`. Usa el mismo `GAS_API_KEY` que GAS y el mismo `OVERLAY_GATEWAY_KEY` que el overlay.
4. Despliega la API. No requiere volumen persistente: sus usuarios conectados, sesiones LIVE y estadísticas viven en memoria y se reinician al redeplegar.

Sin la API, el overlay puede servir la interfaz, pero no podrá retransmitir eventos LIVE.

## Flujo operativo

1. El cliente ingresa su usuario de TikTok, WhatsApp y ubicación.
2. El overlay reenvía el formulario a la API; la API valida los datos, aplica límites y solicita a Evolution el envío de un código aleatorio de seis dígitos.
3. Si Evolution responde con HTTP exitoso, la API conserva el desafío y registra en GAS solo tras validar el OTP. Si el envío falla o no responde, la API registra directamente sin pedir OTP. El mismo usuario no puede volver a reclamar otra prueba.
4. La API mantiene los desafíos en memoria: vencen en 5 minutos, permiten 5 intentos y se limita el envío a uno por minuto, hasta 3 por WhatsApp y 10 por IP cada hora.
5. En el navegador normal, la página pública muestra la opción de instalar tortu.live; solo la PWA permite crear una cuenta o elegir una plantilla.
6. La PWA instalada guarda el usuario en `localStorage` y valida la cuenta en cada inicio.
7. El cliente elige una plantilla desde el selector y la abre.
8. La plantilla se conecta únicamente al servidor de overlays.
9. El servidor de overlays consulta la API, que actúa como puente a GAS, y abre una conexión privada con la API.
10. La API valida el usuario con GAS, crea la conexión TikTok LIVE y une el socket del overlay a la sala privada del usuario; la API emite sus eventos y el overlay los retransmite a la plantilla.

El botón de WhatsApp abre un chat con el programador en `+595 981 133313`. Si la cuenta venció, el selector informa el vencimiento e invita a solicitar una ampliación por WhatsApp.

Crear o listar usuarios no inicia una conexion TikTok. La conexion comienza cuando un overlay se autentica correctamente.

## Plantillas y administración

En el panel `https://TU_API/admin` puedes activar/desactivar usuarios y plantillas, y activar/desactivar la marca de agua por plantilla. La API usa la URL `OVERLAY_URL` guardada en la hoja `Config` y el secreto compartido `OVERLAY_GATEWAY_KEY` para comunicarse con el overlay. Desactivar un usuario corta su acceso sin borrar sus datos ni cambiar su vencimiento.

Para subir o eliminar plantillas, abre `https://TU_OVERLAY/admin/plantillas`. Cada ZIP publicado se guarda en una carpeta propia con su HTML y recursos. Archivar oculta el overlay del selector sin borrar los archivos; eliminar borra permanentemente esa carpeta. La guía para preparar el ZIP está en [Contrato de plantillas](overlay/CONTRATO-PLANTILLAS.md).

## Estado en memoria

La API mantiene usuarios, sesiones TikTok, sockets, estadísticas, desafíos OTP y límites de registro en memoria. Reiniciar Node:

- Cierra las conexiones activas
- Pierde la lista cargada de usuarios
- Reinicia los contadores de la sesion
- Invalida los desafíos OTP pendientes y reinicia sus límites en memoria
- Hace que los overlays se vuelvan a conectar

Las pestañas `Log` y `error` no reciben registros; solo se crean con encabezados si faltan. `RegistroError` contiene únicamente intentos fallidos y bloqueos, nunca códigos OTP ni números completos de WhatsApp.

## Seguridad y red

- El panel exige `ADMIN_KEY` en `x-admin-key`.
- Socket.IO exige la misma clave en el namespace `/admin`.
- La API solo acepta conexiones Socket.IO de overlays que presenten `OVERLAY_GATEWAY_KEY`.
- El servidor de overlays valida cada conexión del navegador y retransmite solo los eventos de ese usuario desde la API.
- El navegador no conoce la URL de la API ni se conecta directamente a ella.
- Solo puede existir un overlay activo por usuario; una conexion nueva reemplaza a la anterior.
- La API elimina un `@` inicial y convierte el usuario a minusculas.
- La geolocalizacion se incluye solamente si el usuario la autoriza.
- El navegador puede rechazar el Screen Wake Lock y la geolocalizacion; ambos requieren contextos compatibles, normalmente HTTPS o `localhost`.
