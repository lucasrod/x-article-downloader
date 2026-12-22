import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_MAX_MINUTES, emptySheet, pendingMedia, recordMedia } from "./media-sheet.js";

export const MEDIA_FILE = "media.json";

/**
 * Puertos del enriquecimiento:
 * @typedef {object} MediaFetcher  unico que sale a la red
 * @property {(src: string, target: string) => Promise<void>} image
 * @property {(src: string, target: string, options: { maxSeconds: number }) => Promise<{ tooLong?: boolean, seconds: number|null }>} audio
 * @typedef {object} ImageReader
 * @property {(file: string) => Promise<{ text: string, labels: string[], engine: string }>} read
 * @typedef {object} Transcriber
 * @property {(file: string) => Promise<{ text: string, language: string|null, segments: object[], engine: string }>} transcribe
 */

export async function readSheet(dir) {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, MEDIA_FILE), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return emptySheet();
    throw new Error(`No pude leer ${path.join(dir, MEDIA_FILE)}: ${error.message}`);
  }
}

// Procesa hasta `limit` imagenes o videos de un articulo, de a uno. Guarda
// despues de cada uno: cortar a la mitad no pierde lo hecho.
export async function enrichMedia(dir, {
  fetcher,
  imageReader,
  transcriber,
  kinds,
  limit = 10,
  maxMinutes = DEFAULT_MAX_MINUTES,
  now = () => new Date().toISOString(),
  onProgress = () => {},
}) {
  const document = JSON.parse(await fs.readFile(path.join(dir, "article.json"), "utf8"));
  let sheet = await readSheet(dir);
  const pending = pendingMedia(document, sheet, { kinds, maxMinutes });
  const batch = pending.slice(0, limit);
  const summary = { done: 0, skipped: 0, errors: [], remaining: pending.length - batch.length };

  for (const [index, media] of batch.entries()) {
    onProgress({ index, total: batch.length, kind: media.kind });
    const work = await fs.mkdtemp(path.join(os.tmpdir(), "acervo-media-"));
    let entry;
    try {
      entry = media.kind === "image"
        ? await readImage(media, { dir, work, fetcher, imageReader })
        : await transcribeVideo(media, { work, fetcher, transcriber, maxMinutes });
    } catch (error) {
      entry = { status: "error", error: error.message };
      summary.errors.push(`${media.kind === "image" ? "Imagen" : "Video"}: ${error.message}`);
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
    if (entry.status === "done") summary.done += 1;
    if (entry.status === "skipped") summary.skipped += 1;
    sheet = recordMedia(sheet, media.key, { kind: media.kind, ...entry }, now());
    await writeSheet(dir, sheet);
  }
  return summary;
}

async function readImage(media, { dir, work, fetcher, imageReader }) {
  if (!imageReader) throw new Error("No hay lector de imagenes: hace falta Swift (Xcode Command Line Tools) o tesseract.");
  let file = path.join(work, "image");
  if (/^https?:/.test(media.src)) await fetcher.image(media.src, file);
  else {
    // Imagen descargada con --images download: solo dentro de la carpeta del articulo.
    file = path.resolve(dir, media.src);
    if (!file.startsWith(`${path.resolve(dir)}${path.sep}`)) throw new Error("Ruta de imagen invalida");
  }
  return { status: "done", ...await imageReader.read(file) };
}

async function transcribeVideo(media, { work, fetcher, transcriber, maxMinutes }) {
  if (media.gif) return { status: "skipped", reason: "no_audio" };
  if (!media.src) throw new Error("La captura no guardo la direccion del video: volve a descargar el articulo.");
  if (!transcriber) throw new Error("No hay transcriptor: hacen falta ffmpeg, whisper-cli y un modelo (WHISPER_MODEL).");
  const maxSeconds = maxMinutes * 60;
  if (media.duration_seconds > maxSeconds) return tooLong(media.duration_seconds);
  const file = path.join(work, "audio");
  const { tooLong: exceeded, seconds } = await fetcher.audio(media.src, file, { maxSeconds });
  if (exceeded) return tooLong(seconds);
  const result = await transcriber.transcribe(file);
  if (!result) return { status: "skipped", reason: "no_audio" };
  return { status: "done", duration_seconds: seconds ?? media.duration_seconds ?? null, ...result };
}

const tooLong = (seconds) => ({ status: "skipped", reason: "too_long", duration_seconds: Math.round(seconds) });

async function writeSheet(dir, sheet) {
  const target = path.join(dir, MEDIA_FILE);
  await fs.writeFile(`${target}.tmp`, `${JSON.stringify(sheet, null, 2)}\n`);
  await fs.rename(`${target}.tmp`, target);
}
