import fs from "node:fs/promises";

// MediaFetcher para el CDN publico de X. Todo lo que sale a la red pasa por aca
// (proceso node): ffmpeg y whisper trabajan solo con archivos locales.

const HOSTS = new Set(["pbs.twimg.com", "video.twimg.com"]);
const MAX_BYTES = 400 * 1024 * 1024;
// 64 kbps alcanza de sobra para voz.
const AUDIO_BITRATE = 64000;
const PARALLEL = 6;

export function createXMediaFetcher({ fetchImpl = fetch, retries = 2, timeoutMs = 30000 } = {}) {
  async function get(src) {
    const url = new URL(src);
    if (url.protocol !== "https:" || !HOSTS.has(url.hostname)) throw new Error(`Origen no permitido: ${url.hostname}`);
    let failure;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
        if (response.ok) return response;
        failure = new Error(`${url.hostname} respondio ${response.status}`);
        if (response.status < 500 && response.status !== 429) break;
      } catch (error) {
        failure = new Error(`No pude conectar con ${url.hostname} (${error.cause?.code ?? error.name}). Si usas un firewall como LuLu, permiti node.`);
      }
    }
    throw failure;
  }

  async function bytes(src) {
    const response = await get(src);
    if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error("El archivo es demasiado grande.");
    return Buffer.from(await response.arrayBuffer());
  }

  return {
    async image(src, target) {
      const url = new URL(src);
      if (url.hostname === "pbs.twimg.com") url.searchParams.set("name", "large");
      await fs.writeFile(target, await bytes(url));
    },

    // Audio de un mp4 directo, o de una lista HLS: elige la pista de audio, suma
    // la duracion antes de bajar nada y une los segmentos.
    async audio(src, target, { maxSeconds }) {
      if (!/\.m3u8$/.test(new URL(src).pathname)) {
        await fs.writeFile(target, await bytes(src));
        return { seconds: null };
      }
      let listUrl = src;
      let playlist = await (await get(listUrl)).text();
      const track = pickAudioTrack(playlist);
      if (track) {
        listUrl = new URL(track, listUrl).href;
        playlist = await (await get(listUrl)).text();
      }
      const { seconds, parts } = parseSegments(playlist);
      if (parts.length === 0) throw new Error("La lista del video no tiene segmentos.");
      if (seconds > maxSeconds) return { tooLong: true, seconds };
      const file = await fs.open(target, "w");
      try {
        // De a grupos: baja en paralelo y escribe en orden.
        for (let index = 0; index < parts.length; index += PARALLEL) {
          const group = parts.slice(index, index + PARALLEL);
          for (const chunk of await Promise.all(group.map((part) => bytes(new URL(part, listUrl))))) await file.write(chunk);
        }
      } finally {
        await file.close();
      }
      return { seconds: Math.round(seconds) };
    },
  };
}

// Ruta de la pista de audio mas cercana a la calidad buscada; si la lista no
// separa el audio, la variante de video mas liviana; null si ya es de segmentos.
export function pickAudioTrack(playlist) {
  const lines = playlist.split(/\r?\n/);
  const audio = lines
    .filter((line) => line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=AUDIO"))
    .map((line) => line.match(/URI="([^"]+)"/)?.[1])
    .filter(Boolean)
    .map((uri) => ({ uri, bitrate: Number(uri.match(/\/(\d{4,6})\//)?.[1] ?? 0) }))
    .sort((left, right) => Math.abs(left.bitrate - AUDIO_BITRATE) - Math.abs(right.bitrate - AUDIO_BITRATE));
  if (audio.length) return audio[0].uri;

  const variants = [];
  lines.forEach((line, index) => {
    if (!line.startsWith("#EXT-X-STREAM-INF:")) return;
    const uri = lines.slice(index + 1).find((next) => next && !next.startsWith("#"));
    if (uri) variants.push({ uri, bandwidth: Number(line.match(/[:,]BANDWIDTH=(\d+)/)?.[1] ?? Infinity) });
  });
  return variants.sort((left, right) => left.bandwidth - right.bandwidth)[0]?.uri ?? null;
}

export function parseSegments(playlist) {
  let seconds = 0;
  const parts = [];
  for (const line of playlist.split(/\r?\n/)) {
    if (line.startsWith("#EXTINF:")) seconds += Number.parseFloat(line.slice(8)) || 0;
    const init = line.startsWith("#EXT-X-MAP:") && line.match(/URI="([^"]+)"/)?.[1];
    if (init) parts.push(init);
    else if (line && !line.startsWith("#")) parts.push(line);
  }
  return { seconds, parts };
}
