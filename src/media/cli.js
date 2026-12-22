#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { DEFAULT_DOWNLOAD_ROOT } from "../core/output.js";
import { enrichMedia, readSheet } from "./enrich.js";
import { detectImageReader } from "./image-reader.js";
import { DEFAULT_MAX_MINUTES, pendingMedia } from "./media-sheet.js";
import { detectTranscriber } from "./whisper-transcriber.js";
import { createXMediaFetcher } from "./x-media-fetcher.js";

const USAGE = `Lee imagenes y transcribe videos de articulos ya descargados.

  npm run media -- <slug>              un articulo
  npm run media -- --recent 3          los 3 descargados mas recientes con algo pendiente

  --images | --videos                  solo uno de los dos (default: ambos)
  --limit <n>                          maximo de imagenes y videos en total (default: 10)
  --max-minutes <n>                    saltea videos mas largos (default: ${DEFAULT_MAX_MINUTES})`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    recent: { type: "string" },
    images: { type: "boolean" },
    videos: { type: "boolean" },
    limit: { type: "string", default: "10" },
    "max-minutes": { type: "string", default: String(DEFAULT_MAX_MINUTES) },
  },
});

const positive = (value) => (Number(value) > 0 ? Number(value) : null);
let budget = positive(values.limit);
const maxMinutes = positive(values["max-minutes"]);
const recent = values.recent === undefined ? 0 : positive(values.recent);
if ((positionals.length !== 1) === !recent || !budget || !maxMinutes) {
  console.error(USAGE);
  process.exit(2);
}

const kinds = values.images === values.videos ? ["image", "video"] : values.images ? ["image"] : ["video"];
const root = path.resolve(DEFAULT_DOWNLOAD_ROOT);
const dirs = recent ? await recentPending(recent) : [path.join(root, path.basename(positionals[0]))];
for (const dir of dirs) {
  if (dir === root || !await fs.access(path.join(dir, "article.json")).then(() => true, () => false)) {
    console.error(`No hay un articulo descargado en ${dir}`);
    process.exit(2);
  }
}
const [imageReader, transcriber] = await Promise.all([detectImageReader(), detectTranscriber()]);
const fetcher = createXMediaFetcher();

for (const dir of dirs) {
  if (budget <= 0) break;
  const slug = path.basename(dir);
  const summary = await enrichMedia(dir, {
    fetcher, imageReader, transcriber, kinds, limit: budget, maxMinutes,
    onProgress: ({ index, total, kind }) => console.log(`${slug}: ${kind === "image" ? "imagen" : "video"} (${index + 1} de ${total})`),
  });
  budget -= summary.done + summary.skipped + summary.errors.length;
  console.log(`${slug}: ${summary.done} procesados, ${summary.skipped} salteados, ${summary.errors.length} con error, ${summary.remaining} pendientes`);
  for (const error of summary.errors) console.error(`  ${error}`);
  if (summary.errors.length) process.exitCode = 1;
}

async function recentPending(count) {
  const candidates = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const document = await fs.readFile(path.join(dir, "article.json"), "utf8").then(JSON.parse, () => null);
    if (document) candidates.push({ dir, document });
  }
  candidates.sort((left, right) => String(right.document.source.fetched_at).localeCompare(String(left.document.source.fetched_at)));
  const chosen = [];
  for (const { dir, document } of candidates) {
    if (chosen.length >= count) break;
    if (pendingMedia(document, await readSheet(dir), { kinds, maxMinutes }).length) chosen.push(dir);
  }
  return chosen;
}
