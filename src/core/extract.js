import { chromium } from "playwright";
import { createArticleDocument } from "./article-schema.js";
import { extractStatusId, slugify } from "./utils.js";

// Captura un status de X: un Article o, si el status no tiene uno, el post comun.
export async function extractArticle(url, timeout, options = {}) {
  const browser = options.cdpEndpoint
    ? await chromium.connectOverCDP(options.cdpEndpoint)
    : await chromium.launch({ headless: true });
  const context = options.cdpEndpoint
    ? browser.contexts()[0] ?? await browser.newContext()
    : await browser.newContext({
        viewport: { width: 1440, height: 2400 },
        storageState: options.storageState || undefined,
      });
  const page = await context.newPage();

  await page.setViewportSize({ width: 1440, height: 2400 });

  try {
    let blockedStatus = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout,
      });
      // X responde 403 con body vacio a navegadores que detecta como automatizados.
      if (response && (response.status() === 403 || response.status() === 429)) {
        blockedStatus = response.status();
        break;
      }

      await page.waitForSelector(`${ARTICLE_BODY}, ${LEGACY_ARTICLE_TITLE}`, { timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(1500 * attempt);
      await expandCondensedPosts(page);

      let captured = await capturePage(page, url);
      if (!captured) {
        const articleUrl = await findArticleUrl(page);
        if (articleUrl) {
          await page.goto(articleUrl, { waitUntil: "domcontentloaded", timeout });
          await page.waitForSelector(`${ARTICLE_BODY}, ${LEGACY_ARTICLE_TITLE}`, { timeout: 12000 }).catch(() => {});
          await page.waitForTimeout(1500 * attempt);
          captured = await capturePage(page, url);
        }
      }

      if (captured) {
        return documentFromCapture(captured, { url });
      }
    }

    if (blockedStatus) {
      throw new Error(
        `X rechazo la carga con HTTP ${blockedStatus}: bloquea el Chromium headless. `
        + "Usa tu navegador real abierto con --remote-debugging-port=9222 y pasa "
        + "--browser-cdp-endpoint http://127.0.0.1:9222 (o X_BROWSER_CDP_ENDPOINT).",
      );
    }
    throw new Error("No pude leer un Article ni un post en esa URL. Usa la URL publica del status.");
  } finally {
    // Con CDP, browser.close() solo desconecta: la pestaña quedaria abierta en el navegador.
    await page.close().catch(() => {});
    await browser.close();
  }
}

const ARTICLE_BODY = '[data-article-part="body"]';
const LEGACY_ARTICLE_TITLE = '[data-testid="twitter-article-title"]';

async function expandCondensedPosts(page) {
  const buttons = page.locator('div[data-contents="true"] [data-testid="tweet-text-show-more-link"]');
  for (let index = 0; index < await buttons.count(); index += 1) {
    // Si el boton no responde, seguimos con la version condensada.
    await buttons.nth(index).click({ timeout: 1000 }).catch(() => {});
  }
}

async function capturePage(page, url) {
  const captured = await page.evaluate(readStatusPage, extractStatusId(url));
  if (captured) return captured;
  const legacy = await extractArticleFromCurrentPage(page);
  if (!legacy) return null;
  return { ...legacy, kind: "article", authorAvatar: await readAuthorAvatar(page, legacy.authorHandle) };
}

// Pasa lo leido de la pagina al documento normalizado. Tambien lo usa la
// importacion de capturas hechas desde otro navegador (src/import-capture.js).
export function documentFromCapture(captured, { url, fetchedAt = new Date().toISOString() }) {
  const statusId = extractStatusId(url);
  const isPost = captured.kind === "post";
  const title = isPost ? postTitle(captured) : captured.title;
  return createArticleDocument({
    kind: isPost ? "post" : "article",
    sourceUrl: url,
    statusId,
    authorHandle: captured.authorHandle,
    authorName: captured.authorName,
    authorAvatar: captured.authorAvatar ?? null,
    fetchedAt,
    title,
    // Dos posts pueden empezar igual: el id evita que uno pise la carpeta del otro.
    slug: isPost ? `${slugify(title).slice(0, 55).replace(/-+$/, "")}-${statusId}` : slugify(title),
    blocks: captured.blocks,
  });
}

// Un post no tiene titulo: se usa su primera linea, sin links ni marcas.
function postTitle(captured) {
  const text = captured.blocks.find((block) => block.type === "paragraph")?.text ?? "";
  const line = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*`]+/g, "")
    .split("\n")
    .map((entry) => entry.trim())
    .find(Boolean);
  if (!line) return `Post de ${captured.authorHandle ?? "X"}`;
  if (line.length <= 90) return line;
  const cut = line.slice(0, 90);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : 90)}…`;
}

