import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { enrichMedia, readSheet } from "../src/media/enrich.js";
import { listMedia, mediaCounts, mediaText } from "../src/media/media-sheet.js";
import { parseWhisper } from "../src/media/whisper-transcriber.js";
import { createXMediaFetcher, parseSegments, pickAudioTrack } from "../src/media/x-media-fetcher.js";
import { loadArticleDocs, searchDocs } from "../src/web/library.js";
import { canRemember, parseCache, resolveSettings, streamKey } from "../src/web/sync.js";

const image = (id) => ({ type: "image", alt: "", src: `https://pbs.twimg.com/media/${id}?format=jpg&name=small` });
const video = (id, extra = {}) => ({ type: "video", src: `https://video.twimg.com/amplify_video/${id}/pl/a.m3u8`, media_id: id, duration_seconds: 30, ...extra });

async function articleDir(blocks) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acervo-test-"));
  const dir = path.join(root, "nota");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "article.json"), JSON.stringify({
    source: { status_id: "1", status_url: "https://x.com/ana/status/1", author_name: "Ana", author_handle: "@ana", fetched_at: "2026-12-21T00:00:00.000Z" },
    article: { kind: "post", title: "Nota", slug: "nota", blocks, images: [], embedded_posts: [], videos: [] },
  }));
  return { root, dir };
}

function fakes({ failImage = false } = {}) {
  const calls = [];
  return {
    calls,
    fetcher: {
      image: async (src) => { calls.push("image"); if (failImage) throw new Error("sin red"); },
      audio: async (src, target, { maxSeconds }) => { calls.push("audio"); return maxSeconds < 60 ? { tooLong: true, seconds: 90 } : { seconds: 90 }; },
    },
    imageReader: { read: async () => ({ text: "Ingresos Trimestrales", labels: ["chart"], engine: "fake" }) },
    transcriber: { transcribe: async () => ({ text: "hola robótica", language: "es", segments: [], engine: "fake" }) },
  };
}

test("media: procesa de a tandas y sigue donde quedo", async () => {
  const { root, dir } = await articleDir([image("a"), image("a"), image("b"), { type: "embedded_post", images: [image("c")], videos: [video("9")] }]);
  const ports = fakes();
  const first = await enrichMedia(dir, { ...ports, limit: 2 });
  assert.deepEqual([first.done, first.remaining], [2, 2]);
  const second = await enrichMedia(dir, { ...ports, limit: 10 });
  assert.deepEqual([second.done, second.remaining], [2, 0]);
  assert.equal((await enrichMedia(dir, { ...ports })).done, 0, "lo hecho no se repite");
  assert.deepEqual(ports.calls, ["image", "image", "image", "audio"]);

  const sheet = await readSheet(dir);
  const document = JSON.parse(await fs.readFile(path.join(dir, "article.json"), "utf8"));
  assert.deepEqual(mediaCounts(document, sheet), { image: { total: 3, done: 3 }, video: { total: 1, done: 1 } });
  assert.match(mediaText(sheet), /hola robótica/);

  // Se encuentra por lo que dice el video, y se puede filtrar.
  const docs = await loadArticleDocs(root);
  assert.equal(docs[0].kind, "post");
  assert.equal(searchDocs(docs, new URLSearchParams("q=robotica&has=media_text")).count, 1);
  await fs.rm(root, { recursive: true });
});

test("media: un error no corta la tanda y se reintenta; lo largo y los GIF se saltean", async () => {
  const { root, dir } = await articleDir([image("a"), video("1", { duration_seconds: null }), video("2", { gif: true })]);
  const failed = await enrichMedia(dir, { ...fakes({ failImage: true }), maxMinutes: 0.5 });
  assert.deepEqual([failed.done, failed.skipped, failed.errors.length], [0, 2, 1]);
  const retried = await enrichMedia(dir, { ...fakes(), maxMinutes: 5 });
  assert.deepEqual([retried.done, retried.skipped], [2, 0], "vuelve la imagen con error y el video que ahora entra");
  await fs.rm(root, { recursive: true });
});

test("media: una captura vieja sin media.json ni videos no rompe", () => {
  assert.deepEqual(listMedia({ article: { blocks: [{ type: "paragraph", text: "x" }] } }), []);
  assert.equal(mediaText(null), "");
  const keys = ["a?format=jpg&name=orig", "a.jpg"].map((file) => listMedia({ article: { blocks: [{ type: "image", src: `https://pbs.twimg.com/media/${file}` }] } })[0].key);
  assert.equal(keys[0], keys[1], "la misma imagen con otra forma de URL no se vuelve a leer");
});

