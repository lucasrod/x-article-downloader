# x-article-downloader

CLI para extraer un Article publico de X desde su URL `status/...` y exportarlo como Markdown, JSON, JSONL o bundle agent-friendly.

## Requisitos

- Node.js 20+
- `npm install`
- `npx playwright install chromium`

## MCP status

Si: esto es un servidor MCP real por `stdio`.

En este repo el servidor:

- crea un `McpServer`
- registra `tools`
- registra `resources`
- conecta un `StdioServerTransport`

Entry point:

- [src/mcp/server.js](/Users/lucasrod/Workspace/x-article-downloader/src/mcp/server.js)

En la practica eso significa que un host compatible con MCP puede levantarlo como proceso local y descubrir:

- tools: `article.fetch`, `article.render`, `signals.enrich_x`, `social.brief`
- resources: `article://latest/json`, `article://latest/markdown`, `signals://latest/json`, `evidence://latest/jsonl`, `brief://latest/markdown`

Lo que no implementa hoy:

- prompts MCP
- transporte HTTP/SSE remoto

Eso no lo invalida como servidor MCP. Sigue siendo un servidor MCP valido, solo que con superficie `stdio` + `tools/resources`.

## Uso rapido

Default actual:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011'
```

Eso equivale a:

- `--format md`
- `--images embed`
- `--embedded-posts quote`
- salida en `./downloads/articles/<slug>/article.md`

## Interfaz web

```bash
npm run web
```

Levanta un servidor local en `http://127.0.0.1:4173` (cambiar con `PORT=...`) con:

- pagina "Agregar" (`#/agregar`) para pegar una o varias URLs de status; con una sola URL abre el articulo al terminar la ingesta
- progreso en vivo de cada descarga
- biblioteca de todo lo que hay en `./downloads/articles/`, con busqueda de texto (titulo, autor y contenido; sin distinguir tildes; `"frase exacta"`) y filtros por autor, fecha de publicacion, largo, idioma, contenido y fecha de descarga
- el estado de busqueda y filtros vive en la URL, asi que se puede volver atras o guardar un link
- lector del articulo con metricas, comentarios, temas recurrentes y archivos generados
- boton para volver a descargar un articulo con comentarios

Por defecto la web descarga en formato `bundle`, para que el lector tenga `article.json` y `signals.json`.
Usa las mismas env vars que la CLI para la sesion de X: `X_BROWSER_STORAGE_STATE` o `X_BROWSER_CDP_ENDPOINT`.

### Sincronizar bookmarks y likes

En la pagina **Agregar** (`#/agregar`), **Sincronizar** lee tus bookmarks o likes desde el navegador conectado por CDP, del mas reciente al mas viejo, y descarga lo que pasa el filtro y no esta en la biblioteca.

- **Que traer**: solo articulos (default), posts con video, posts con imagenes o todo. Se puede exigir palabras y limitar a ciertos autores.
- **Dos topes por tanda**: cuantos descargar (default 20, maximo 100) y cuantos posts mirar (default 200, maximo 1000). Corta en el que llegue primero: nunca recorre la cuenta entera.
- **Seguir con los mas viejos**: pasa por arriba de lo ya revisado y continua desde ahi. Sin tildar, lee solo lo nuevo.
- **Descargar sin preguntar** (default). Sin tildar, muestra la lista para elegir.
- **Detener** corta el escaneo o la cola; lo que ya se descargo queda. Cada descarga que falla se reintenta una vez.

Un post comun se guarda igual que un articulo (`article.kind: "post"`), con sus imagenes, videos y posts citados.

Requiere `X_BROWSER_CDP_ENDPOINT` (ver abajo).

La biblioteca muestra el avatar del autor (circulo para personas, cuadrado para organizaciones), que se guarda en `source.author_avatar` al descargar. Para completarlo en articulos bajados antes, con el navegador CDP abierto:

```bash
npm run web:avatars
```

### Leer imagenes y transcribir videos

Es a pedido, desde el lector de cada articulo (**Leer imagenes**, **Transcribir videos**) o por linea de comandos:

