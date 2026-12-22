#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  BRIEF_MODES,
  EMBEDDED_POST_MODES,
  IMAGE_MODES,
  OUTPUT_FORMATS,
  SIGNAL_MODES,
  X_PROVIDERS,
} from "../core/article-schema.js";
import { DEFAULT_DOWNLOAD_ROOT } from "../core/output.js";
import { downloadArticle } from "../pipeline.js";
import { createLibraryService } from "../library/application/library-service.js";
import { createSourceSyncService } from "../library/application/source-sync-service.js";
import { createFileStore } from "../library/adapters/fs-file-store.js";
import { createCoverStore } from "../library/adapters/fs-cover-store.js";
import { createCatalogStore } from "../library/adapters/fs-catalog-store.js";
import { notifyingChanges, takeSnapshot } from "../library/application/catalog-snapshot.js";
import { createFolderScanner } from "../library/adapters/fs-folder-scanner.js";
import { detectPdfTextExtractor } from "../library/adapters/pdftotext-extractor.js";
import { createSqliteRepository } from "../library/adapters/sqlite-repository.js";
import { createXArticleSource, xArticleKey } from "../library/adapters/x-article-source.js";
import { createCatalogRoutes, sourceView } from "./catalog-routes.js";
import { searchCatalog } from "./catalog-search.js";
import { loadArticleDocs } from "./library.js";
import { createBookmarkSync } from "./sync.js";
import { enrichMedia, readSheet } from "../media/enrich.js";
import { detectImageReader } from "../media/image-reader.js";
import { DEFAULT_MAX_MINUTES, listMedia, mediaCounts } from "../media/media-sheet.js";
import { detectTranscriber } from "../media/whisper-transcriber.js";
import { createXMediaFetcher } from "../media/x-media-fetcher.js";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 4173);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const LIBRARY_ROOT = path.resolve(DEFAULT_DOWNLOAD_ROOT);
const LIBRARY_DB = path.resolve(process.env.LIBRARY_DB || "./library/library.sqlite");
const MAX_JOBS_KEPT = 50;
// Imagenes y videos por pedido: el resto queda pendiente para la proxima.
const MEDIA_BATCH = 10;

// Composicion de la biblioteca: dominio + casos de uso con sus adaptadores.
const LIBRARY_STORE = path.join(path.dirname(LIBRARY_DB), "store");
const coverStore = createCoverStore(path.join(path.dirname(LIBRARY_DB), "covers"));
const catalogStore = createCatalogStore(path.join(path.dirname(LIBRARY_DB), "catalog"));
const sqliteRepository = createSqliteRepository(LIBRARY_DB);
// Cada escritura del catalogo reexporta el snapshot versionable (agrupado).
const repository = notifyingChanges(sqliteRepository, () => scheduleCatalogExport());
let catalogExportTimer = null;
let catalogExport = Promise.resolve();
function scheduleCatalogExport() {
  clearTimeout(catalogExportTimer);
  catalogExportTimer = setTimeout(() => {
    catalogExport = catalogExport.then(exportCatalog);
  }, 1500);
}
async function exportCatalog() {
  try {
    const { changed } = await catalogStore.write(await takeSnapshot(sqliteRepository));
    if (changed > 0) console.log(`Catalogo exportado: ${changed} archivo(s) cambiaron.`);
  } catch (error) {
    console.error(`No se pudo exportar el catalogo: ${error.message}`);
  }
}
const library = createLibraryService({
  repository,
  sources: [createXArticleSource({ loadArticles: () => loadArticleDocs(LIBRARY_ROOT) })],
  covers: coverStore,
  newId: randomUUID,
  now: () => new Date().toISOString(),
});
const textExtractor = await detectPdfTextExtractor();
const sourceSync = createSourceSyncService({
  repository,
  scanner: createFolderScanner(),
  store: createFileStore(LIBRARY_STORE),
  textExtractor,
  newId: randomUUID,
  now: () => new Date().toISOString(),
  onChange: () => scheduleSourceBroadcast(),
});
const [imageReader, transcriber] = await Promise.all([detectImageReader(), detectTranscriber()]);
const mediaFetcher = createXMediaFetcher();
// Leer imagenes y transcribir usa toda la maquina: un articulo por vez.
let mediaRun = null;
const routeCatalog = createCatalogRoutes({ service: library, sources: sourceSync, covers: coverStore, readJsonBody, readImageBody });

