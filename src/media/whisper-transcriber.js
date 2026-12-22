import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const MODEL_DIR = path.join(os.homedir(), "whisper-models");
// De mejor a mas liviano; WHISPER_MODEL gana siempre.
const MODELS = ["ggml-large-v3-turbo.bin", "ggml-medium.bin", "ggml-small.bin", "ggml-base.bin"];

// Transcriber local con whisper.cpp. Nada sale de la maquina.
export function createWhisperTranscriber({ model, ffmpeg = "ffmpeg", ffprobe = "ffprobe", whisper = "whisper-cli" }) {
  return {
    async transcribe(file) {
      const { stdout } = await run(ffprobe, ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file]);
      if (!stdout.trim()) return null;
      const wav = `${file}.wav`;
      const output = `${file}.whisper`;
      await run(ffmpeg, ["-v", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", wav], { timeout: 10 * 60_000 });
      await run(whisper, ["-m", model, "-f", wav, "-l", "auto", "-oj", "-of", output, "-np"], {
        timeout: 60 * 60_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      return parseWhisper(JSON.parse(await fs.readFile(`${output}.json`, "utf8")), path.basename(model, ".bin"));
    },
  };
}

// Sobre musica Whisper inventa frases ("We'll be right back.") con confianza alta;
// lo que las delata es la densidad. Hablando se pasan los 10 caracteres por segundo.
const isSparse = (characters, seconds) => seconds >= 8 && characters / seconds < 2.5;

export function parseWhisper(result, model) {
  const segments = [];
  for (const { offsets, text } of result.transcription ?? []) {
    const clean = text.trim();
    // "[Music]", "(aplausos)": lo que Whisper anota cuando no hay voz.
    if (!clean || /^[[(*♪].*[\])*♪]$/.test(clean)) continue;
    // Ante silencio o musica Whisper repite la misma frase en bucle.
    if (segments.at(-1)?.text === clean) continue;
    const segment = { start: offsets.from / 1000, end: offsets.to / 1000, text: clean };
    if (isSparse(segment.text.length, segment.end - segment.start)) continue;
    segments.push(segment);
  }
  // Pocas palabras sueltas en todo el video: es musica o ruido, no alguien hablando.
  const characters = segments.reduce((total, segment) => total + segment.text.length, 0);
  const seconds = (result.transcription?.at(-1)?.offsets.to ?? 0) / 1000;
  if (characters < 80 && isSparse(characters, seconds)) segments.length = 0;
  return {
    text: segments.map((segment) => segment.text).join(" "),
    language: segments.length ? result.result?.language ?? null : null,
    segments,
    engine: `whisper.cpp/${model}`,
  };
}

export async function detectTranscriber({ env = process.env } = {}) {
  const candidates = env.WHISPER_MODEL ? [env.WHISPER_MODEL] : MODELS.map((name) => path.join(MODEL_DIR, name));
  let model = null;
  for (const candidate of candidates) {
    if (await fs.access(candidate).then(() => true, () => false)) {
      model = candidate;
      break;
    }
  }
  const installed = await Promise.all(["ffmpeg", "ffprobe", "whisper-cli"].map(isInstalled));
  return model && installed.every(Boolean) ? createWhisperTranscriber({ model }) : null;
}

export async function isInstalled(command) {
  return run("/usr/bin/which", [command]).then(() => true, () => false);
}