```bash
npm run media -- <slug>                       # un articulo, hasta 10 imagenes y videos
npm run media -- --recent 3 --images          # los 3 mas recientes con imagenes sin leer
npm run media -- <slug> --videos --max-minutes 60
```

Todo corre en tu maquina: las imagenes con Vision de macOS (o `tesseract`), los videos con `ffmpeg` y `whisper-cli`. Usa el modelo de `WHISPER_MODEL` o el que encuentre en `~/whisper-models`. Los videos de mas de 20 minutos y los GIF se saltean. La primera lectura de imagenes compila el lector y puede tardar un par de minutos.

El resultado queda en `media.json`, al lado de `article.json`, y se puede buscar en la biblioteca. Solo `node` sale a la red (`pbs.twimg.com` y `video.twimg.com`): si usas un firewall como LuLu, permitilo.

### Importar una captura de otro navegador

`npm run capture:import -- captura.json` guarda paginas leidas desde un navegador que no se maneja por CDP (por ejemplo, Chrome con la extension de Claude). El archivo es `[{ "url", "fetched_at", "page" }]`, donde `page` es lo que devuelve la funcion que imprime `node ./src/import-capture.js --script` al correrla en la pagina del status.

### Si X responde 403

X bloquea el Chromium headless de Playwright (responde `403` con body vacio), aunque haya `storageState` valido. En ese caso usa tu navegador real via CDP:

```bash
"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
  --remote-debugging-port=9222 \
  --user-data-dir="$PWD/tmp/.auth/x-brave-cdp-profile"
```

Logueate en X en esa ventana una vez y despues:

```bash
X_BROWSER_CDP_ENDPOINT=http://127.0.0.1:9222 npm run web
```

El servidor solo escucha en `127.0.0.1` y rechaza requests con otro `Host`/`Origin`, porque usa tu sesion local de X.

## Formatos

- `md`
- `json`
- `md+json`
- `jsonl`
- `bundle`

Defaults de salida:

- `md` -> `./downloads/articles/<slug>/article.md`
- `json` -> `./downloads/articles/<slug>/article.json`
- `md+json` -> `.md` + `.json` hermanos
- `jsonl` -> `./downloads/articles/<slug>/article.jsonl`
- `bundle` -> `./downloads/articles/<slug>/`

Con `--images download`, las imagenes quedan en `./downloads/articles/<slug>/assets/`.

El Markdown incluye `Fuente:` y `Snapshot:`. La fecha canonica tambien queda en `source.fetched_at` dentro de `article.json`.

## Flags

```text
--output, -o <ruta>
--format <md|json|md+json|jsonl|bundle>
--images <embed|download>
--embedded-posts <quote|link|omit>
--assets-dir <ruta>
--signals <none|x-basic|x-full>
--comments
--x-provider <browser|x-api|grok|hybrid>
--x-replies <none|api|best-effort>
--x-quotes <none|api>
--brief <none|short|full>
--chunk <none|headings>
--x-bearer-token-env <ENV_NAME>
--grok-api-key-env <ENV_NAME>
--timeout <ms>
```

## Ejemplos

Markdown default:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011'
```

Markdown con imagenes descargadas:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --images download
```

Markdown + JSON:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format md+json
```

Bundle listo para agentes / RAG:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format bundle \
  --images download
```

Si necesitas chunks JSONL para RAG, agregá `--chunk headings`.

Signals X-first:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format json \
  --signals x-full \
  --x-provider hybrid \
  --brief short
