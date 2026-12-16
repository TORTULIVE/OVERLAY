# Guia para diseñar plantillas

## Que es una plantilla

Una plantilla es una pagina HTML estatica que muestra un juego o una visualizacion para TikTok LIVE. El servidor de overlays se ocupa del registro y la validacion del usuario, y de recibir los eventos del API. La plantilla se ocupa de la parte visual y de las reglas del juego.

El navegador no se conecta directamente al API. No necesitas configurar GAS, Socket.IO, claves ni URLs del backend.

## Estructura de entrega

Entrega un archivo ZIP con `index.html` y todos los recursos que utiliza la plantilla. Puedes ponerlos directamente en la raíz del ZIP:

```text
mi-juego.zip
  index.html
  fondo.webp
  sonido.mp3
```

También se acepta una única carpeta raíz dentro del ZIP:

```text
mi-juego.zip
  mi-juego/
    index.html
    fondo.webp
    sonido.mp3
```

Usa rutas relativas desde `index.html` para cargar los recursos, por ejemplo `fondo.webp` o `sonido.mp3`. El ZIP debe contener un solo `index.html` de entrada y no debe incluir ejecutables, enlaces simbólicos ni archivos ajenos al overlay.

El identificador público (slug) lo asigna quien administra el overlay al subir el ZIP. Admite letras minúsculas, números y guiones; no incluyas el slug como parte obligatoria del nombre del ZIP.

## Interfaz con los eventos

Incluye el cliente compartido antes del codigo de tu plantilla:

```html
<script src="/overlay-client.js"></script>
```

Obtiene el usuario de la URL y registra una funcion para recibir eventos:

```html
<script>
  const username = new URLSearchParams(location.search).get('user');

  if (!username) {
    document.body.textContent = 'Falta el usuario del overlay.';
  } else {
    const connection = window.OverlayClient.connect({
      username,
      onEvent(event) {
        // Actualiza aqui la pantalla y las reglas de tu juego.
      },
      onError(error) {
        console.error('No se pudo conectar el overlay:', error.message);
      },
    });

    window.addEventListener('pagehide', () => connection.disconnect(), { once: true });
  }
</script>
```

## Formato de los eventos

Cada evento tiene esta forma:

```json
{
  "type": "gift",
  "user": "usuario",
  "data": {
    "nickname": "Nombre",
    "giftName": "Rosa",
    "cantidad": 2,
    "diamantes": 2
  },
  "ts": 1795630000000
}
```

`onEvent(event)` recibe estos tipos:

| `event.type` | Datos habituales en `event.data` |
|---|---|
| `status` | `live`, `roomId`, `motivo` |
| `comment` | `nickname`, `uniqueId`, `avatar`, `comment` |
| `gift` | `nickname`, `uniqueId`, `avatar`, `giftName`, `giftId`, `cantidad`, `diamantes` |
| `like` | `nickname`, `uniqueId`, `likes`, `total` |
| `follow`, `share`, `join` | `nickname`, `uniqueId`, `avatar` |
| `viewers` | `viewerCount` |

Algunos datos pueden faltar segun el evento. Comprueba su existencia antes de usarlos. `ts` es la hora del evento en milisegundos desde Unix.

## Recomendaciones de diseño

- Usa fondo transparente y coloca los elementos donde se veran en OBS.
- Diseña para el ancho y alto de la fuente de navegador; comprueba tambien distintos tamaños.
- Mantén la animacion y la lista de eventos limitadas para evitar que la pagina se ralentice en directos largos.
- Si muestras texto de comentarios o nombres, usa `textContent` en vez de insertar HTML.
- Trata avatares e imagenes externas como opcionales: pueden estar ausentes o no cargar.
- El servidor no agrega sonidos arcade a los eventos. Si la plantilla necesita audio, incluye sus propios archivos y reproduce esos sonidos; en móviles puede ser necesario un primer toque para habilitarlo.
- El cliente compartido pronuncia automáticamente los comentarios y regalos mediante Piper y la voz activa elegida por el usuario en la página principal. No agregues voz local del navegador ni otra llamada TTS para esos eventos; así evitas duplicados. Otros tipos de evento no se pronuncian automáticamente.
- No incluyas secretos, llamadas a GAS, URL del API ni logica de validacion.

## Publicación y revisión

El administrador del servidor publica el ZIP desde `https://TU_OVERLAY/admin/plantillas`. Una vez publicado, la plantilla aparece en el selector y se abre en `https://TU_OVERLAY/<slug>/?user=USUARIO`. El administrador también puede archivar la plantilla para ocultarla temporalmente o eliminarla junto con todos sus recursos.

Cada plantilla puede mostrar un indicador compartido con el usuario y el estado de conexión: verde cuando TikTok está conectado, amarillo mientras conecta o reintenta, y rojo cuando falla. En el administrador se puede activar o desactivar el indicador por plantilla.

Entrega el overlay probado en navegador con fondo transparente y rutas relativas. La administración y publicación se realizan en la app del overlay; no es necesario modificar el repositorio, el API, GAS ni sus variables de entorno.

El contrato tecnico del servidor y los endpoints esta en [CONTRATO-OVERLAY.md](../CONTRATO-OVERLAY.md).