// Lee el status abierto: { kind: "article" | "post", title, authorName, authorHandle,
// authorAvatar, blocks }, o null si la pagina todavia no cargo.
// Corre dentro de la pagina (page.evaluate o inyectada en el navegador): no puede
// usar nada de este modulo.
export function readStatusPage(statusId) {
  const topLevel = [...document.querySelectorAll("article")].filter((node) => !node.parentElement?.closest("article"));
  const linksTo = (node, id) => [...node.querySelectorAll("a[href]")]
    .some((link) => new RegExp(`/(status|article)/${id}(/|$)`).test(new URL(link.href, document.baseURI).pathname));
  const root = topLevel.find((node) => node.querySelector('[data-article-part="body"]'))
    ?? topLevel.find((node) => linksTo(node, statusId))
    ?? topLevel[0];
  // El DOM anterior (data-testid) lo lee extractArticleFromCurrentPage.
  if (!root || root.matches("[data-testid]")) return null;

  const author = readAuthor(root);
  const body = root.querySelector('[data-article-part="body"]');
  if (body) {
    const title = root.querySelector('[data-article-part="title"], h1')?.textContent.trim();
    const blocks = readBlocks(body);
    return title && blocks.length ? { kind: "article", title, ...author, blocks } : null;
  }

  const own = (node) => node.closest("article") === root;
  // La tarjeta de un Article sin cuerpo quiere decir que falta cargar.
  const hasArticleCard = [...root.querySelectorAll("span, div")]
    .some((node) => own(node) && node.childElementCount === 0 && /^(Article|Artículo)$/.test(node.textContent.trim()));
  if (hasArticleCard) return null;

  const blocks = [];
  const textNode = [...root.querySelectorAll('[dir="auto"][lang]')].find(own);
  if (textNode) {
    for (const text of inline(textNode).split(/\n{2,}/)) {
      if (text.trim()) blocks.push({ type: "paragraph", text: text.trim() });
    }
  }
  blocks.push(...readMedia(root, own));
  for (const nested of root.querySelectorAll("article")) {
    if (nested.parentElement.closest("article") === root) blocks.push(readEmbeddedPost(nested));
  }
  return blocks.length ? { kind: "post", title: null, ...author, blocks } : null;

  function readAuthor(node) {
    const inside = (child) => child.closest("article") === node;
    const labels = [...node.querySelectorAll("span, div, a")]
      .filter((child) => inside(child) && child.childElementCount === 0 && child.textContent.trim())
      .map((child) => child.textContent.trim());
    const handleAt = labels.findIndex((text) => /^@\w{1,20}$/.test(text));
    const handle = labels[handleAt] ?? null;
    const profile = handle && `/${handle.slice(1)}`.toLowerCase();
    const linkedName = profile && [...node.querySelectorAll("a[href]")]
      .filter((link) => inside(link) && new URL(link.href, document.baseURI).pathname.toLowerCase() === profile)
      .map((link) => link.textContent.trim())
      .find((text) => text && !text.startsWith("@"));
    // En un post citado el nombre no es un link: es el texto anterior al @usuario.
    const name = linkedName || labels[handleAt - 1];
    const avatar = [...node.querySelectorAll("img")].find((image) => inside(image) && image.src.includes("/profile_images/"));
    let round = false;
    for (let step = avatar, depth = 0; step && depth < 5; step = step.parentElement, depth += 1) {
      const radius = getComputedStyle(step).borderRadius;
      if (radius === "50%" || parseFloat(radius) >= 100) round = true;
    }
    return {
      authorName: name || null,
      authorHandle: handle,
      authorAvatar: avatar ? { url: avatar.src, shape: round ? "circle" : "square" } : null,
    };
  }

  // Los bloques vienen repartidos en divs contenedores sin significado: se bajan
  // hasta encontrar una etiqueta con sentido.
  function readBlocks(node) {
    const found = [];
    for (const child of node.children) {
      const tag = child.tagName;
      if (tag === "STYLE" || tag === "SCRIPT" || tag === "BUTTON" || tag === "SVG" || tag === "svg") continue;
      if (tag === "ARTICLE") {
        found.push(readEmbeddedPost(child));
      } else if (tag === "HR") {
        found.push({ type: "separator" });
      } else if (tag === "PRE") {
        found.push({
          type: "code",
          language: child.closest("[data-language]")?.dataset.language ?? "",
          text: child.textContent.replace(/\n$/, ""),
        });
      } else if (tag === "FIGURE") {
        const embedded = [...child.querySelectorAll("article")].filter((entry) => !entry.parentElement.closest("article")?.closest("figure"));
        if (embedded.length) found.push(...embedded.map(readEmbeddedPost));
        else found.push(...readMedia(child, () => true));
      } else if (/^H[1-6]$/.test(tag)) {
        found.push({ type: "heading", level: Number(tag[1]), text: inline(child) });
      } else if (tag === "UL" || tag === "OL") {
        const items = [...child.querySelectorAll(":scope > li")].map(inline).filter(Boolean);
        if (items.length) found.push({ type: "list", ordered: tag === "OL", items });
      } else if (tag === "BLOCKQUOTE") {
        found.push({ type: "blockquote", text: inline(child) });
      } else if (tag === "TABLE") {
        const rows = [...child.rows].map((row) => [...row.cells].map((cell) => inline(cell).replace(/\s+/g, " ")).join(" | "));
        found.push({ type: "code", language: "", text: rows.join("\n") });
      } else if (tag === "P") {
        const text = inline(child);
        if (text) found.push({ type: "paragraph", text });
      } else if (child.querySelector("p, h1, h2, h3, h4, h5, h6, ul, ol, pre, figure, blockquote, hr, table, article, img, video")) {
        const nested = readBlocks(child);
        if (nested.length) found.push(...nested);
        else found.push(...readMedia(child, () => true));
      } else {
        const text = inline(child);
        if (text) found.push({ type: "paragraph", text });
      }
    }
    return found;
  }

  function readMedia(node, accept) {
    const caption = node.querySelector("figcaption")?.textContent.trim();
    const media = [];
    for (const element of node.querySelectorAll("img, video")) {
      if (!accept(element)) continue;
      if (element.tagName === "VIDEO") {
        media.push(readVideo(element, caption));
      } else if (/^\/media\//.test(new URL(element.src, document.baseURI).pathname)) {
        const alt = element.getAttribute("alt");
        media.push({ type: "image", alt: (alt && alt !== "Image" && alt) || caption || "Image", src: element.src });
      }
    }
    return media.filter((entry, index) => media.findIndex((other) => other.src === entry.src && other.media_id === entry.media_id) === index);
  }

  function readVideo(element, caption) {
    const poster = element.poster || null;
    const mediaId = poster?.match(/(?:video_thumb|tweet_video_thumb)\/([\w-]+)/)?.[1] ?? null;
    // El player usa mp4 directo o un blob; en ese caso la lista HLS quedo entre
    // los recursos que ya cargo la pagina (la maestra es la de ruta mas corta).
    const direct = element.currentSrc || element.src || "";
    const loaded = performance.getEntriesByType("resource")
      .map((entry) => entry.name)
      .filter((name) => name.includes("video.twimg.com") && mediaId && name.includes(`/${mediaId}/`) && /\.(m3u8|mp4)(\?|$)/.test(name))
      .sort((left, right) => left.split("/").length - right.split("/").length);
    const seconds = Number.isFinite(element.duration) ? Math.round(element.duration) : null;
    return {
      type: "video",
      alt: caption || "Video",
      src: direct.startsWith("https://") ? direct : loaded[0] ?? null,
      poster,
      media_id: mediaId,
      duration_seconds: seconds || null,
      gif: Boolean(poster?.includes("tweet_video_thumb")),
    };
  }

  function readEmbeddedPost(node) {
    const inside = (child) => child.closest("article") === node;
    const nestedAuthor = readAuthor(node);
    const path = [...node.querySelectorAll('a[href*="/status/"]')]
      .map((link) => new URL(link.href, document.baseURI).pathname.match(/^\/(\w+)\/status\/(\d+)/))
      .find(Boolean);
    const text = [...node.querySelectorAll('[dir="auto"][lang]')].find(inside);
    const time = node.querySelector("time");
    const media = readMedia(node, inside);
    return {
      type: "embedded_post",
      url: path ? `https://x.com/${path[1]}/status/${path[2]}` : null,
      id: path?.[2] ?? null,
      author: { name: nestedAuthor.authorName, handle: nestedAuthor.authorHandle },
      date_text: time?.textContent.trim() ?? null,
      date_iso: time?.getAttribute("datetime") ?? null,
      text: (text ? text.innerText : node.innerText).trim(),
      images: media.filter((entry) => entry.type === "image").map(({ alt, src }) => ({ alt, src })),
      videos: media.filter((entry) => entry.type === "video"),
    };
  }

  function inline(node) {
    const pieces = [];
    walk(node);
    return pieces.join("")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();

    function walk(current) {
      if (current.nodeType === 3) {
        pieces.push(current.textContent);
        return;
      }
      if (current.nodeType !== 1 || /^(BUTTON|SVG|STYLE)$/i.test(current.tagName)) return;
      if (current.tagName === "BR") {
        pieces.push("\n");
        return;
      }
      if (current.tagName === "IMG") {
        // Los emojis pueden venir como imagen, con el caracter en el alt.
        if (/emoji/.test(current.src)) pieces.push(current.alt);
        return;
      }
      if (current.tagName === "A") {
        const text = current.textContent.replace(/\s+/g, " ").trim();
        const href = new URL(current.getAttribute("href") ?? "", document.baseURI).href;
        if (!text) return;
        // En un post, menciones y hashtags se leen mejor como texto.
        pieces.push(/^[@#$]\w+$/.test(text) ? text : `[${text}](${href})`);
        return;
      }
      // X anida <b><strong>: se marca una sola vez, en el elemento de adentro.
      const marker = current.tagName === "CODE" ? "`"
        : current.tagName === "STRONG" || (current.tagName === "B" && !current.querySelector("strong")) ? "**"
          : current.tagName === "EM" || (current.tagName === "I" && !current.querySelector("em")) ? "*" : "";
      const from = pieces.length;
      current.childNodes.forEach(walk);
      if (!marker) return;
      const content = pieces.splice(from).join("");
      // "** texto**" no es Markdown valido: los espacios quedan afuera de la marca.
      const [, before, core, after] = content.match(/^(\s*)([\s\S]*?)(\s*)$/);
      pieces.push(core ? `${before}${marker}${core}${marker}${after}` : content);
    }
  }
}

// X recorta en circulo los avatares de personas (border-radius 9999px) y en
// cuadrado redondeado los de organizaciones verificadas.
export async function readAuthorAvatar(page, authorHandle) {
  return page.evaluate((handle) => {
    const root = document.querySelector('article[data-testid="tweet"]');
    const container = (handle && root?.querySelector(`[data-testid="UserAvatar-Container-${handle}"]`))
      ?? root?.querySelector('[data-testid^="UserAvatar-Container"]');
    const image = container?.querySelector("img");
    if (!image?.src) {
      return null;
    }
    let round = false;
    for (let node = image; node && node !== container.parentElement; node = node.parentElement) {
      if (getComputedStyle(node).borderRadius === "9999px") round = true;
    }
    return { url: image.src, shape: round ? "circle" : "square" };
  }, authorHandle?.replace(/^@/, "") ?? null).catch(() => null);
}

async function findArticleUrl(page) {
  return page.evaluate(() => {
    const link = document.querySelector('a[href*="/i/article/"], a[href*="/article/"]');
    return link?.href ?? null;
  });
}

async function extractArticleFromCurrentPage(page) {
  return page.evaluate(() => {
        const rootArticle = document.querySelector('article[data-testid="tweet"]');
        const titleNode = rootArticle?.querySelector('[data-testid="twitter-article-title"]');
        const contentNode = rootArticle?.querySelector('div[data-contents="true"]');

        if (!rootArticle || !titleNode || !contentNode) {
          return null;
        }

        const authorName = rootArticle.querySelector('[data-testid="User-Name"] span')?.textContent?.trim() ?? null;
        const authorHandleMatch = rootArticle
          .querySelector('a[href*="/status/"]')
          ?.getAttribute("href")
          ?.match(/^\/([^/]+)\/status\/\d+/);
        const authorHandle = authorHandleMatch ? `@${authorHandleMatch[1]}` : null;
        const blocks = Array.from(contentNode.children).map((node) => parseBlock(node)).filter(Boolean);

        return {
          sourceUrl: window.location.href,
          title: titleNode.textContent?.trim() ?? "",
          authorName,
          authorHandle,
          blocks,
        };

        function parseBlock(node) {
          if (node.matches('section [data-testid="simpleTweet"]')) {
            return null;
          }

        if (node.tagName === "SECTION") {
          if (node.querySelector('[role="separator"]')) {
            return { type: "separator" };
          }

          const codeBlock = node.querySelector('[data-testid="markdown-code-block"] code');
          if (codeBlock) {
            const language = codeBlock.className.replace("language-", "").trim() || "";
            return {
              type: "code",
              language,
              text: codeBlock.innerText.replace(/\n$/, ""),
            };
          }

          const embeddedTweet = node.querySelector('[data-testid="simpleTweet"] article[data-testid="tweet"]');
          if (embeddedTweet) {
            return parseEmbeddedTweet(embeddedTweet);
          }

          const image = node.querySelector('[data-testid="tweetPhoto"] img');
          if (image) {
            return {
              type: "image",
              alt: image.getAttribute("alt") || "Image",
              src: image.getAttribute("src") || "",
            };
          }

          return null;
        }

        if (node.tagName === "UL" || node.tagName === "OL") {
          return {
            type: "list",
            ordered: node.tagName === "OL",
            items: Array.from(node.querySelectorAll(":scope > li"))
              .map((item) => serializeInline(item))
              .filter(Boolean),
          };
        }

        const header = node.querySelector("h1, h2, h3, h4, h5, h6");
        if (header) {
          return {
            type: "heading",
            level: Number(header.tagName.slice(1)),
            text: serializeInline(header),
          };
        }

        if (node.tagName === "BLOCKQUOTE") {
          return {
            type: "blockquote",
            text: serializeInline(node),
          };
        }

        const text = serializeInline(node);
        if (!text) {
          return null;
        }

        return {
          type: "paragraph",
          text,
        };
      }

      function parseEmbeddedTweet(tweet) {
        const userNameNode = tweet.querySelector('[data-testid="User-Name"] span');
        const statusLink = tweet.querySelector('a[href*="/status/"]');
        const statusHref = statusLink?.getAttribute("href") ?? "";
        const statusMatch = statusHref.match(/^\/([^/]+)\/status\/(\d+)/);
        const time = tweet.querySelector("time");
        const textNode = tweet.querySelector('[data-testid="tweetText"]');
        const imageNodes = Array.from(tweet.querySelectorAll('[data-testid="tweetPhoto"] img'));

        return {
          type: "embedded_post",
          url: statusLink?.href ?? null,
          id: statusMatch?.[2] ?? null,
          author: {
            name: userNameNode?.textContent?.trim() ?? null,
            handle: statusMatch?.[1] ? `@${statusMatch[1]}` : null,
          },
          date_text: time?.textContent?.trim() ?? null,
          date_iso: time?.getAttribute("datetime") ?? null,
          text: textNode?.innerText?.trim() ?? tweet.innerText.trim(),
          images: imageNodes.map((img) => ({
            alt: img.getAttribute("alt") || "Image",
            src: img.getAttribute("src") || "",
          })),
        };
      }

      function serializeInline(root) {
        const pieces = [];
        walk(root);
        return normalizeWhitespace(pieces.join(""));

        function walk(node) {
          if (node.nodeType === Node.TEXT_NODE) {
            pieces.push(node.textContent ?? "");
            return;
          }

          if (node.nodeType !== Node.ELEMENT_NODE) {
            return;
          }

          if (node.matches('[data-testid="tweet-text-show-more-link"]')) {
            return;
          }

          if (node.tagName === "BR") {
            pieces.push("\n");
            return;
          }

          const tag = node.tagName;
          const children = Array.from(node.childNodes);

          if (tag === "A") {
            const href = node.getAttribute("href") ?? "";
            const text = normalizeWhitespace(node.textContent ?? "");
            let absolute = href.startsWith("http")
              ? href
              : href.startsWith("//")
                ? `https:${href}`
                : new URL(href, window.location.origin).href;

            absolute = absolute.replace(/^https:\/\/x\.com\/@([^/]+)/, "https://x.com/$1");

            if (!text) {
              pieces.push(absolute);
              return;
            }

            pieces.push(`[${text}](${absolute})`);
            return;
          }

          const markers = inlineMarkers(node);
          pieces.push(markers.open);
          children.forEach(walk);
          pieces.push(markers.close);
        }
      }

      function inlineMarkers(node) {
        const style = node.getAttribute("style") || "";
        const isCode = node.tagName === "CODE" || style.includes("monospace");
        const isBold = node.tagName === "STRONG" || style.includes("font-weight: bold");
        const isItalic = node.tagName === "EM" || style.includes("font-style: italic");
        const open = `${isCode ? "`" : ""}${isBold ? "**" : ""}${isItalic ? "*" : ""}`;
        const close = `${isItalic ? "*" : ""}${isBold ? "**" : ""}${isCode ? "`" : ""}`;
        return { open, close };
      }

      function normalizeWhitespace(text) {
        return String(text || "")
          .replace(/\u00a0/g, " ")
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n[ \t]+/g, "\n")
          .replace(/[ \t]{2,}/g, " ")
          .trim();
        }
      });
}