```

## Posts embebidos

- `quote`: default y recomendado. Bloque legible con autor, fecha, preview y link.
- `link`: deja solo el link canonico.
- `omit`: elimina el post embebido del Markdown.

## Signals

- `x-basic`: intenta traer metricas y estructura base.
- `x-full`: agrega awareness, evidencia y brief opcional.
- `browser`: usa Playwright/sesion local para leer replies visibles debajo del status. No requiere X API.
- `x-api`: pensado para metricas exactas.
- `grok`: pensado para awareness/sintesis.
- `hybrid`: usa ambos si hay credenciales.
- `--comments`: alias de producto para traer replies/comentarios visibles via browser. Equivale a activar `--signals x-basic --x-provider browser --x-replies best-effort`, salvo que pases valores mas especificos.
- Si pasas `--x-replies` o `--x-quotes` sin `--signals`, la CLI activa `x-basic` para poder recolectarlos.

Los comentarios no se inyectan en el Markdown. La verdad base sigue siendo el documento normalizado: quedan en `signals.conversation.top_replies`, `signals.conversation.recurring_themes` y `signals.evidence_items` / `evidence.jsonl`.

Env vars por defecto:

- `X_BEARER_TOKEN`
- `XAI_API_KEY`

Si faltan credenciales, la CLI no explota: deja trazas parciales en `signals.provider_trace.failures`.

## Variables y tokens

Para usar todas las funcionalidades de enrichment necesitas, idealmente, estas dos variables:

- `X_BEARER_TOKEN`
  Token para X API. Se usa para metricas exactas, replies por API y quotes por API.
- `XAI_API_KEY`
  API key de xAI. Se usa para awareness, sintesis social y evidencia recuperada via Grok `x_search`.

Plantilla:

- [.env.example](/Users/lucasrod/Workspace/x-article-downloader/.env.example)

### Opcion 1: exportarlas en tu shell

```bash
export X_BEARER_TOKEN='tu_token_de_x'
export XAI_API_KEY='tu_api_key_de_xai'
```

Luego puedes correr:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format json \
  --signals x-full \
  --x-provider hybrid \
  --x-replies api \
  --x-quotes api \
  --brief full
```

### Opcion 2: usar un archivo `.env` y cargarlo manualmente

```bash
cp .env.example .env
set -a
source .env
set +a
```

Luego ejecutas la CLI normalmente.

### Opcion 3: usar otros nombres de variables

Si no quieres usar los nombres default, puedes mapearlos:

```bash
export MY_X_TOKEN='tu_token_de_x'
export MY_XAI_KEY='tu_api_key_de_xai'

node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --signals x-full \
  --x-provider hybrid \
  --x-bearer-token-env MY_X_TOKEN \
  --grok-api-key-env MY_XAI_KEY
```

## Que funciona sin tokens

Sin ningun token deberias poder corroborar:

- extracción del Article desde la URL publica `status/...`
- render a `md`
- render a `json`
- render a `md+json`
- render a `jsonl`
- render a `bundle`
- `--images embed`
- `--images download`
- `--embedded-posts quote|link|omit`
- servidor MCP por `stdio`
- tools MCP que no dependan de enrichment autenticado:
  - `article.fetch`
  - `article.render`
  - `social.brief` sobre un documento ya enriquecido manualmente

Comandos para verificarlo:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011'
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' --format md+json
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' --format bundle --images download
node ./src/mcp/server.js
```

Tambien puedes probar enrichment sin tokens para confirmar el comportamiento degradado:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format json \
  --signals x-full \
  --x-provider hybrid
```

Resultado esperado:

- el comando termina bien
- se genera `signals`
- `signals.provider_trace.failures` explica que faltan credenciales

## Que requiere API / tokens

### Requiere `X_BEARER_TOKEN`

- `--signals x-basic --x-provider x-api`
- `--signals x-full --x-provider x-api`
- `--x-replies api`
- `--x-quotes api`
- MCP: `signals.enrich_x` con `x_provider=x-api`

No lo necesitas para el camino default de comentarios. Para eso usa:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format bundle \
  --comments \
  --browser-storage-state tmp/.auth/x-storage-state.json
```

Comando de prueba:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format json \
  --signals x-basic \
  --x-provider x-api \
  --x-replies api \
  --x-quotes api
```

Resultado esperado:

- `signals.metrics` con valores reales
- si hay acceso suficiente, replies/quotes poblados
- `signals.provider_trace.attempts` incluye `x-api`

### Requiere `XAI_API_KEY`

