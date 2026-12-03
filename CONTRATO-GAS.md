# Contrato GAS

## Proyecto Apps Script

El archivo `gas\Code.gs` implementa una aplicación web con `doPost`.

Configura estas propiedades del proyecto con **Propiedades del script**:

| Propiedad | Requerida | Uso |
|---|---|---|
| `API_KEY` | Si | Secreto compartido validado en todas las solicitudes |
| `SPREADSHEET_ID` | Opcional | ID de Sheets; el codigo tiene un valor alternativo |
| `SHEET_NAME` | Opcional | Nombre de la pestaña de usuarios; por defecto se usa o crea `Usuario` |
| `DIAS_SERVICIO` | Opcional | Dias sumados a `fecha_pago`; predeterminado `30` |

Sin `SHEET_NAME`, GAS busca una pestaña existente llamada `Usuario`, `usuario`, `Usuarios` o `SHEET_NAME`, en ese orden. Si no encuentra ninguna, crea `Usuario`. Si se configura `SHEET_NAME`, usa esa pestaña y la crea si aún no existe.

## Hojas

### Usuarios

GAS comprueba y corrige los encabezados al acceder a la pestaña. Una hoja nueva recibe estos encabezados:

| Encabezado | Campo |
|---|---|
| `usuario` | Usuario de TikTok |
| `estado` | Booleano de acceso; nuevas cuentas se registran como `TRUE` |
| `whatsapp` | Teléfono internacional E.164 |
| `pais_registro` | País identificado por el prefijo del WhatsApp y la selección del cliente |
| `geolocalizacion_registro` | Latitud, longitud, precisión y hora en JSON |
| `fecha_registro` | Fecha y hora del alta |
| `fecha_vencimiento` | Fecha hasta la que el usuario puede acceder |
| `fecha_pago` | Fecha base para usuarios creados desde el panel |
| `enlace_google_maps` | Enlace de Google Maps generado con latitud y longitud |

En hojas existentes se reconocen nombres antiguos como `fecha_pago`, `vence`, `geolocalizacion` y `pais`. Los encabezados faltantes se agregan sin borrar columnas ni filas existentes; los datos de las columnas C y D de pruebas anteriores se detectan si contienen un teléfono E.164 y una fecha. Las filas previas sin estado reciben `TRUE`, el país se completa desde WhatsApp cuando es posible, el vencimiento faltante se calcula según `DIAS_SERVICIO` y `enlace_google_maps` se completa desde la geolocalización disponible.

`fecha_pago` puede ser una celda de fecha o texto `YYYY-MM-DD` o `DD/MM/YYYY`.

### Config

GAS crea la pestaña `Config` si no existe, con estos encabezados y valores iniciales:

| clave | valor |
|---|---|
| `API_URL` | `http://localhost` |
| `OVERLAY_URL` | `http://localhost:8080` |

En configuración existente, los valores no vacíos se conservan; los valores faltantes o vacíos reciben estos valores iniciales. Para producción, reemplázalos por los orígenes públicos. Los valores deben ser URLs `http` o `https`, sin credenciales ni ruta adicional. GAS elimina barras finales antes de construir enlaces.

### Log

GAS crea `Log` con estos encabezados solo si la pestaña no existe. No agrega registros de sesiones, validaciones ni eventos a esta pestaña:

```text
timestamp
tipo
sessionId
usuario
ip
geolocalizacion
userAgent
conectadoEn
desconectadoEn
duracionMs
evento
detalleEvento
eventosTotales
eventosPorTipo
estadisticas
motivo
enlace_google_maps
```

### error

GAS crea `error` con estos encabezados solo si la pestaña no existe. No agrega errores a esta pestaña:

```text
fecha_hora
origen
accion
metodo
ruta
estado_http
codigo
mensaje
detalle
stack
usuario
```

### RegistroError

GAS crea `RegistroError` con estos encabezados solo si la pestaña no existe. Aquí se anotan fallos de envío/verificación y bloqueos anti-spam; nunca se guardan códigos ni números completos de WhatsApp:

```text
fecha_hora
tipo
usuario
whatsapp_mascarado
ip_hash
motivo
```

## Transporte

Los POST usan `Content-Type: application/json`:

```json
{
  "apiKey": "secreto_compartido"
}
```

Una clave ausente o incorrecta devuelve `false`.

## Acciones

### Inicializar hojas

Al iniciar, solo la API envía esta acción autenticada para comprobar la conexión a Sheets y crear las pestañas faltantes con sus encabezados. El servidor de overlays no se conecta directamente a GAS:

```json
{
  "accion": "inicializar",
  "apiKey": "secreto_compartido"
}
```

Inicializa `Usuario`, `Config`, `Log`, `error` y `RegistroError`. `Log` y `error` se crean vacías con encabezados solo si faltan; `RegistroError` se crea para guardar intentos fallidos. Devuelve `{ "ok": true, "hojas": [...] }`. Si Sheets no está disponible o la configuración no es válida, GAS responde con un error y la API lo muestra en su log.

### Comprobar usuario para registro

Antes de enviar el código, el backend consulta si el nombre de usuario ya existe; esta acción no agrega una fila:

```json
{
  "accion": "verificar_registro",
  "usuario": "prueba_live",
  "apiKey": "secreto_compartido"
}
```

Devuelve `{ "disponible": true }` o `{ "disponible": false }`.

### Registrar una prueba

Tras comprobar el código de WhatsApp, la API envía esta acción a GAS sin exponer la clave:

