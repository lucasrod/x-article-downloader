import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { documentFromCapture, readStatusPage } from "../src/core/extract.js";
import { renderMarkdown } from "../src/core/render-markdown.js";
import { createHistoryWalk, followList, matchesFilter, readVisiblePosts } from "../src/providers/x-history.js";

const fixture = (name) => fs.readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
let browser;
let page;
before(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  // Los fixtures no salen a la red.
  await page.route("**/*", (route) => route.abort());
});
after(() => browser?.close());

test("lector: un Article del diseño nuevo de X", async () => {
  await page.setContent(await fixture("x-article.html"), { waitUntil: "domcontentloaded" });
  const captured = await page.evaluate(readStatusPage, "111");
  assert.equal(captured.kind, "article");
  assert.equal(captured.title, "Un título");
  assert.equal(captured.authorName, "Ana Pérez");
  assert.equal(captured.authorHandle, "@ana");
  assert.equal(captured.authorAvatar.shape, "circle");
  assert.deepEqual(captured.blocks.map((block) => block.type),
    ["paragraph", "separator", "heading", "list", "list", "blockquote", "image", "video", "code", "embedded_post"]);
  const [paragraph, , , list, ordered, , image, video, code, embedded] = captured.blocks;
  assert.equal(paragraph.text, "Hola **mundo** [link](https://x.com/i/x?a=1) y `npm`");
  assert.deepEqual(list.items, ["**Uno.** detalle", "Dos"]);
  assert.equal(ordered.ordered, true);
  assert.equal(image.alt, "Un gráfico");
  assert.equal(video.media_id, "77");
  assert.equal(video.src, "https://video.twimg.com/amplify_video/77/vid/a.mp4");
  assert.deepEqual([code.language, code.text], ["python", "def f():\n    return 1"]);
  assert.equal(embedded.url, "https://x.com/beto/status/222");
  assert.equal(embedded.text, "Texto citado");
  assert.equal(embedded.images.length, 1);

  const document = documentFromCapture(captured, { url: "https://x.com/ana/status/111", fetchedAt: "2026-12-21T00:00:00.000Z" });
  assert.equal(document.article.kind, "article");
  assert.equal(document.article.slug, "un-titulo");
  assert.equal(document.article.videos.length, 1);
  assert.match(await renderMarkdown(document, { embeddedPosts: "quote" }), /\[Video\]\(https:\/\/video\.twimg\.com/);
});

test("lector: un post comun toma el status pedido, no el que responde", async () => {
  await page.setContent(await fixture("x-post.html"), { waitUntil: "domcontentloaded" });
  const captured = await page.evaluate(readStatusPage, "500");
  assert.equal(captured.kind, "post");
  assert.equal(captured.authorHandle, "@ana");
  assert.deepEqual(captured.blocks.map((block) => block.type), ["paragraph", "paragraph", "image", "video", "embedded_post"]);
  assert.equal(captured.blocks[0].text, "Hice una app con @beto");
  assert.equal(captured.blocks[3].gif, true);
  assert.deepEqual(captured.blocks[4].author, { name: "Beto", handle: "@beto" });

  const document = documentFromCapture(captured, { url: "https://x.com/ana/status/500" });
  assert.equal(document.article.kind, "post");
  assert.equal(document.article.title, "Hice una app con @beto");
  assert.equal(document.article.slug, "hice-una-app-con-beto-500");
});

test("lista: distingue el Article propio del que esta citado", async () => {
  await page.setContent(await fixture("x-post.html"), { waitUntil: "domcontentloaded" });
  const posts = await page.evaluate(readVisiblePosts);
  assert.deepEqual(posts.map((post) => [post.id, post.handle, post.is_article, post.image_count, post.video_count]),
    [["400", "padre", false, 0, 0], ["500", "ana", false, 1, 1]]);
  assert.equal(posts[1].author, "Ana Pérez");
});

const post = (id, extra = {}) => ({ id: String(id), handle: "ana", author: "Ana", is_article: true, title: `Titulo ${id}`, text: "", image_count: 0, video_count: 0, ...extra });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => post(from + index));
const nothingKnown = () => false;

test("recorrido: corta en el tope de encontrados y en el de revisados", () => {
  const byLimit = createHistoryWalk({ isKnown: nothingKnown, limit: 2, maxScan: 100 });
  byLimit.take(range(1, 10));
  assert.equal(byLimit.progress().found.length, 2);
  assert.equal(byLimit.done(), true);
  assert.deepEqual(byLimit.ids(), ["1", "2"], "lo que no se miro no queda como revisado");

  const byScan = createHistoryWalk({ filter: { content: "video" }, isKnown: nothingKnown, limit: 5, maxScan: 4 });
  byScan.take(range(1, 10));
  assert.deepEqual([byScan.progress().scanned, byScan.progress().found.length, byScan.done()], [4, 0, true]);
});

test("recorrido: lo nuevo para al llegar a lo revisado; lo mas viejo lo pasa de largo", () => {
  const seen = new Set(["1", "2", "3", "4"]);
  const isSeen = (id) => seen.has(id);
  const recent = createHistoryWalk({ isKnown: nothingKnown, isSeen, limit: 5, maxScan: 50 });
  recent.take([post(9), ...range(1, 8)]);
  assert.deepEqual([recent.reachedSeen(), recent.ids()], [true, ["9"]]);

  const older = createHistoryWalk({ isKnown: nothingKnown, isSeen, older: true, limit: 2, maxScan: 50 });
  older.take(range(1, 8));
  assert.deepEqual([older.reachedSeen(), older.ids()], [false, ["5", "6"]]);
});

test("recorrido: en una lista virtualizada no se saltea ningun post", async () => {
  await page.setContent(await fixture("x-virtual-list.html"), { waitUntil: "domcontentloaded" });
  const walk = createHistoryWalk({ filter: { content: "any" }, isKnown: nothingKnown, limit: 100, maxScan: 100 });
  const complete = await followList(page, walk, { pauseMs: 60 });
  assert.equal(complete, true);
  assert.equal(walk.gap(), false);
  assert.deepEqual(walk.ids(), Array.from({ length: 60 }, (_, index) => String(1000 + index)));

  const jumped = createHistoryWalk({ isKnown: nothingKnown, limit: 100, maxScan: 100 });
  jumped.take(range(1, 3));
  jumped.take(range(6, 8));
  assert.equal(jumped.gap(), true);
});

test("filtro: contenido, palabras sin tildes y autor", () => {
  const video = post(1, { is_article: false, title: null, text: "Demo de robótica", video_count: 1 });
  assert.equal(matchesFilter(video), false, "por defecto solo Articles");
  assert.equal(matchesFilter(video, { content: "video", text: "ROBOTICA demo" }), true);
  assert.equal(matchesFilter(video, { content: "any", text: "cocina" }), false);
  assert.equal(matchesFilter(video, { content: "any", authors: ["beto"] }), false);
});
