import fs from "node:fs/promises";
import path from "node:path";
import { CONTENT_FILTERS, HISTORY_SOURCES, scanHistory } from "../providers/x-history.js";
import { getLibraryKeys } from "./library.js";

const MAX_ATTEMPTS = 2;
const TERMINAL = new Set(["done", "error", "cancelled", "skipped"]);
const CACHE_FILE = ".bookmarks-cache.json";
// Topes por tanda: una cuenta puede tener miles de likes y no se recorren todos.
const MAX_FOUND = 100;
const MAX_SCAN = 1000;
const DEFAULT_SETTINGS = { source: "bookmarks", content: "article", text: "", authors: [], auto: true, limit: 20, max_scan: 200, older: false };

export function resolveSettings(input = {}) {
  const amount = (value, fallback, max) => Math.max(1, Math.min(max, Math.trunc(Number(value)) || fallback));
  const authors = Array.isArray(input.authors) ? input.authors : String(input.authors ?? "").split(/[\s,]+/);
  return {
    source: Object.hasOwn(HISTORY_SOURCES, input.source) ? input.source : DEFAULT_SETTINGS.source,
    content: CONTENT_FILTERS.includes(input.content) ? input.content : DEFAULT_SETTINGS.content,
    text: String(input.text ?? "").trim().slice(0, 200),
    authors: [...new Set(authors.map((author) => String(author).replace(/^@/, "").toLowerCase()).filter(Boolean))],
    auto: input.auto !== false,
    limit: amount(input.limit, DEFAULT_SETTINGS.limit, MAX_FOUND),
    max_scan: amount(input.max_scan, DEFAULT_SETTINGS.max_scan, MAX_SCAN),
    older: input.older === true,
  };
}

// Lo revisado se recuerda por origen y tipo de contenido. Con filtro de texto o
// autor no se recuerda: "revisado" ahi no quiere decir que el post no interese.
export function streamKey({ source, content, text, authors }) {
  return text || authors.length ? null : `${source}:${content}`;
}

// Un tramo se guarda solo si no deja un hueco sin revisar debajo.
export function canRemember({ stopped, gap, complete, reachedSeen, older, firstRun }) {
  return !stopped && !gap && (complete || reachedSeen || older || firstRun);
}

