#!/usr/bin/env node

import fs from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { documentFromCapture, readStatusPage } from "./core/extract.js";
import { saveDocument } from "./pipeline.js";

// Importa status capturados desde un navegador que Playwright no maneja (por
// ejemplo, tu Chrome con la extension de Claude). El archivo es un JSON con
// [{ url, fetched_at, page }], donde `page` es lo que devuelve readStatusPage.
//
//   node ./src/import-capture.js captura.json
//   node ./src/import-capture.js --script     imprime readStatusPage para inyectarla

const OPTIONS = {
  format: "bundle",
  images: "embed",
  embeddedPosts: "quote",
  signals: "none",
  xProvider: "hybrid",
  xReplies: "none",
  xQuotes: "none",
  brief: "none",
  chunk: "none",
};

const STATUS_URL = /^https:\/\/(x|twitter)\.com\/\w+\/status\/\d+$/;

export async function importCaptures(entries, options = OPTIONS) {
  const saved = [];
  const failures = [];
  for (const { url, fetched_at: fetchedAt, page } of entries) {
    try {
      if (!STATUS_URL.test(url ?? "")) throw new Error("URL de status invalida");
      if (!page?.blocks?.length) throw new Error("La captura no tiene contenido");
      const { prepared } = await saveDocument(documentFromCapture(page, { url, fetchedAt }), options);
      saved.push({ url, slug: prepared.document.article.slug, title: prepared.document.article.title });
    } catch (error) {
      failures.push({ url, error: error.message });
    }
  }
  return { saved, failures };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [argument] = process.argv.slice(2);
  if (argument === "--script") {
    console.log(readStatusPage.toString());
  } else if (!argument) {
    console.error("Uso: node ./src/import-capture.js <captura.json> | --script");
    process.exitCode = 2;
  } else {
    const { saved, failures } = await importCaptures(JSON.parse(await fs.readFile(argument, "utf8")));
    for (const entry of saved) console.log(`Guardado: ${entry.title} (${entry.slug})`);
    for (const entry of failures) console.error(`Fallo: ${entry.url}: ${entry.error}`);
    if (failures.length) process.exitCode = 1;
  }
}
