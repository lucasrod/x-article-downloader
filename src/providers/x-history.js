import { chromium } from "playwright";
import { normalize } from "../web/library.js";

// X junta Bookmarks y Likes bajo /i/history, con la misma lista de posts.
export const HISTORY_SOURCES = {
  bookmarks: { label: "bookmarks", url: "https://x.com/i/bookmarks" },
  likes: { label: "likes", url: "https://x.com/i/history/likes" },
};

export const CONTENT_FILTERS = ["article", "video", "image", "any"];

const SCROLL_PAUSE_MS = 1500;
const MAX_IDLE_ROUNDS = 5;
// Los guardados nuevos aparecen arriba: al cruzar varios ya revisados seguidos,
// lo que sigue tambien se reviso en una sincronizacion anterior.
const SEEN_STOP_RUN = 3;
// Lo mismo con lo que ya esta en la biblioteca, aunque no haya cache:
// los posts comunes entre medio no cortan la racha.
const KNOWN_STOP_RUN = 3;

// Recorre bookmarks o likes de la sesion abierta en el navegador (via CDP), del
// mas reciente al mas viejo, y reporta lo que pasa el filtro y no esta en la biblioteca.
// Nunca es un barrido completo: corta en `limit` encontrados o `maxScan` posts nuevos
// mirados, lo que llegue primero. Con `older` pasa por arriba de lo ya revisado y
// sigue desde ahi; sin `older` se detiene al llegar a lo que ya se proceso.
export async function scanHistory({
  cdpEndpoint,
  source = "bookmarks",
  filter = {},
  isKnown,
  isSeen = null,
  older = false,
  limit,
  maxScan,
  shouldStop = () => false,
  onProgress = () => {},
}) {
  const { label, url } = HISTORY_SOURCES[source];
  if (!cdpEndpoint) {
    throw new Error(
      `Para leer tus ${label} hace falta tu navegador con sesion de X abierto por CDP. `
      + "Levanta la web con X_BROWSER_CDP_ENDPOINT=http://127.0.0.1:9222.",
    );
  }

  const browser = await chromium.connectOverCDP(cdpEndpoint);
  const context = browser.contexts()[0] ?? await browser.newContext();
  const page = await context.newPage();
  const walk = createHistoryWalk({ filter, isKnown, isSeen, older, limit, maxScan });

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    // Sin sesion X redirige al login (antes /login o /i/flow, ahora /i/jf/onboarding),
    // a veces recien despues de cargar: se espera lo que llegue primero.
    const LOGIN_URL = /\/login|\/i\/flow|\/i\/jf\/onboarding|[?&]mode=login/;
    await Promise.race([
      page.waitForSelector("article", { timeout: 30000 }),
      page.waitForURL(LOGIN_URL, { timeout: 30000 }),
    ]).catch(() => {});
    if (LOGIN_URL.test(page.url())) {
      throw new Error("El navegador conectado no tiene sesion de X. Inicia sesion en esa ventana y volve a sincronizar.");
    }
    await page.waitForSelector("article", { timeout: 5000 });

    const complete = await followList(page, walk, { shouldStop, onProgress });
    return { ...walk.progress(), ids: walk.ids(), reachedSeen: walk.reachedSeen(), gap: walk.gap(), complete };
  } finally {
    await page.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// Baja por la lista hasta que el recorrido termina o no aparece nada mas;
// devuelve true si llego al final. X solo mantiene en la pagina los posts cercanos
// a la pantalla: se avanza hasta el ultimo leido, no una distancia fija, para que
// cada lectura se solape con la anterior y no quede ninguno sin ver.
export async function followList(page, walk, { shouldStop = () => false, onProgress = () => {}, pauseMs = SCROLL_PAUSE_MS } = {}) {
  let idle = 0;
  while (idle < MAX_IDLE_ROUNDS && !walk.done() && !shouldStop()) {
    const added = walk.take(await page.evaluate(readVisiblePosts));
    onProgress(walk.progress());
    if (walk.done()) break;
    idle = added === 0 ? idle + 1 : 0;
    await page.evaluate(() => {
      const posts = [...document.querySelectorAll("article")].filter((node) => !node.parentElement?.closest("article"));
      posts.at(-1)?.scrollIntoView({ block: "start" });
    });
    await page.waitForTimeout(pauseMs);
  }
  return idle >= MAX_IDLE_ROUNDS;
}

// Las decisiones del recorrido, sin navegador: que se cuenta, que se guarda y
// cuando parar.
export function createHistoryWalk({ filter = {}, isKnown, isSeen = null, older = false, limit, maxScan }) {
  const visited = new Set();
  const titles = new Set();
  const found = [];
  const ids = [];
  let seenRun = 0;
  let knownRun = 0;
  let reachedSeen = false;
  let gap = false;
  let scanned = 0;
  let known = 0;
  let duplicates = 0;

  const done = () => reachedSeen || found.length >= limit || scanned >= maxScan;

  function take(posts) {
    let added = 0;
    // Dos lecturas seguidas sin ningun post en comun: algo quedo en el medio.
    const readable = posts.filter((post) => post.id);
    if (visited.size && readable.length && !readable.some((post) => visited.has(post.id))) gap = true;
    for (const post of posts) {
      if (done()) break;
      if (!post.id || visited.has(post.id)) continue;
      visited.add(post.id);
      added += 1;

      if (isSeen?.(post.id)) {
        seenRun += 1;
        if (!older && seenRun >= SEEN_STOP_RUN) reachedSeen = true;
        continue;
      }
      seenRun = 0;
      scanned += 1;
      ids.push(post.id);
      if (!matchesFilter(post, filter)) continue;

      const titleKey = post.is_article ? normalize(post.title ?? "") : "";
      if (isKnown({ statusId: post.id, titleKey })) {
        known += 1;
        knownRun += 1;
        if (!older && knownRun >= KNOWN_STOP_RUN) reachedSeen = true;
        continue;
      }
      knownRun = 0;
      if (titleKey && titles.has(titleKey)) {
        duplicates += 1;
        continue;
      }
      if (titleKey) titles.add(titleKey);
      found.push({
        url: `https://x.com/${post.handle}/status/${post.id}`,
        status_id: post.id,
        title: post.title ?? summarize(post.text) ?? `Post de @${post.handle}`,
        author: `@${post.handle}`,
        kind: post.is_article ? "article" : "post",
        image_count: post.image_count,
        video_count: post.video_count,
      });
    }
    return added;
  }

  return {
    take,
    done,
    ids: () => [...ids],
    reachedSeen: () => reachedSeen,
    gap: () => gap,
    progress: () => ({ scanned, known, duplicates, found: [...found] }),
  };
}

// content: que tipo de post; text: palabras que tienen que estar todas en el
// texto o el autor; authors: handles.
export function matchesFilter(post, { content = "article", text = "", authors = [] } = {}) {
  if (content === "article" && !post.is_article) return false;
  if (content === "video" && !post.video_count) return false;
  if (content === "image" && !post.image_count) return false;
  if (authors.length && !authors.includes(post.handle.toLowerCase())) return false;
  const words = normalize(text).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = normalize(`${post.title ?? ""} ${post.text ?? ""} ${post.author ?? ""} @${post.handle}`);
  return words.every((word) => haystack.includes(word));
}

function summarize(text) {
  const line = String(text ?? "").split("\n").map((entry) => entry.trim()).find(Boolean);
  if (!line) return null;
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

// Posts visibles de la lista. Corre dentro de la pagina: no puede usar nada de
// este modulo. No depende de data-testid, que X saco en su rediseño de 2026.
export function readVisiblePosts() {
  const topLevel = [...document.querySelectorAll("article")].filter((node) => !node.parentElement?.closest("article"));
  return topLevel.map((post) => {
    const own = (node) => node.closest("article") === post;
    const texts = [];
    const walker = document.createTreeWalker(post, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const value = walker.currentNode.textContent.trim();
      if (value && own(walker.currentNode.parentElement)) texts.push(value);
    }
    const path = [...post.querySelectorAll('a[href*="/status/"]')]
      .filter(own)
      .map((link) => new URL(link.href, document.baseURI).pathname.match(/^\/(\w+)\/status\/(\d+)/))
      .find(Boolean);
    // La tarjeta de un Article es la etiqueta "Article" seguida del titulo.
    const label = texts.findIndex((value) => /^(Article|Artículo)$/.test(value));
    const handleAt = texts.findIndex((value) => /^@\w{1,20}$/.test(value));
    const body = [...post.querySelectorAll('[dir="auto"][lang], [data-testid="tweetText"]')].find(own);
    return {
      id: path?.[2] ?? null,
      handle: path?.[1] ?? null,
      author: handleAt > 0 ? texts[handleAt - 1] : null,
      is_article: label !== -1 && Boolean(texts[label + 1]),
      title: label !== -1 ? texts[label + 1] ?? null : null,
      text: body?.innerText ?? "",
      image_count: [...post.querySelectorAll("img")]
        .filter((image) => own(image) && /^\/media\//.test(new URL(image.src, document.baseURI).pathname)).length,
      video_count: [...post.querySelectorAll("video")].filter(own).length,
    };
  });
}