// El progreso de una sincronizacion cambia por cada archivo: se agrupa para
// no mandar cientos de eventos por segundo.
let sourceBroadcastTimer = null;
let sourceSnapshot = [];
function scheduleSourceBroadcast() {
  if (sourceBroadcastTimer) return;
  sourceBroadcastTimer = setTimeout(async () => {
    sourceBroadcastTimer = null;
    sourceSnapshot = (await sourceSync.listSources()).map(sourceView);
    broadcast();
  }, 200);
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

// Cola en memoria: un solo navegador a la vez, igual que correr la CLI en serie.
const jobs = [];
const subscribers = new Set();
let queueRunning = false;

const sync = createBookmarkSync({
  root: LIBRARY_ROOT,
  cdpEndpoint: process.env.X_BROWSER_CDP_ENDPOINT || null,
  enqueue: (urls) => enqueueJobs({ urls, options: { format: "bundle" } }),
  cancelJobs,
  onChange: () => broadcast(),
});

const server = http.createServer(async (request, response) => {
  try {
    await route(request, response);
  } catch (error) {
    sendJson(response, error.status ?? 500, { error: error.message ?? String(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Acervo en http://${HOST}:${PORT}`);
  console.log(`Articulos: ${LIBRARY_ROOT}`);
  console.log(`Catalogo: ${LIBRARY_DB}`);
  console.log(`Almacen: ${LIBRARY_STORE}`);
  console.log(`Snapshot versionable: ${path.join(path.dirname(LIBRARY_DB), "catalog")}`);
  scheduleSourceBroadcast();
  // Al arrancar se exporta una vez: recoge lo que se haya escrito con el servidor apagado.
  scheduleCatalogExport();
  if (!imageReader) console.log("Sin lector de imagenes: instala Xcode Command Line Tools (swiftc) o tesseract.");
  if (!transcriber) console.log("Sin transcriptor de video: hacen falta ffmpeg, whisper-cli y un modelo (WHISPER_MODEL).");
  if (!textExtractor) console.log("pdftotext no esta instalado: los PDFs no van a ser buscables por contenido.");
});

async function route(request, response) {
  assertLocalRequest(request);

  const url = new URL(request.url, `http://${request.headers.host}`);
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

  if (request.method === "GET" && url.pathname === "/") {
    return sendFile(response, path.join(PUBLIC_DIR, "index.html"));
  }

  if (parts[0] !== "api") {
    throw httpError(404, "No encontrado");
  }

  if (request.method === "GET" && url.pathname === "/api/library") {
    return sendJson(response, 200, await searchCatalog({
      root: LIBRARY_ROOT,
      service: library,
      params: url.searchParams,
      readFileText: (sha256) => repository.getFileText(sha256),
    }));
  }

  if (request.method === "GET" && parts[1] === "items" && parts[3] === "file" && parts.length === 4) {
    const located = await sourceSync.locateFile(parts[2]);
    if (!located) {
      throw httpError(404, "El archivo de este item no está disponible. Si está en un disco externo, conectalo.");
    }
    return streamPdf(response, located, url.searchParams.has("download"));
  }

  // Las tapas se nombran por su huella: el contenido de una URL nunca cambia.
  if (request.method === "GET" && parts[1] === "covers" && parts.length === 3 && /^[0-9a-f]{64}\.(jpg|png|webp)$/.test(parts[2])) {
    return sendFile(response, coverStore.pathOf(parts[2]), false, "public, max-age=31536000, immutable");
  }

  const catalogResult = await routeCatalog({ method: request.method, parts, request });
  if (catalogResult !== undefined) {
    return sendJson(response, 200, catalogResult);
  }

  if (request.method === "GET" && parts[1] === "articles" && parts.length === 2) {
    return sendJson(response, 200, { articles: await listArticles() });
  }

  if (request.method === "GET" && parts[1] === "articles" && parts.length === 3) {
    const article = await readArticle(parts[2]);
    await library.syncSources();
    const item = await library.findItemBySource(xArticleKey({ slug: parts[2], status_id: article.document?.source.status_id }));
    return sendJson(response, 200, { ...article, item_id: item?.id ?? null });
  }

  if (request.method === "GET" && parts[1] === "articles" && parts[3] === "files" && parts.length >= 5) {
    const articleDir = resolveInside(LIBRARY_ROOT, parts[2]);
    return sendFile(response, resolveInside(articleDir, ...parts.slice(4)), url.searchParams.has("download"));
  }

  if (request.method === "POST" && parts[1] === "articles" && parts[3] === "media" && parts.length === 4) {
    return sendJson(response, 202, await startMediaRun(parts[2], await readJsonBody(request)));
  }

  if (request.method === "GET" && url.pathname === "/api/jobs") {
    return sendJson(response, 200, { jobs: jobs.map(publicJob) });
  }

  if (request.method === "POST" && url.pathname === "/api/jobs") {
    const body = await readJsonBody(request);
    const created = enqueueJobs(body);
    return sendJson(response, 202, { jobs: created.map(publicJob) });
  }

  if (request.method === "DELETE" && url.pathname === "/api/jobs") {
    clearFinishedJobs();
    return sendJson(response, 200, { jobs: jobs.map(publicJob) });
  }

  if (request.method === "GET" && url.pathname === "/api/sync") {
    return sendJson(response, 200, sync.snapshot());
  }

  if (request.method === "POST" && url.pathname === "/api/sync") {
    const body = await readJsonBody(request);
    return sendJson(response, 202, await sync.start(body));
  }

  if (request.method === "POST" && url.pathname === "/api/sync/download") {
    const body = await readJsonBody(request);
    return sendJson(response, 202, sync.download(Array.isArray(body.urls) ? body.urls : []));
  }

  if (request.method === "POST" && url.pathname === "/api/sync/stop") {
    return sendJson(response, 200, sync.stop());
  }

  if (request.method === "GET" && url.pathname === "/api/events") {
    return openEventStream(request, response);
  }

  throw httpError(404, "No encontrado");
}

async function startMediaRun(slug, body) {
  if (mediaRun?.status === "running") throw httpError(409, "Ya estoy leyendo imágenes o videos de otro artículo.");
  const dir = resolveInside(LIBRARY_ROOT, slug);
  await fs.access(path.join(dir, "article.json")).catch(() => { throw httpError(404, `No hay articulo en ${slug}`); });
  if (mediaRun?.status === "running") throw httpError(409, "Ya estoy leyendo imágenes o videos de otro artículo.");
  const run = { slug, kind: body.kind === "video" ? "video" : "image", status: "running", index: 0, total: 0, summary: null, error: null };
  mediaRun = run;
  broadcast();
  // Corre en segundo plano; el progreso llega por SSE.
  enrichMedia(dir, {
    fetcher: mediaFetcher,
    imageReader,
    transcriber,
    kinds: [run.kind],
    limit: MEDIA_BATCH,
    maxMinutes: Math.max(1, Math.min(240, Number(body.max_minutes) || DEFAULT_MAX_MINUTES)),
    onProgress: ({ index, total }) => {
      Object.assign(run, { index, total });
      broadcast();
    },
  })
    .then((summary) => Object.assign(run, { status: "done", summary }))
    .catch((error) => Object.assign(run, { status: "error", error: error.message }))
    .finally(broadcast);
  return run;
}

// El servidor usa la sesion de X guardada en tmp/.auth, asi que solo acepta
// requests de la propia maquina y bloquea DNS rebinding / CSRF desde otros sitios.
function assertLocalRequest(request) {
  const allowedHosts = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);
  if (!allowedHosts.has(request.headers.host)) {
    throw httpError(403, "Host no permitido");
  }

  const origin = request.headers.origin;
  if (request.method !== "GET" && origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) {
    throw httpError(403, "Origen no permitido");
  }
}

async function listArticles() {
  let entries;
  try {
    entries = await fs.readdir(LIBRARY_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }

  const articles = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => summarizeArticle(entry.name).catch(() => null)),
  );

  return articles
    .filter(Boolean)
    .sort((left, right) => String(right.fetched_at ?? "").localeCompare(String(left.fetched_at ?? "")));
}

async function summarizeArticle(slug) {
  const articleDir = resolveInside(LIBRARY_ROOT, slug);
  const files = await listFiles(articleDir);
  const document = files.includes("article.json")
    ? JSON.parse(await fs.readFile(path.join(articleDir, "article.json"), "utf8"))
    : null;
  const signals = files.includes("signals.json")
    ? JSON.parse(await fs.readFile(path.join(articleDir, "signals.json"), "utf8"))
    : document?.signals ?? null;

  let title = document?.article.title;
  if (!title && files.includes("article.md")) {
    const markdown = await fs.readFile(path.join(articleDir, "article.md"), "utf8");
    title = markdown.match(/^# (.+)$/m)?.[1];
  }
  if (!title) {
    return null;
  }

  const blocks = document?.article.blocks ?? [];
  return {
    slug,
    title,
    author_name: document?.source.author_name ?? null,
    author_handle: document?.source.author_handle ?? null,
    status_url: document?.source.status_url ?? null,
    fetched_at: document?.source.fetched_at ?? (await fs.stat(articleDir)).mtime.toISOString(),
    word_count: countWords(blocks),
    image_count: document?.article.images.length ?? 0,
    reply_count: signals?.conversation?.reply_count_collected ?? 0,
    has_json: Boolean(document),
    files,
  };
}

async function readArticle(slug) {
  const summary = await summarizeArticle(slug);
  if (!summary) {
    throw httpError(404, `No hay articulo en ${slug}`);
  }

  const articleDir = resolveInside(LIBRARY_ROOT, slug);
  const readOptional = async (name) => summary.files.includes(name)
    ? fs.readFile(path.join(articleDir, name), "utf8")
    : null;

  const documentText = await readOptional("article.json");
  const signalsText = await readOptional("signals.json");
  const document = documentText ? JSON.parse(documentText) : null;

  return {
    summary,
    document,
    signals: signalsText ? JSON.parse(signalsText) : document?.signals ?? null,
    media: document ? await articleMedia(articleDir, document) : null,
    markdown: await readOptional("article.md"),
    brief_markdown: await readOptional("brief.md"),
  };
}

// Lo leido por cada imagen o video, por su direccion original, que es lo que
// tiene a mano quien dibuja el bloque.
async function articleMedia(dir, document) {
  const sheet = await readSheet(dir);
  const entries = listMedia(document)
    .filter((media) => sheet.entries[media.key])
    .map((media) => [media.src ?? media.poster, sheet.entries[media.key]]);
  return { counts: mediaCounts(document, sheet), by_src: Object.fromEntries(entries) };
}

async function listFiles(dir, prefix = "") {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...await listFiles(path.join(dir, entry.name), relative));
    } else {
      files.push(relative);
    }
  }
  return files.sort();
}

function countWords(blocks) {
  return blocks.reduce((total, block) => {
    const text = block.type === "list" ? block.items.join(" ") : block.text ?? "";
    return total + (String(text).match(/\S+/g)?.length ?? 0);
  }, 0);
}

function enqueueJobs(body) {
  const urls = [...new Set(
    (Array.isArray(body.urls) ? body.urls : String(body.urls ?? "").split(/\s+/))
      .map((value) => String(value).trim())
      .filter(Boolean),
  )];

  if (urls.length === 0) {
    throw httpError(400, "Pega al menos una URL de status de X.");
  }

  const invalid = urls.filter((value) => !/^https:\/\/(x|twitter)\.com\/[^/]+\/status\/\d+/.test(value));
  if (invalid.length > 0) {
    throw httpError(400, `URLs invalidas (se espera https://x.com/<user>/status/<id>): ${invalid.join(", ")}`);
  }

  const options = resolveJobOptions(body.options ?? {});
  const created = urls.map((url) => ({
    id: randomUUID(),
    url,
    options,
    status: "queued",
    stage: null,
    created_at: new Date().toISOString(),
    finished_at: null,
    slug: null,
    title: null,
    reply_count: 0,
    failures: [],
    error: null,
  }));

  // La cola corre desde el final de `jobs`: invertimos para respetar el orden pegado.
  jobs.unshift(...[...created].reverse());
  trimFinishedJobs();
  broadcast();
  runQueue();
  return created;
}

// Mismas reglas derivadas que la CLI: `comments` activa replies best-effort via browser.
function resolveJobOptions(input) {
  const pick = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;
  const comments = Boolean(input.comments);
  const signals = pick(input.signals, SIGNAL_MODES, comments ? "x-basic" : "none");

  return {
    format: pick(input.format, OUTPUT_FORMATS, "bundle"),
    images: pick(input.images, IMAGE_MODES, "embed"),
    embeddedPosts: pick(input.embeddedPosts, EMBEDDED_POST_MODES, "quote"),
    signals: comments && signals === "none" ? "x-basic" : signals,
    xProvider: pick(input.xProvider, X_PROVIDERS, comments ? "browser" : "hybrid"),
    xReplies: comments ? "best-effort" : "none",
    xQuotes: "none",
    brief: pick(input.brief, BRIEF_MODES, "none"),
    chunk: "none",
    output: null,
    assetsDir: null,
    bearerTokenEnv: "X_BEARER_TOKEN",
    grokApiKeyEnv: "XAI_API_KEY",
    browserStorageState: process.env.X_BROWSER_STORAGE_STATE || null,
    browserCdpEndpoint: process.env.X_BROWSER_CDP_ENDPOINT || null,
    timeout: 120000,
    comments,
  };
}

async function runQueue() {
  if (queueRunning) {
    return;
  }
  queueRunning = true;

  try {
    let job;
    while ((job = jobs.findLast((candidate) => candidate.status === "queued"))) {
      await runJob(job);
    }
  } finally {
    queueRunning = false;
  }
}

async function runJob(job) {
  job.status = "running";
  broadcast();

  try {
    const { prepared } = await downloadArticle({ ...job.options, url: job.url }, (stage) => {
      job.stage = stage;
      broadcast();
    });
    const { document } = prepared;
    job.status = "done";
    job.slug = document.article.slug;
    job.title = document.article.title;
    job.reply_count = document.signals?.conversation?.reply_count_collected ?? 0;
    job.failures = document.signals?.provider_trace.failures ?? [];
  } catch (error) {
    job.status = "error";
    job.error = error instanceof Error ? error.message : String(error);
  } finally {
    job.stage = null;
    job.finished_at = new Date().toISOString();
    trimFinishedJobs();
    broadcast();
  }
}

// Solo descarta terminados viejos: los que estan en cola o corriendo nunca se pierden.
function trimFinishedJobs() {
  let finished = 0;
  for (let index = 0; index < jobs.length; index += 1) {
    if (jobs[index].status !== "done" && jobs[index].status !== "error") {
      continue;
    }
    finished += 1;
    if (finished > MAX_JOBS_KEPT) {
      jobs.splice(index, 1);
      index -= 1;
    }
  }
}

function cancelJobs(ids) {
  const cancelled = new Set(ids);
  for (let index = jobs.length - 1; index >= 0; index -= 1) {
    if (cancelled.has(jobs[index].id) && jobs[index].status === "queued") {
      jobs.splice(index, 1);
    }
  }
}

function clearFinishedJobs() {
  for (let index = jobs.length - 1; index >= 0; index -= 1) {
    if (jobs[index].status === "done" || jobs[index].status === "error") {
      jobs.splice(index, 1);
    }
  }
  broadcast();
}

function publicJob(job) {
  const { options, ...rest } = job;
  return {
    ...rest,
    options: {
      format: options.format,
      images: options.images,
      comments: options.comments,
      signals: options.signals,
    },
  };
}

function openEventStream(request, response) {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.write(eventPayload());
  subscribers.add(response);

  const keepAlive = setInterval(() => response.write(": ping\n\n"), 25000);
  request.on("close", () => {
    clearInterval(keepAlive);
    subscribers.delete(response);
  });
}

function eventPayload() {
  return `data: ${JSON.stringify({ jobs: jobs.map(publicJob), sync: sync.snapshot(), sources: sourceSnapshot, media: mediaRun })}\n\n`;
}

function broadcast() {
  sync.updateFromJobs(jobs);
  const payload = eventPayload();
  for (const subscriber of subscribers) {
    subscriber.write(payload);
  }
}

function resolveInside(root, ...segments) {
  const resolved = path.resolve(root, ...segments);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw httpError(400, "Ruta invalida");
  }
  return resolved;
}

