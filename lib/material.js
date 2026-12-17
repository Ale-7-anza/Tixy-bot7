// Material gráfico del Creativo: carpetas con lo real que va en las piezas (fotos de artistas, logos,
// flyers oficiales). Antes de generar una pieza, el Creativo revisa qué necesita y, si falta algo
// (la foto de un artista, el logo de la productora), lo pide en vez de inventarlo.
import { ObjectId, Binary } from "mongodb";
import { callClaudeDefault } from "./agent.js";
import { tieneAlfa } from "./flyer.js";

export const TIPOS = {
  foto: "Foto",
  logo: "Logo",
  flyer: "Flyer oficial",
  otro: "Otro",
};
export const MAX_MATERIAL = 120;
export const MIMES = ["image/jpeg", "image/png", "image/webp"];
export const CARPETA_MARCA = "TixPays";

const str = (v, max) => String(v ?? "").trim().slice(0, max);
export const slugCarpeta = (s) => str(s, 80).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const bytes = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d?.buffer ?? d));

export class MaterialFaltante extends Error {
  constructor(faltan) {
    super(`Falta material: ${faltan.join("; ")}`);
    this.faltan = faltan;
  }
}

export const addMaterial = async (db, { carpeta, tipo = "foto", nota = "", nombre = "", mime, data }, { autor = "", origen = "panel" } = {}) => {
  const c = str(carpeta, 80);
  if (!c) throw new Error("Falta el nombre de la carpeta");
  if (!MIMES.includes(mime)) throw new Error("Tiene que ser una imagen JPG, PNG o WEBP");
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ""), "base64");
  if (!buf.length || buf.length > 3.5 * 1024 * 1024) throw new Error("La imagen tiene que pesar menos de 3,5 MB");
  if ((await db.collection("material").countDocuments({})) >= MAX_MATERIAL) throw new Error(`Hay un máximo de ${MAX_MATERIAL} imágenes. Borrá las de eventos viejos para sumar nuevas.`);
  const { insertedId } = await db.collection("material").insertOne({
    carpeta: slugCarpeta(c), carpetaNombre: c, tipo: TIPOS[tipo] ? tipo : "otro", nota: str(nota, 160), nombre: str(nombre, 120),
    mime, data: new Binary(buf), sinFondo: tieneAlfa(buf, mime), autor, origen, createdAt: new Date(),
  });
  return insertedId;
};

export const listMaterial = (db, { withData = false, carpeta } = {}) =>
  db.collection("material")
    .find(carpeta ? { carpeta: slugCarpeta(carpeta) } : {}, withData ? {} : { projection: { data: 0 } })
    .sort({ carpeta: 1, createdAt: 1 })
    .toArray();

export const listCarpetas = async (db) => {
  const items = await listMaterial(db);
  const map = new Map();
  for (const m of items) {
    const c = map.get(m.carpeta) || { id: m.carpeta, nombre: m.carpetaNombre, items: [], tipos: {} };
    c.items.push(m);
    c.tipos[m.tipo] = (c.tipos[m.tipo] || 0) + 1;
    map.set(m.carpeta, c);
  }
  return [...map.values()].sort((a, b) => (a.id === slugCarpeta(CARPETA_MARCA) ? -1 : b.id === slugCarpeta(CARPETA_MARCA) ? 1 : a.nombre.localeCompare(b.nombre)));
};

export const updateMaterial = async (db, id, { tipo, nota, carpeta } = {}) => {
  if (!ObjectId.isValid(String(id))) return false;
  const set = {};
  if (tipo && TIPOS[tipo]) set.tipo = tipo;
  if (nota !== undefined) set.nota = str(nota, 160);
  if (carpeta) { set.carpeta = slugCarpeta(carpeta); set.carpetaNombre = str(carpeta, 80); }
  const r = await db.collection("material").updateOne({ _id: new ObjectId(String(id)) }, { $set: set });
  return Boolean(r.modifiedCount);
};

