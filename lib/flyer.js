// Compositor de flyers: arma la pieza final con el material REAL encima de un fondo.
// El fondo lo genera Higgsfield (sin personas, sin textos, sin logos) o es una foto real del artista.
// Los recortes de los artistas, los logos y los textos se pegan tal cual: no pasan por el generador,
// así la cara y los logos quedan idénticos al original y no hay letras inventadas.
import path from "path";
import opentype from "opentype.js";
import { imageSize } from "image-size";

const FONT_DIR = path.join(process.cwd(), "assets", "fonts");
const FONTS = {
  anton: { file: "Anton-400.ttf", family: "Anton", weight: 400, upper: true },
  bricolage: { file: "Bricolage-800.ttf", family: "Bricolage", weight: 800, upper: false },
  texto: { file: "Bricolage-700.ttf", family: "Bricolage", weight: 700, upper: false },
  suave: { file: "Bricolage-400.ttf", family: "Bricolage", weight: 400, upper: false },
};
const FONT_FILES = ["Anton-400.ttf", "Bricolage-400.ttf", "Bricolage-700.ttf", "Bricolage-800.ttf"].map((f) => path.join(FONT_DIR, f));

export const FORMATOS = {
  post: { w: 1080, h: 1350, top: 70, bottom: 0, footer: 170 },
  historia: { w: 1080, h: 1920, top: 230, bottom: 260, footer: 190 },
};
export const PLANTILLAS = ["protagonista", "lineup", "foto", "texto"];

const fontCache = {};
const font = (k) => (fontCache[k] ||= opentype.loadSync(path.join(FONT_DIR, FONTS[k].file)));
export const medir = (texto, k, size) => font(k).getAdvanceWidth(String(texto), size, { kerning: true });

/** Tamaño de letra más grande (hasta max) con el que cada línea entra en el ancho. */
export const ajustar = (lineas, k, ancho, max, min = 18) => {
  let size = max;
  for (const l of lineas) {
    const w = medir(l, k, 100);
    if (w > 0) size = Math.min(size, (ancho / w) * 100);
  }
  return Math.max(min, Math.floor(size));
};

/** Parte un texto en hasta n líneas parejas. */
export const partir = (texto, n = 2) => {
  const palabras = String(texto || "").trim().split(/\s+/).filter(Boolean);
  if (palabras.length <= 1 || n <= 1) return [palabras.join(" ")].filter(Boolean);
  let mejor = [palabras.join(" ")];
  let peor = Infinity;
  for (let i = 1; i < palabras.length; i++) {
    const a = palabras.slice(0, i).join(" ");
    const b = palabras.slice(i).join(" ");
    const diff = Math.abs(a.length - b.length);
    if (diff < peor) { peor = diff; mejor = [a, b]; }
  }
  return mejor;
};

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const dataUri = (buf, mime) => `data:${mime};base64,${Buffer.from(buf).toString("base64")}`;
export const dims = (buf) => { const d = imageSize(Buffer.from(buf)); return { w: d.width, h: d.height }; };