async function sendFile(response, filePath, asAttachment = false, cacheControl = "no-store") {
  let content;
  try {
    content = await fs.readFile(filePath);
  } catch {
    throw httpError(404, "Archivo no encontrado");
  }

  const headers = {
    "content-type": MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "cache-control": cacheControl,
  };
  if (asAttachment) {
    headers["content-disposition"] = `attachment; filename="${path.basename(filePath)}"`;
  }
  response.writeHead(200, headers);
  response.end(content);
}

// Los PDFs pueden pesar cientos de MB: se envian en streaming, sin cargarlos en memoria.
async function streamPdf(response, { path: filePath, name }, asAttachment) {
  const stat = await fs.stat(filePath);
  const disposition = `${asAttachment ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`;
  response.writeHead(200, {
    "content-type": "application/pdf",
    "content-length": stat.size,
    "content-disposition": disposition,
    "cache-control": "no-store",
  });
  createReadStream(filePath).on("error", () => response.destroy()).pipe(response);
}

function sendJson(response, status, payload) {
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) {
      throw httpError(413, "Body demasiado grande");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw httpError(400, "JSON invalido");
  }
}

async function readImageBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 15_000_000) {
      throw httpError(413, "La imagen es demasiado grande (máximo 15 MB).");
    }
    chunks.push(chunk);
  }
  if (size === 0) throw httpError(400, "Falta la imagen.");
  return { bytes: Buffer.concat(chunks), contentType: request.headers["content-type"] };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