/** Cambia la imagen (por ejemplo, por la versión sin fondo). */
export const replaceMaterialData = async (db, id, { mime, data }) => {
  if (!ObjectId.isValid(String(id))) return false;
  if (!MIMES.includes(mime)) throw new Error("Tiene que ser una imagen JPG, PNG o WEBP");
  const buf = Buffer.from(String(data || ""), "base64");
  if (!buf.length || buf.length > 3.5 * 1024 * 1024) throw new Error("La imagen tiene que pesar menos de 3,5 MB");
  const r = await db.collection("material").updateOne({ _id: new ObjectId(String(id)) }, { $set: { mime, data: new Binary(buf), sinFondo: tieneAlfa(buf, mime), recortadaAt: new Date() } });
  return Boolean(r.modifiedCount);
};

export const removeMaterial = async (db, id) => {
  if (!ObjectId.isValid(String(id))) return false;
  const r = await db.collection("material").deleteOne({ _id: new ObjectId(String(id)) });
  return Boolean(r.deletedCount);
};

const PLAN_SYSTEM = `Sos el productor gráfico de TixPays. Antes de diseñar una pieza revisás qué material REAL hace falta y si está en las carpetas del equipo.
Reglas:
- Nunca se inventa a una persona real ni un logo: si la pieza muestra a un artista, hace falta una foto real suya; si muestra el logo de una productora, de un lugar o de un evento, hace falta el logo original.
- Si la idea es de un evento: hacen falta foto(s) del o los artistas principales y, si hay, el logo de la productora o del evento. Si ya hay un flyer oficial del evento, sirve como base de estilo y de material.
- Si la idea no es de un evento (por ejemplo, para productoras o un tutorial): solo hace falta la marca TixPays.
- El logo de TixPays va siempre: está en la carpeta "${CARPETA_MARCA}". Si no está, también falta.
- Algo puede no ser necesario si la pieza no lo muestra (por ejemplo, un carrusel de texto no necesita fotos). Pedí solo lo que la pieza realmente va a usar.
- No pidas cosas genéricas que no sean de una persona, marca o evento real (fondos, texturas, público): eso lo resuelve el generador.
Respondé SOLO JSON: {"usar": [ids del material a usar, máximo 6, lo más importante primero], "faltan": ["qué falta, concreto y en español, ej: 'una foto de SABROSO (mejor sin fondo)', 'el logo de La Fábrica Disco'"], "nota": "una línea sobre qué material vas a usar"}`;

/** Decide qué material usar para una idea y qué falta. */
export const planMaterial = async ({ idea, evento, material }, { callClaude = callClaudeDefault } = {}) => {
  const indice = material.length
    ? material.map((m) => `- ${m._id}: carpeta "${m.carpetaNombre}", ${TIPOS[m.tipo]}${m.nota ? ` (${m.nota})` : ""}${m.nombre ? ` [${m.nombre}]` : ""}`).join("\n")
    : "(no hay material cargado)";
  const res = await callClaude({
    model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 800, system: PLAN_SYSTEM,
    messages: [{
      role: "user",
      content: [
        `Idea: ${idea.titulo} (${idea.formato}, línea ${idea.linea}${idea.evento ? `, evento ${idea.evento}` : ""}). ${idea.objetivo}`,
        idea.pieza?.titular ? `Textos de la pieza: ${[idea.pieza.titular, idea.pieza.bajada, idea.pieza.dato].filter(Boolean).join(" / ")}` : "",
        evento ? `Datos del evento: ${JSON.stringify({ nombre: evento.nombre, productora: evento.productora, lugar: evento.lugar, fecha: evento.fecha })}` : "",
        `Material disponible:\n${indice}`,
      ].filter(Boolean).join("\n\n"),
    }],
  }, { timeoutMs: 60000 });
  const text = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const ids = new Set(material.map((m) => String(m._id)));
  return {
    usar: (Array.isArray(out.usar) ? out.usar : []).map(String).filter((id) => ids.has(id)).slice(0, 6),
    faltan: (Array.isArray(out.faltan) ? out.faltan : []).map((f) => str(f, 160)).filter(Boolean).slice(0, 6),
    nota: str(out.nota, 200),
  };
};
