// Ficha de lo leido en las imagenes y videos de un articulo o post. Vive en
// media.json, al lado de article.json: volver a descargar el articulo no la pisa.
// Puro: que falta procesar, como se guarda cada resultado y que texto aporta.

export const MEDIA_SCHEMA = "x-media/v1";
export const DEFAULT_MAX_MINUTES = 20;

export const emptySheet = () => ({ schema_version: MEDIA_SCHEMA, updated_at: null, entries: {} });

// La clave no depende del tamaño pedido (name=small / orig) ni del formato.
export function mediaKey(kind, media) {
  if (kind === "video") return `video:${media.media_id ?? media.src}`;
  const file = /^https?:/.test(media.src) ? new URL(media.src).pathname.replace(/\.(jpe?g|png|webp)$/, "") : media.src;
  return `image:${file}`;
}

// Imagenes y videos del documento, incluidos los de posts embebidos, sin repetir.
export function listMedia(document) {
  const found = new Map();
  const add = (kind, media) => {
    if (!media?.src && !media?.poster) return;
    const key = mediaKey(kind, media);
    if (!found.has(key)) found.set(key, { key, kind, ...media });
  };
  for (const block of document?.article?.blocks ?? []) {
    if (block.type === "image") add("image", block);
    if (block.type === "video") add("video", block);
    if (block.type === "embedded_post") {
      for (const image of block.images ?? []) add("image", image);
      for (const video of block.videos ?? []) add("video", video);
    }
  }
  return [...found.values()];
}

// Lo que falta: nunca procesado o con error. Lo salteado (GIF, muy largo) solo
// vuelve si ahora si entra en el maximo.
export function pendingMedia(document, sheet, { kinds = ["image", "video"], maxMinutes = DEFAULT_MAX_MINUTES } = {}) {
  return listMedia(document).filter((media) => {
    if (!kinds.includes(media.kind)) return false;
    const entry = sheet.entries[media.key];
    if (!entry || entry.status === "error") return true;
    return entry.status === "skipped" && entry.reason === "too_long" && entry.duration_seconds <= maxMinutes * 60;
  });
}

export function recordMedia(sheet, key, entry, now) {
  return { ...sheet, updated_at: now, entries: { ...sheet.entries, [key]: { ...entry, processed_at: now } } };
}

export function mediaText(sheet) {
  return Object.values(sheet?.entries ?? {})
    .filter((entry) => entry.status === "done")
    .map((entry) => entry.text)
    .filter(Boolean)
    .join("\n\n");
}

export function mediaCounts(document, sheet) {
  const counts = { image: { total: 0, done: 0 }, video: { total: 0, done: 0 } };
  for (const media of listMedia(document)) {
    counts[media.kind].total += 1;
    const status = sheet?.entries?.[media.key]?.status;
    if (status === "done" || status === "skipped") counts[media.kind].done += 1;
  }
  return counts;
}