// Sincronizacion de bookmarks y likes: escanear -> (revisar) -> descargar, con un solo
// proceso a la vez. Las descargas usan la misma cola de jobs que la pagina Agregar.
export function createBookmarkSync({ root, cdpEndpoint, enqueue, cancelJobs, onChange }) {
  let state = initialState();
  let stopRequested = false;
  let enqueuing = false;
  // Ids de los posts ya revisados de cada origen, para que las sincronizaciones
  // siguientes lean solo los nuevos o sigan desde donde quedo la anterior.
  const cachePath = path.join(root, CACHE_FILE);
  let streams = new Map();
  const cacheLoaded = loadCache();

  function initialState() {
    return {
      status: "idle",
      settings: { ...DEFAULT_SETTINGS },
      scan: { scanned: 0, known: 0, duplicates: 0, complete: false, incremental: false, reached_seen: false },
      items: [],
      error: null,
      started_at: null,
      finished_at: null,
    };
  }

  function busy() {
    return state.status === "scanning" || state.status === "downloading";
  }

  async function start(settings = {}) {
    if (busy()) {
      throw Object.assign(new Error("Ya hay una sincronizacion en curso."), { status: 409 });
    }

    state = {
      ...initialState(),
      status: "scanning",
      settings: resolveSettings(settings),
      started_at: new Date().toISOString(),
    };
    stopRequested = false;
    onChange();

    // El escaneo corre en segundo plano; el progreso llega por SSE.
    scan().catch((error) => finish("error", error.message));
    return snapshot();
  }

  async function scan() {
    await cacheLoaded;
    const keys = await getLibraryKeys(root);
    const { source, content, text, authors, older, limit, max_scan: maxScan } = state.settings;
    const key = streamKey(state.settings);
    const seen = streams.get(key)?.seen ?? new Set();
    state.scan.incremental = !older && seen.size > 0;
    const result = await scanHistory({
      cdpEndpoint,
      source,
      filter: { content, text, authors },
      limit,
      maxScan,
      isSeen: seen.size > 0 ? (statusId) => seen.has(statusId) : null,
      older: older || !key,
      shouldStop: () => stopRequested,
      isKnown: ({ statusId, titleKey }) => keys.statusIds.has(statusId) || (Boolean(titleKey) && keys.titles.has(titleKey)),
      onProgress: (progress) => {
        state.scan = { ...state.scan, scanned: progress.scanned, known: progress.known, duplicates: progress.duplicates };
        mergeFound(progress.found);
        onChange();
      },
    });

    state.scan = {
      ...state.scan,
      scanned: result.scanned,
      known: result.known,
      duplicates: result.duplicates,
      complete: result.complete,
      reached_seen: result.reachedSeen,
    };
    mergeFound(result.found);
    const firstRun = seen.size === 0;
    if (key && canRemember({ stopped: stopRequested, gap: result.gap, complete: result.complete, reachedSeen: result.reachedSeen, older, firstRun })) {
      await remember(key, result.ids, result.complete);
    }

    if (stopRequested) return finish("cancelled");
    if (state.items.length === 0) return finish("done");
    if (state.settings.auto) return download(state.items.map((item) => item.url));
    state.status = "review";
    onChange();
  }

  function mergeFound(found) {
    const known = new Set(state.items.map((item) => item.url));
    for (const entry of found) {
      if (!known.has(entry.url)) {
        state.items.push({ ...entry, state: "found", job_id: null, slug: null, stage: null, error: null, attempts: 0 });
      }
    }
  }

  function download(urls) {
    if (state.status !== "review" && state.status !== "scanning") {
      throw Object.assign(new Error("No hay posts escaneados para descargar."), { status: 409 });
    }
    const selected = new Set(urls);
    const items = state.items.filter((item) => selected.has(item.url));
    if (items.length === 0) {
      throw Object.assign(new Error("Elegi al menos un articulo."), { status: 400 });
    }
    for (const item of state.items) {
      if (!selected.has(item.url)) item.state = "skipped";
    }

    state.status = "downloading";
    enqueueItems(items);
    onChange();
    return snapshot();
  }

  function enqueueItems(items) {
    // enqueue dispara un broadcast; sin este guard los items todavia sin job
    // harian parecer terminada la sincronizacion.
    enqueuing = true;
    let jobs;
    try {
      jobs = enqueue(items.map((item) => item.url));
    } finally {
      enqueuing = false;
    }
    for (const job of jobs) {
      const item = items.find((candidate) => candidate.url === job.url);
      item.job_id = job.id;
      item.state = "queued";
      item.error = null;
      item.attempts += 1;
    }
  }

  function stop() {
    if (state.status === "scanning") {
      stopRequested = true;
    } else if (state.status === "downloading") {
      const pending = state.items.filter((item) => item.state === "queued");
      cancelJobs(pending.map((item) => item.job_id));
      for (const item of pending) item.state = "cancelled";
      // El articulo que se esta descargando termina normalmente.
      if (!state.items.some((item) => item.state === "running")) finish("cancelled");
      else state.stopping = true;
    } else if (state.status === "review") {
      finish("cancelled");
    }
    onChange();
    return snapshot();
  }

  // Refleja el estado de los jobs en los items y reintenta una vez los que fallan.
  function updateFromJobs(jobs) {
    if (state.status !== "downloading" || enqueuing) return;
    const byId = new Map(jobs.map((job) => [job.id, job]));
    const retries = [];

    for (const item of state.items) {
      const job = item.job_id && byId.get(item.job_id);
      if (!job || TERMINAL.has(item.state)) continue;
      item.stage = job.stage;
      if (job.status === "done") {
        item.state = "done";
        item.slug = job.slug;
        item.title = job.title ?? item.title;
      } else if (job.status === "error") {
        if (item.attempts < MAX_ATTEMPTS && !state.stopping) {
          retries.push(item);
        } else {
          item.state = "error";
          item.error = job.error;
        }
      } else {
        item.state = job.status;
      }
    }

    if (retries.length) {
      for (const item of retries) item.state = "retrying";
      queueMicrotask(() => {
        enqueueItems(retries);
        onChange();
      });
      return;
    }

    const active = state.items.filter((item) => !TERMINAL.has(item.state) && item.state !== "found");
    if (active.length === 0) finish(state.stopping ? "cancelled" : "done");
  }

  function finish(status, error = null) {
    state.status = status;
    state.error = error;
    state.stopping = false;
    state.finished_at = new Date().toISOString();
    onChange();
  }

  async function loadCache() {
    try {
      streams = parseCache(JSON.parse(await fs.readFile(cachePath, "utf8")));
    } catch {
      // Sin cache: la primera sincronizacion mira desde lo mas reciente.
    }
  }

  async function remember(key, ids, complete) {
    const now = new Date().toISOString();
    const previous = streams.get(key);
    streams.set(key, {
      seen: new Set([...(previous?.seen ?? []), ...ids]),
      full_scan_at: complete ? now : previous?.full_scan_at ?? null,
      updated_at: now,
    });
    const saved = Object.fromEntries([...streams].map(([name, stream]) => [name, { ...stream, seen: [...stream.seen] }]));
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(cachePath, `${JSON.stringify({ version: 2, streams: saved }, null, 2)}\n`);
  }

  function snapshot() {
    const counts = {};
    for (const item of state.items) counts[item.state] = (counts[item.state] ?? 0) + 1;
    return {
      ...state,
      counts,
      cdp_configured: Boolean(cdpEndpoint),
      cache: Object.fromEntries([...streams].map(([key, stream]) => [key, { size: stream.seen.size, updated_at: stream.updated_at }])),
    };
  }

  return { start, download, stop, updateFromJobs, snapshot };
}

// La version 1 guardaba un solo conjunto: el de Articles en bookmarks.
export function parseCache(saved) {
  const entries = saved.version === 2 ? Object.entries(saved.streams ?? {}) : [["bookmarks:article", saved]];
  return new Map(entries.map(([key, stream]) => [key, {
    seen: new Set(stream.seen ?? []),
    full_scan_at: stream.full_scan_at ?? null,
    updated_at: stream.updated_at ?? null,
  }]));
}