- `--signals x-full --x-provider grok`
- MCP: `signals.enrich_x` con `x_provider=grok`

Comando de prueba:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format json \
  --signals x-full \
  --x-provider grok \
  --brief short
```

Resultado esperado:

- `signals.awareness.summary`
- `signals.awareness.skepticism_themes`
- `signals.awareness.implementation_interest_themes`
- `signals.evidence_items` con hits de awareness cuando el provider los devuelve

### Requiere ambos

- `--signals x-full --x-provider hybrid`
- MCP: `signals.enrich_x` con `x_provider=hybrid`

Comando de prueba:

```bash
node ./src/cli.js 'https://x.com/shannholmberg/status/2055335043904492011' \
  --format json \
  --signals x-full \
  --x-provider hybrid \
  --x-replies api \
  --x-quotes api \
  --brief full
```

Resultado esperado:

- métricas exactas desde X API
- awareness y síntesis desde Grok
- `signals.provider_trace.attempts` con `x-api` y `grok`

## Donde conseguir los tokens

### X Bearer Token

Documentacion oficial:

- [Get started with the X API](https://docs.x.com/x-api/getting-started/getting-access)
- [Using and generating an app-only Bearer Token](https://docs.x.com/resources/fundamentals/authentication/oauth-2-0/bearer-tokens)
- [Developer Console / apps](https://docs.x.com/resources/fundamentals/developer-portal)

Ruta practica:

1. entra al Developer Console de X
2. crea o abre tu app
3. ve a `Keys and tokens`
4. copia el `Bearer Token`

### xAI API key

Documentacion oficial:

- [xAI authentication / Management API](https://docs.x.ai/docs/management-api/auth)
- [xAI Console FAQ](https://docs.x.ai/console/faq/accounts)

Ruta practica:

1. entra a xAI Console
2. crea una API key para tu team/proyecto
3. copiala y guardala como `XAI_API_KEY`

## Usarlo como servidor MCP

### Arranque directo

```bash
node ./src/mcp/server.js
```

### Claude Code / hosts MCP via `.mcp.json`

Ejemplo de configuracion local por `stdio` siguiendo el patron documentado por Anthropic para `command`, `args` y `env`:

```json
{
  "mcpServers": {
    "x-article-downloader": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/x-article-downloader/src/mcp/server.js"
      ],
      "env": {
        "X_BEARER_TOKEN": "${X_BEARER_TOKEN}",
        "XAI_API_KEY": "${XAI_API_KEY}"
      }
    }
  }
}
```

Notas practicas:

- Usa una ruta absoluta al `server.js`.
- Para solo extracción/base Markdown no necesitas tokens.
- Para `signals.enrich_x` con `x-api` necesitas `X_BEARER_TOKEN`.
- Para `signals.enrich_x` con `grok` necesitas `XAI_API_KEY`.
- Para `hybrid`, necesitas ambos.
- En hosts MCP, no asumas que heredarán tu shell: pasa `env` explícitamente.

## Bundle

`--format bundle` escribe:

- `article.md`
- `article.json`
- `signals.json`
- `brief.md` cuando `--brief short|full`
- `evidence.jsonl` cuando hay evidencia social
- `article.chunks.jsonl` cuando `--chunk headings`
- `assets/` cuando `--images download`

## MCP

Servidor MCP por stdio:

```bash
node ./src/mcp/server.js
```

Tools:

- `article.fetch`
- `article.render`
- `signals.enrich_x`
- `social.brief`

Resources:

- `article://latest/json`
- `article://latest/markdown`
- `signals://latest/json`
- `evidence://latest/jsonl`
- `brief://latest/markdown`

Flujo recomendado para agentes:

1. `article.fetch`
2. `signals.enrich_x`
3. `social.brief`
4. leer `article://latest/json` o `signals://latest/json`

## Limites

- La fuente canonica sigue siendo la URL publica del `status`, no `x.com/i/article/...`.
- Replies/quotes via API dependen de credenciales y limites del provider.
- `best-effort` para replies es solo eso: mejor esfuerzo, no garantia.
