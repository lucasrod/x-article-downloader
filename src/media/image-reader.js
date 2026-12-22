import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isInstalled } from "./whisper-transcriber.js";

const run = promisify(execFile);
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), "vision-ocr.swift");
const CACHE_DIR = path.join(os.homedir(), "Library", "Caches", "acervo");

// ImageReader con Vision (macOS): texto en español, ingles y portugues, y
// etiquetas de lo que muestra la imagen. El binario se compila una sola vez por
// version del codigo.
export function createVisionReader({ cacheDir = CACHE_DIR } = {}) {
  let binary;
  async function compile() {
    const hash = createHash("sha256").update(await fs.readFile(SOURCE)).digest("hex").slice(0, 12);
    const target = path.join(cacheDir, `vision-ocr-${hash}`);
    if (await fs.access(target).then(() => true, () => false)) return target;
    await fs.mkdir(cacheDir, { recursive: true });
    const partial = `${target}.${process.pid}`;
    await run("swiftc", ["-O", SOURCE, "-o", partial], { timeout: 300_000 });
    await fs.rename(partial, target);
    return target;
  }
  return {
    async read(file) {
      binary ??= compile().catch((error) => {
        binary = undefined;
        throw error;
      });
      const { stdout } = await run(await binary, [file], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
      return { ...JSON.parse(stdout), engine: "apple-vision" };
    },
  };
}

export function createTesseractReader({ languages }) {
  return {
    async read(file) {
      const { stdout } = await run("tesseract", [file, "stdout", "-l", languages], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
      return { text: stdout.replace(/\n{3,}/g, "\n\n").trim(), labels: [], engine: "tesseract" };
    },
  };
}

export async function detectImageReader() {
  if (process.platform === "darwin" && await isInstalled("swiftc")) return createVisionReader();
  if (!await isInstalled("tesseract")) return null;
  const { stdout } = await run("tesseract", ["--list-langs"]);
  const languages = ["spa", "eng", "por"].filter((language) => stdout.split(/\s+/).includes(language));
  return languages.length ? createTesseractReader({ languages: languages.join("+") }) : null;
}