const hex = (c, def) => (/^#[0-9a-f]{6}$/i.test(String(c || "")) ? c : def);
const lum = (c) => {
  const n = parseInt(c.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const textoSobre = (c) => (lum(c) > 0.35 ? "#0b0b14" : "#ffffff");

/** Ubica una imagen dentro de una caja respetando su proporción (contain). */
const caja = (img, { x, y, w, h, alinear = "centro", abajo = false }) => {
  const k = Math.min(w / img.w, h / img.h);
  const iw = img.w * k;
  const ih = img.h * k;
  const ix = alinear === "izq" ? x : alinear === "der" ? x + w - iw : x + (w - iw) / 2;
  const iy = abajo ? y + h - ih : y + (h - ih) / 2;
  return { x: ix, y: iy, w: iw, h: ih };
};

const imgTag = (asset, r, extra = "") =>
  `<image href="${dataUri(asset.buffer, asset.mime)}" x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" preserveAspectRatio="none"${extra}/>`;

const textoSvg = (lineas, { k, size, x, y, color, anchor = "middle", sombra = true, espaciado = 0, interlineado = 0.95 }) => {
  const f = FONTS[k];
  const lh = size * interlineado;
  return lineas.map((l, i) =>
    `<text x="${x}" y="${(y + i * lh).toFixed(1)}" font-family="${f.family}" font-weight="${f.weight}" font-size="${size}" fill="${color}" text-anchor="${anchor}" letter-spacing="${espaciado}"${sombra ? ' filter="url(#sombra)"' : ""}>${esc(l)}</text>`
  ).join("");
};

/**
 * Arma el SVG de la pieza.
 * plan: { plantilla, formato, fuente, acento, texto, tono, titulo, fecha, lugar, bajada, cta }
 * assets: { fondo, artistas[], logosArriba[], logosAbajo[], tixpays } cada uno { buffer, mime, w, h, placa? }
 */
export const componerSvg = (plan, assets) => {
  const F = FORMATOS[plan.formato] || FORMATOS.post;
  const { w: W, h: H } = F;
  const M = 64;
  const acento = hex(plan.acento, "#b4d819");
  const tono = hex(plan.tono, "#030c49");
  const colorTitulo = hex(plan.texto, "#ffffff");
  const k = plan.fuente === "bricolage" ? "bricolage" : "anton";
  const partes = [];

  // 1. Fondo
  if (assets.fondo) {
    const anclaY = plan.plantilla === "foto" ? "xMidYMin" : "xMidYMid";
    partes.push(`<image href="${dataUri(assets.fondo.buffer, assets.fondo.mime)}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="${anclaY} slice"/>`);
  } else {
    partes.push(`<rect width="${W}" height="${H}" fill="${tono}"/>`);
  }
  // 2. Degradés para que se lea todo
  partes.push(`<rect width="${W}" height="${H * 0.42}" fill="url(#arriba)"/>`);
  partes.push(`<rect y="${H * 0.45}" width="${W}" height="${H * 0.55}" fill="url(#abajo)"/>`);

  const footerY = H - F.bottom - F.footer;
  let y = F.top;

  // 3. Logos arriba (productora, evento)
  const arriba = assets.logosArriba || [];
  if (arriba.length) {
    const alto = plan.formato === "historia" ? 120 : 100;
    const gap = 36;
    const anchoMax = Math.min(380, (W - 2 * M - gap * (arriba.length - 1)) / arriba.length);
    const rects = arriba.map((l) => caja(l, { x: 0, y, w: anchoMax, h: alto }));
    const total = rects.reduce((s, r) => s + r.w, 0) + gap * (rects.length - 1);
    let x = (W - total) / 2;
    rects.forEach((r, i) => {
      const rr = { ...r, x };
      if (arriba[i].placa) partes.push(`<rect x="${rr.x - 16}" y="${rr.y - 12}" width="${rr.w + 32}" height="${rr.h + 24}" rx="18" fill="#ffffff" opacity="0.92"/>`);
      partes.push(imgTag(arriba[i], rr));
      x += r.w + gap;
    });
    y += alto + 34;
  }

  // 4. Título (y fecha) arriba; en la plantilla de texto, centrado en el espacio libre
  const titulo = (Array.isArray(plan.titulo) ? plan.titulo : partir(plan.titulo, 2)).map((l) => (FONTS[k].upper ? String(l).toUpperCase() : String(l))).filter(Boolean).slice(0, 3);
  const maxTitulo = plan.plantilla === "texto" ? 210 : plan.formato === "historia" ? 190 : 168;
  const sizeT = ajustar(titulo, k, W - 2 * M, maxTitulo, 56);
  const lh = sizeT * (k === "anton" ? 1.0 : 0.98);
  if (plan.plantilla === "texto") {
    const bl = plan.bajada ? partir(plan.bajada, 2) : [];
    const bs = bl.length ? ajustar(bl, "texto", W - 2 * M - 40, 56, 28) : 0;
    const bloque = lh * titulo.length + (bl.length ? bs * 1.2 * bl.length + 30 : 0);
    y = Math.max(y, y + (footerY - 40 - y - bloque) / 2);
  }
  const yTituloTop = y;
  y += sizeT * 0.86;
  // El título se dibuja después de los artistas, así queda por encima de ellos.
  const capaTitulo = textoSvg(titulo, { k, size: sizeT, x: W / 2, y, color: colorTitulo, interlineado: lh / sizeT });
  y += lh * (titulo.length - 1) + sizeT * 0.22;

  if (plan.bajada && plan.plantilla === "texto") {
    const lineas = partir(plan.bajada, 2);
    const s = ajustar(lineas, "texto", W - 2 * M - 40, 56, 28);
    y += s * 0.9;
    partes.push(textoSvg(lineas, { k: "texto", size: s, x: W / 2, y, color: "#ffffff", interlineado: 1.2 }));
    y += s * 1.2 * (lineas.length - 1) + s * 0.5;
  }

  // Pastilla de fecha
  let pastilla = "";
  if (plan.fecha) {
    const f = String(plan.fecha).toUpperCase();
    const s = plan.formato === "historia" ? 50 : 44;
    const tw = medir(f, "bricolage", s);
    const pw = tw + 56;
    const ph = s * 1.55;
    pastilla = (py) => `<rect x="${(W - pw) / 2}" y="${py}" width="${pw}" height="${ph}" rx="${ph / 2}" fill="${acento}"/>` +
      `<text x="${W / 2}" y="${py + ph * 0.68}" font-family="Bricolage" font-weight="800" font-size="${s}" fill="${textoSobre(acento)}" text-anchor="middle">${esc(f)}</text>`;
    pastilla.alto = ph;
  }

  // 5. Artistas
  const artistas = assets.artistas || [];
  const lugarSize = plan.formato === "historia" ? 40 : 36;
  const reservaAbajo = (pastilla ? pastilla.alto + 16 : 0) + (plan.lugar ? lugarSize * 1.5 : 0) + 24;
  // Los artistas arrancan a la altura de la última línea del título (el título les pasa por delante).
  const topArtistas = Math.min(y + 10, yTituloTop + lh * Math.max(1, titulo.length - 0.6));
  if (plan.plantilla === "protagonista" && artistas[0]) {
    const top = topArtistas;
    const alto = footerY - top + 8;
    const r = caja(artistas[0], { x: M / 2, y: top, w: W - M, h: alto, abajo: true });
    partes.push(imgTag(artistas[0], r, ' filter="url(#contorno)"'));
  } else if (plan.plantilla === "lineup" && artistas.length) {
    const n = Math.min(artistas.length, 4);
    const top = topArtistas;
    const alto = footerY - top + 8;
    // el principal al medio y más grande; el resto a los costados, un poco más chicos y detrás
    const orden = [];
    const lados = artistas.slice(1, n);
    lados.forEach((a, i) => orden.push({ a, i }));
    const anchoLado = (W - M) / Math.max(2, n - 0.6);
    orden.forEach(({ a, i }) => {
      const izq = i % 2 === 0;
      const paso = Math.floor(i / 2);
      const cx = izq ? W * (0.22 - paso * 0.13) : W * (0.78 + paso * 0.13);
      const r = caja(a, { x: cx - anchoLado / 2, y: top + alto * 0.12, w: anchoLado, h: alto * 0.88, abajo: true });
      partes.push(imgTag(a, r, ' filter="url(#contorno)" opacity="0.96"'));
    });
    const r0 = caja(artistas[0], { x: W * 0.18, y: top, w: W * 0.64, h: alto, abajo: true });
    partes.push(imgTag(artistas[0], r0, ' filter="url(#contorno)"'));
  }

  partes.push(capaTitulo);

  // 6. Fecha y lugar, abajo, sobre los artistas
  let yInfo = footerY - reservaAbajo + 8;
  if (plan.plantilla === "texto" || plan.plantilla === "foto") yInfo = Math.max(y + 30, footerY - reservaAbajo);
  if (pastilla) { partes.push(pastilla(yInfo)); yInfo += pastilla.alto + 16; }
  if (plan.lugar) {
    const s = ajustar([plan.lugar], "texto", W - 2 * M, lugarSize, 22);
    partes.push(textoSvg([plan.lugar], { k: "texto", size: s, x: W / 2, y: yInfo + s * 0.95, color: "#ffffff" }));
  }

  // 7. Franja de abajo: "Entradas en" + TixPays, y los demás logos
  const fy = footerY;
  partes.push(`<rect x="0" y="${fy}" width="${W}" height="${F.footer + F.bottom}" fill="${tono}" opacity="0.88"/>`);
  partes.push(`<rect x="0" y="${fy}" width="${W}" height="5" fill="${acento}"/>`);
  const abajo = assets.logosAbajo || [];
  const ctaS = 24;
  const altoLogo = F.footer - 92;
  const cy = fy + 50 + altoLogo / 2;
  const cta = String(plan.cta || "Entradas en").toUpperCase();
  const ctaW = medir(cta, "texto", ctaS);
  let x = M;
  partes.push(`<text x="${x}" y="${fy + 40}" font-family="Bricolage" font-weight="700" font-size="${ctaS}" fill="${acento}" letter-spacing="3">${esc(cta)}</text>`);
  if (assets.tixpays) {
    const r = caja(assets.tixpays, { x, y: cy - altoLogo / 2, w: 330, h: altoLogo, alinear: "izq" });
    partes.push(imgTag(assets.tixpays, r));
    x = Math.max(x + ctaW, r.x + r.w) + 40;
  } else {
    partes.push(`<text x="${x}" y="${cy + 22}" font-family="Bricolage" font-weight="800" font-size="64" fill="#ffffff">TixPays</text>`);
    x += 320;
  }
  if (abajo.length) {
    const libre = W - M - x;
    const gap = 30;
    const each = Math.min(220, (libre - gap * (abajo.length - 1)) / abajo.length);
    const rects = abajo.map((l) => caja(l, { x: 0, y: cy - altoLogo / 2, w: each, h: altoLogo }));
    const total = rects.reduce((s, r) => s + r.w, 0) + gap * (rects.length - 1);
    let lx = W - M - total;
    rects.forEach((r, i) => {
      const rr = { ...r, x: lx };
      if (abajo[i].placa) partes.push(`<rect x="${rr.x - 12}" y="${rr.y - 10}" width="${rr.w + 24}" height="${rr.h + 20}" rx="14" fill="#ffffff" opacity="0.92"/>`);
      partes.push(imgTag(abajo[i], rr));
      lx += r.w + gap;
    });
  }

  const defs = `<defs>
    <linearGradient id="arriba" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${tono}" stop-opacity="0.85"/><stop offset="1" stop-color="${tono}" stop-opacity="0"/></linearGradient>
    <linearGradient id="abajo" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${tono}" stop-opacity="0"/><stop offset="0.7" stop-color="${tono}" stop-opacity="0.7"/><stop offset="1" stop-color="${tono}" stop-opacity="0.95"/></linearGradient>
    <filter id="sombra" x="-10%" y="-20%" width="120%" height="140%"><feDropShadow dx="0" dy="6" stdDeviation="10" flood-color="#000" flood-opacity="0.55"/></filter>
    <filter id="contorno" x="-10%" y="-10%" width="120%" height="120%"><feDropShadow dx="0" dy="0" stdDeviation="14" flood-color="${acento}" flood-opacity="0.45"/></filter>
  </defs>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${defs}${partes.join("")}</svg>`;
};

export const renderSvg = async (svg, ancho = 1080) => {
  const { Resvg } = await import("@resvg/resvg-js");
  const r = new Resvg(svg, {
    fitTo: { mode: "width", value: ancho },
    font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: "Bricolage" },
  });
  return Buffer.from(r.render().asPng());
};

/** Fondo al tamaño justo (cubre el formato) y en JPEG, para que pese poco. */
export const prepararFondo = async (buffer, formato = "post") => {
  const sharp = (await import("sharp")).default;
  const F = FORMATOS[formato] || FORMATOS.post;
  const out = await sharp(Buffer.from(buffer)).rotate().resize({ width: F.w, height: F.h, fit: "cover", position: "attention" }).jpeg({ quality: 86 }).toBuffer();
  return { buffer: out, mime: "image/jpeg", w: F.w, h: F.h };
};

/** Arma la pieza y la devuelve en JPEG de alta calidad (pesa ~10 veces menos que el PNG). */
export const componer = async (plan, assets) => {
  const png = await renderSvg(componerSvg(plan, assets));
  const sharp = (await import("sharp")).default;
  return sharp(png).jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer();
};

/** ¿La imagen tiene transparencia? (para saber si una foto ya es un recorte). */
export const tieneAlfa = (buf, mime) => {
  if (mime !== "image/png") return false;
  const b = Buffer.from(buf);
  return b.length > 25 && (b[25] === 6 || b[25] === 4); // color type RGBA o gris+alfa
};
