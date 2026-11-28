# Guia para diseñar plantillas

## Que es una plantilla

Una plantilla es una pagina HTML estatica que muestra un juego o una visualizacion para TikTok LIVE. El servidor de overlays se ocupa del registro y la validacion del usuario, y de recibir los eventos del API. La plantilla se ocupa de la parte visual y de las reglas del juego.

El navegador no se conecta directamente al API. No necesitas configurar GAS, Socket.IO, claves ni URLs del backend.

## Donde guardar los archivos

Agrega un archivo HTML directamente en `overlay\overlays\`. El nombre, sin `.html`, sera el slug publico:

```text
overlay\overlays\mi-juego.html
overlay\overlays\mi-juego\fondo.webp
overlay\overlays\mi-juego\sonido.mp3
```

La plantilla se abre en `https://TU_OVERLAY/mi-juego/?user=USUARIO`. Usa solo letras minusculas, numeros y guiones en el nombre del archivo. El selector detecta las plantillas HTML automaticamente.

Los recursos propios del juego van en una carpeta con el mismo slug. Puedes referenciarlos desde la pagina con rutas relativas, por ejemplo `fondo.webp` o `sonido.mp3`.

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
- No incluyas secretos, llamadas a GAS, URL del API ni logica de validacion.

## Publicacion

Al guardar el archivo HTML, el selector del overlay lo detecta automaticamente. Para que el panel administrativo del API tambien pueda abrirlo, agrega el slug a `OVERLAY_TEMPLATES` en el entorno del API y reinicia ese servicio.

El contrato tecnico del servidor y los endpoints esta en [CONTRATO-OVERLAY.md](../CONTRATO-OVERLAY.md).