```json
{
  "accion": "registrar_prueba",
  "usuario": "prueba_live",
  "whatsapp": "+595981123456",
  "pais": "PY",
  "geolocalizacion": {
    "latitude": -25.3,
    "longitude": -57.6,
    "accuracy": 25,
    "timestamp": 1795630000000
  },
  "apiKey": "secreto_compartido"
}
```

GAS valida el usuario, el teléfono E.164, el país/prefijo y la geolocalización, impide registrar otra vez un usuario ya existente y crea una fila con estado `TRUE`, teléfono, país, ubicación, fecha de registro, fecha de vencimiento y fecha de pago. La prueba dura 8 días calendario desde el alta, inclusive en el día de vencimiento, independientemente de `DIAS_SERVICIO`.

La API solo llama a esta acción después de comprobar el código de WhatsApp. Un código incorrecto nunca crea ni modifica una fila de `Usuario`.

Respuesta:

```json
{
  "ok": true,
  "usuario": "prueba_live",
  "vence": "2026-12-05",
  "url": "https://overlays.example.com/?user=prueba_live",
  "api_url": "https://api.example.com",
  "activo": true
}
```

Errores: `invalid_input` para usuario, teléfono, país o geolocalización inválidos; `duplicate` si el usuario ya existe; `config_incomplete` si faltan las URLs públicas.

### Validar

Solicitud:

```json
{
  "usuario": "prueba_live",
  "apiKey": "secreto_compartido"
}
```

Respuesta activa:

```json
{
  "usuario": "prueba_live",
  "fecha_pago": "2026-01-01",
  "vence": "2026-12-31",
  "url": "https://overlays.example.com/?user=prueba_live",
  "api_url": "https://api.example.com",
  "activo": true
}
```

Devuelve `false` si el usuario no existe, está deshabilitado o la fecha no es válida; devuelve `{ "error": "expired" }` cuando una cuenta existente ya venció. Para usuarios anteriores, el vencimiento se calcula sumando `DIAS_SERVICIO`; para filas con una fecha explícita, usa `fecha_vencimiento`. El día de vencimiento sigue siendo válido.

Si `Config` es incompleta devuelve:

```json
{ "error": "config_incomplete" }
```

### Crear

Solicitud:

```json
{
  "accion": "crear",
  "usuario": "prueba_live",
  "fecha_pago": "2026-12-31",
  "apiKey": "secreto_compartido"
}
```

Respuesta:

```json
{
  "ok": true,
  "usuario": "prueba_live",
  "fecha_pago": "2026-12-31",
  "vence": "2027-01-30",
  "url": "https://overlays.example.com/?user=prueba_live",
  "activo": true
}
```

Errores:

- `{ "error": "invalid_input" }`
- `{ "error": "duplicate" }`
- `{ "error": "config_incomplete" }`

GAS guarda la fecha de pago y genera los valores de estado, registro y vencimiento usando los encabezados de la hoja.

### Listar

Solicitud:

```json
{
  "accion": "listar",
  "apiKey": "secreto_compartido"
}
```

Respuesta:

```json
{
  "ok": true,
  "usuarios": [
    {
      "usuario": "prueba_live",
      "fecha_pago": "2026-01-01",
      "vence": "2026-12-31",
      "url": "https://overlays.example.com/?user=prueba_live",
      "habilitado": true,
      "activo": true
    }
  ]
}
```

`habilitado` refleja la columna `estado`; `activo` también requiere que la fecha de vencimiento sea válida y vigente. Los registros con fechas inválidas se incluyen con `vence: null` y `activo: false`. Las pruebas usan el valor de `fecha_vencimiento`; los usuarios antiguos sin esa columna calculan su vencimiento con `DIAS_SERVICIO`.

### Activar o desactivar un usuario

La API usa esta acción para cambiar la columna `estado` del usuario. Desactivar no borra el registro ni modifica su vencimiento:

```json
{
  "accion": "actualizar_estado_usuario",
  "usuario": "prueba_live",
  "activo": false,
  "apiKey": "secreto_compartido"
}
```

Devuelve `{ "ok": true, "usuario": "prueba_live", "habilitado": false }`; los errores posibles son `invalid_input`, `not_found` y `sheet_unavailable`.

### Registro de logs y errores

GAS no implementa acciones para guardar logs o errores operativos en Sheets. Las acciones `registrar_logs` y `registrar_errores` responden `invalid_action`; `Log` y `error` se reservan para sus encabezados iniciales.

### Auditar un fallo de registro

La API anota en `RegistroError` códigos incorrectos/vencidos, intentos agotados, fallos de envío y límites anti-spam. La solicitud autenticada contiene solo el número enmascarado y un hash de IP:

```json
{
  "accion": "registrar_error_registro",
  "apiKey": "secreto_compartido",
  "registro": {
    "fechaHora": "2026-01-01T12:00:00.000Z",
    "tipo": "codigo_incorrecto",
    "usuario": "prueba_live",
    "whatsapp": "***3456",
    "ipHash": "0123456789abcdef",
    "motivo": "verification_code_mismatch"
  }
}
```

La respuesta correcta es `{ "ok": true }`. GAS rechaza tipos de evento y datos que no cumplan el formato esperado; el código OTP y el teléfono completo nunca forman parte de esta acción.

## Acciones desconocidas y errores

- Accion desconocida: `{ "error": "invalid_action" }`
- Excepcion no controlada: `{ "error": "server_error" }`; el detalle se muestra en el registro de ejecución de Apps Script, no se escribe en Sheets
- JSON invalido o cuerpo no valido: `false`

No agregues la clave compartida a la hoja, a la URL ni al código del navegador. Los números de WhatsApp se almacenan en la pestaña `Usuario` para administrar el acceso y contactar al cliente.