const MASTER = `#EXTM3U
#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-32000",URI="/v/1/pl/mp4a/32000/a.m3u8"
#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-64000",URI="/v/1/pl/mp4a/64000/b.m3u8"
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1,BANDWIDTH=281987,RESOLUTION=480x270
/v/1/pl/avc1/480x270/c.m3u8`;
const AUDIO = `#EXTM3U
#EXT-X-MAP:URI="/v/1/aud/init.mp4"
#EXTINF:3.0,
/v/1/aud/1.m4s
#EXTINF:2.5,
/v/1/aud/2.m4s
#EXT-X-ENDLIST`;

test("video: elige la pista de audio y suma la duracion", async () => {
  assert.equal(pickAudioTrack(MASTER), "/v/1/pl/mp4a/64000/b.m3u8");
  assert.equal(pickAudioTrack("#EXT-X-STREAM-INF:BANDWIDTH=9\nalta.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nbaja.m3u8"), "baja.m3u8");
  assert.equal(pickAudioTrack(AUDIO), null);
  assert.deepEqual(parseSegments(AUDIO), { seconds: 5.5, parts: ["/v/1/aud/init.mp4", "/v/1/aud/1.m4s", "/v/1/aud/2.m4s"] });

  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url.pathname);
    const body = url.pathname.endsWith("master.m3u8") ? MASTER : url.pathname.endsWith("b.m3u8") ? AUDIO : `[${url.pathname.split("/").pop()}]`;
    return new Response(body);
  };
  const target = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "acervo-test-")), "audio");
  const fetcher = createXMediaFetcher({ fetchImpl });
  assert.deepEqual(await fetcher.audio("https://video.twimg.com/v/1/pl/master.m3u8", target, { maxSeconds: 60 }), { seconds: 6 });
  assert.equal(await fs.readFile(target, "utf8"), "[init.mp4][1.m4s][2.m4s]");
  requested.length = 0;
  assert.equal((await fetcher.audio("https://video.twimg.com/v/1/pl/master.m3u8", target, { maxSeconds: 4 })).tooLong, true);
  assert.equal(requested.length, 2, "un video largo no baja ningun segmento");
  await assert.rejects(fetcher.image("https://127.0.0.1/x.jpg", target), /Origen no permitido/);
  await fs.rm(path.dirname(target), { recursive: true });
});

test("whisper: descarta anotaciones y repeticiones", () => {
  const line = (text, from) => ({ text, offsets: { from, to: from + 1000 } });
  const parsed = parseWhisper({ result: { language: "en" }, transcription: [line(" [Music]", 0), line(" Hi.", 1000), line(" Hi.", 2000), line(" Bye.", 3000)] }, "m");
  assert.equal(parsed.text, "Hi. Bye.");
  assert.deepEqual(parsed.segments.map((segment) => segment.start), [1, 3]);

  // Salida real sobre un clip de 31 s que solo tiene musica.
  const music = parseWhisper({ result: { language: "en" }, transcription: [
    { text: " We'll be right back.", offsets: { from: 0, to: 29980 } },
    { text: " Bye.", offsets: { from: 30000, to: 30500 } },
  ] }, "m");
  assert.deepEqual([music.text, music.segments, music.language], ["", [], null]);
});

test("sync: siempre hay topes, y la memoria es por origen y contenido", () => {
  assert.deepEqual(resolveSettings({ source: "likes", limit: null, max_scan: 1e9, authors: "@Ana, beto" }),
    { source: "likes", content: "article", text: "", authors: ["ana", "beto"], auto: true, limit: 20, max_scan: 1000, older: false });
  assert.equal(resolveSettings({ source: "constructor" }).source, "bookmarks");
  assert.equal(streamKey(resolveSettings({ source: "likes", content: "video" })), "likes:video");
  assert.equal(streamKey(resolveSettings({ text: "ia" })), null);
  assert.deepEqual([...parseCache({ seen: ["1"], updated_at: "t" }).keys()], ["bookmarks:article"], "lee la memoria anterior");

  const cut = { stopped: false, complete: false, reachedSeen: false, older: false, firstRun: false };
  assert.equal(canRemember(cut), false, "cortar antes de empalmar dejaria un hueco");
  assert.equal(canRemember({ ...cut, firstRun: true }), true);
  assert.equal(canRemember({ ...cut, older: true }), true);
  assert.equal(canRemember({ ...cut, older: true, stopped: true }), false);
  assert.equal(canRemember({ ...cut, older: true, gap: true }), false);
});
