// Fotos y archivos que el equipo le manda al Creativo por Telegram.
// El texto de la foto dice a qué carpeta va y qué es: "SABROSO · foto", "La Fábrica · logo", "estilo".
// En un álbum, Telegram pone el texto solo en la primera foto: lo recordamos para el resto del álbum.
import { Binary } from "mongodb";
import { tgCall } from "./telegram.js";
import { addMaterial, TIPOS } from "./material.js";
import { MAX_REFS } from "./ideas.js";

const PALABRAS = {
  logo: "logo", logos: "logo", isologo: "logo",
  foto: "foto", fotos: "foto", artista: "foto", retrato: "foto",
  flyer: "flyer", flyers: "flyer", afiche: "flyer", oficial: "flyer",
  otro: "otro",
  estilo: "estilo", referencia: "estilo", referencias: "estilo", inspiracion: "estilo", "inspiración": "estilo",
};

/** "SABROSO · foto sin fondo" → { carpeta: "SABROSO", tipo: "foto", nota: "sin fondo" } */
export const parseCaption = (caption) => {
  const raw = String(caption || "").trim();
  if (!raw) return null;
  const partes = raw.split(/\s*[·|/,;:–—-]\s*|\s+(?=\b(?:logo|logos|foto|fotos|flyer|flyers|estilo|referencia)\b)/i).map((p) => p.trim()).filter(Boolean);
  let tipo = null;
  let nota = "";
  const resto = [];
  for (const p of partes) {
    const [primera, ...mas] = p.split(/\s+/);
    const t = PALABRAS[primera.toLowerCase()];
    if (!tipo && t) { tipo = t; nota = mas.join(" "); }
    else resto.push(p);
  }
  let carpeta = resto.join(" ").trim();
  // "logo TixPays": el tipo primero y la carpeta después.
  if (!carpeta && nota && tipo !== "estilo") { carpeta = nota; nota = ""; }
  if (tipo === "estilo") return { tipo, carpeta: "", nota: [carpeta, nota].filter(Boolean).join(" ") };
  return { carpeta, tipo: tipo || "foto", nota };
};

const descargar = async (fileId, { token = process.env.TELEGRAM_BOT_TOKEN, call = tgCall, fetchImpl = fetch } = {}) => {
  const f = await call("getFile", { file_id: fileId });
  const res = await fetchImpl(`https://api.telegram.org/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`No pude bajar la imagen (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
};

/** Devuelve el archivo de imagen del mensaje (la foto más grande o un documento de imagen). */
export const imagenDelMensaje = (msg) => {
  if (msg.photo?.length) return { fileId: msg.photo[msg.photo.length - 1].file_id, mime: "image/jpeg", nombre: "foto.jpg", size: msg.photo.at(-1).file_size };
  const d = msg.document;
  if (d && /^image\/(jpeg|png|webp)$/.test(d.mime_type || "")) return { fileId: d.file_id, mime: d.mime_type, nombre: d.file_name || "imagen", size: d.file_size };
  return null;
};

const guardarUna = async (db, img, info, { autor, descargarImpl }) => {
  const data = await descargarImpl(img.fileId);
  if (info.tipo === "estilo") {
    const col = db.collection("ideas_referencias");
    if ((await col.countDocuments({})) >= MAX_REFS) throw new Error(`Ya hay ${MAX_REFS} referencias de estilo. Borrá alguna en el panel para sumar otra.`);
    await col.insertOne({ nombre: img.nombre, nota: info.nota, logo: false, mime: img.mime, data: new Binary(data), autor, createdAt: new Date() });
    return;
  }
  await addMaterial(db, { carpeta: info.carpeta, tipo: info.tipo, nota: info.nota, nombre: img.nombre, mime: img.mime, data }, { autor, origen: "telegram" });
};

const destinoTexto = (info, n = 1) => info.tipo === "estilo"
  ? `${n > 1 ? `${n} referencias` : "la referencia"} de estilo${info.nota ? ` (${info.nota})` : ""}. ${n > 1 ? "Las" : "La"} voy a tener en cuenta en las próximas piezas`
  : `${n > 1 ? `${n} imágenes` : "Guardado"} en "${info.carpeta}" como ${TIPOS[info.tipo].toLowerCase()}${info.nota ? ` (${info.nota})` : ""}`;

/** Guarda la imagen en el material (o en las referencias de estilo) y devuelve la respuesta para Telegram (o null). */
export const guardarImagenTelegram = async (db, msg, { autor = "", descargarImpl = descargar } = {}) => {
  const img = imagenDelMensaje(msg);
  if (!img) return null;
  if (img.size && img.size > 3.5 * 1024 * 1024) return "Esa imagen pesa más de 3,5 MB. Mandala como foto (no como archivo) así Telegram la comprime, o subila desde el panel.";
  const grupos = db.collection("tg_albumes");
  const album = msg.media_group_id ? String(msg.media_group_id) : null;
  const info = parseCaption(msg.caption);
  const valido = info && (info.tipo === "estilo" || info.carpeta);

  if (album) {
    const g = await grupos.findOne({ _id: album });
    if (!msg.caption) {
      if (g?.info) { await guardarUna(db, img, g.info, { autor, descargarImpl }); return null; }
      // Todavía no llegó la foto con el texto: la dejamos esperando.
      await grupos.updateOne({ _id: album }, { $push: { pendientes: img }, $set: { at: new Date() } }, { upsert: true });
      return null;
    }
    if (!valido) return 'No sé dónde guardar este álbum 🙏 Reenvialo con el texto de a qué carpeta va y qué es, por ejemplo "SABROSO · foto", "La Fábrica Disco · logo" o "estilo".';
    await grupos.updateOne({ _id: album }, { $set: { info, at: new Date() } }, { upsert: true });
    const pendientes = g?.pendientes || [];
    for (const p of [img, ...pendientes]) await guardarUna(db, p, info, { autor, descargarImpl });
    await grupos.updateOne({ _id: album }, { $set: { pendientes: [] } });
    return `${destinoTexto(info, 1 + pendientes.length)} ✅ Si el álbum tiene más fotos, las sumo a la misma carpeta.`;
  }

  if (!valido) return 'No sé dónde guardarla 🙏 Reenviala con el texto de a qué carpeta va y qué es, por ejemplo "SABROSO · foto", "La Fábrica Disco · logo" o "estilo" si es una referencia de diseño.';
  await guardarUna(db, img, info, { autor, descargarImpl });
  return `${destinoTexto(info)} ✅`;
};
