// Entrenamiento de cada bot de la oficina: lo que sabe y lo que aprendió, por separado.
//   - Indicaciones (colección "notas", con campo bot): reglas cortas ("las puertas abren a las 23").
//   - Correcciones ("correcciones"): ejemplos concretos de "así no / así sí", con el porqué.
//   - Conocimiento ("conocimiento"): documentos propios del bot (preguntas frecuentes, guía de marca...).
// Cada bot recibe solo su bloque en el prompt. Las notas viejas sin campo bot son de Tixy.
import { ObjectId } from "mongodb";
import { getBotDb } from "./db.js";

export const BOTS = {
  tixy: { nombre: "Tixy", sector: "Atención al cliente", que: "Responde los DMs de Instagram", ejemplo: "Cuando pregunten por estacionamiento, decí que el lugar no tiene" },
  canal: { nombre: "Canal", sector: "Comunicación", que: "Prepara los mensajes del canal de difusión", ejemplo: "Nunca uses más de 2 emojis por mensaje" },
  creativo: { nombre: "Creativo", sector: "Contenido", que: "Ideas, guiones, captions y piezas", ejemplo: "Los reels de productoras siempre cierran con 'Escribinos por DM'" },
};
export const esBot = (b) => Object.hasOwn(BOTS, b);

const MAX_CORRECCIONES = 25;
const MAX_CONOCIMIENTO_CHARS = 14000;

const deBot = (bot) => (bot === "tixy" ? { $or: [{ bot: "tixy" }, { bot: { $exists: false } }] } : { bot });

export const listNotes = async (db, bot = "tixy") =>
  db.collection("notas").find({ activa: true, ...deBot(bot) }).sort({ createdAt: 1 }).toArray();

export const listCorrections = async (db, bot = "tixy", limit = MAX_CORRECCIONES) =>
  db.collection("correcciones").find({ activa: true, bot }).sort({ createdAt: -1 }).limit(limit).toArray();

export const listKnowledge = async (db, bot = "tixy") =>
  db.collection("conocimiento").find({ activa: true, bot }).sort({ createdAt: 1 }).toArray();

export const trainingBlock = ({ notes = [], corrections = [], knowledge = [] } = {}) => {
  const partes = [];
  if (knowledge.length) {
    let usado = 0;
    const docs = [];
    for (const k of knowledge) {
      const resto = MAX_CONOCIMIENTO_CHARS - usado;
      if (resto < 200) break;
      const txt = String(k.contenido || "").slice(0, resto);
      usado += txt.length;
      docs.push(`### ${k.titulo}\n${txt}`);
    }
    partes.push(`CONOCIMIENTO DEL EQUIPO (información confiable; usala cuando aplique):\n${docs.join("\n\n")}`);
  }
  if (notes.length) {
    partes.push(`INDICACIONES DEL EQUIPO (vigentes; aplicalas siempre, tienen prioridad sobre lo anterior cuando hablan del mismo tema):\n${notes.map((n) => `- ${n.texto}`).join("\n")}`);
  }
  if (corrections.length) {
    partes.push(`CORRECCIONES DEL EQUIPO (errores tuyos que ya te marcaron: no los repitas y seguí el criterio de la versión correcta en casos parecidos):\n${
      [...corrections].reverse().map((c, i) => [
        `${i + 1}.${c.contexto ? ` Situación: ${c.contexto}` : ""}`,
        c.mal ? `   Así NO: ${c.mal}` : null,
        `   Así SÍ: ${c.bien}`,
        c.porque ? `   Por qué: ${c.porque}` : null,
      ].filter(Boolean).join("\n")).join("\n")
    }`);
  }
  return partes.length ? `\n\n${partes.join("\n\n")}` : "";
};

/** Bloque listo para sumar al prompt del bot. */
export const loadTraining = async (db, bot) => {
  const [notes, corrections, knowledge] = await Promise.all([
    listNotes(db, bot).catch(() => []),
    listCorrections(db, bot).catch(() => []),
    listKnowledge(db, bot).catch(() => []),
  ]);
  return trainingBlock({ notes, corrections, knowledge });
};

export const loadTrainingFor = async (bot, getDb = getBotDb) => {
  try { return await loadTraining(await getDb(), bot); } catch { return ""; }
};

const str = (v, max) => String(v ?? "").trim().slice(0, max);

// extra: vigencia ({ clasificado, evento, venceAt }) cuando ya se sabe de qué evento es.
export const addNote = async (db, bot, texto, { autor = "", origen = "panel", extra = {} } = {}) => {
  const t = str(texto, 400);
  if (!t) throw new Error("Falta el texto de la indicación");
  const { insertedId } = await db.collection("notas").insertOne({ bot, texto: t, activa: true, autor, origen, createdAt: new Date(), ...extra });
  return insertedId;
};

export const addCorrection = async (db, bot, { contexto, mal, bien, porque, ref } = {}, { autor = "", origen = "panel", extra = {} } = {}) => {
  const b = str(bien, 1500);
  if (!b) throw new Error("Falta cómo tendría que haber sido");
  const { insertedId } = await db.collection("correcciones").insertOne({
    bot, contexto: str(contexto, 600), mal: str(mal, 1500), bien: b, porque: str(porque, 400),
    ...(ref ? { ref } : {}), activa: true, autor, origen, createdAt: new Date(), ...extra,
  });
  return insertedId;
};

export const saveKnowledge = async (db, bot, { id, titulo, contenido } = {}, { autor = "", extra = {} } = {}) => {
  const t = str(titulo, 120);
  const c = str(contenido, 8000);
  if (!t || !c) throw new Error("Falta el título o el contenido");
  if (id && ObjectId.isValid(id)) {
    // Al editarlo se vuelve a clasificar (puede haber cambiado de evento).
    await db.collection("conocimiento").updateOne({ _id: new ObjectId(id), bot }, { $set: { titulo: t, contenido: c, autor, updatedAt: new Date(), clasificado: false, ...extra } });
    return id;
  }
  const { insertedId } = await db.collection("conocimiento").insertOne({ bot, titulo: t, contenido: c, activa: true, autor, createdAt: new Date(), updatedAt: new Date(), ...extra });
  return insertedId;
};

const COLS = { indicacion: "notas", correccion: "correcciones", conocimiento: "conocimiento" };

/** Desactiva (no borra: queda en el historial) una indicación, corrección o documento. */
export const removeItem = async (db, tipo, id, { autor = "" } = {}) => {
  const col = COLS[tipo];
  if (!col || !ObjectId.isValid(String(id))) return false;
  const r = await db.collection(col).updateOne({ _id: new ObjectId(String(id)) }, { $set: { activa: false, removedAt: new Date(), removedBy: autor } });
  return Boolean(r.modifiedCount);
};

/** Vuelve a activar algo archivado (por ejemplo, si sigue sirviendo después del evento). Queda como general. */
export const restoreItem = async (db, tipo, id, { autor = "" } = {}) => {
  const col = COLS[tipo];
  if (!col || !ObjectId.isValid(String(id))) return false;
  const r = await db.collection(col).updateOne({ _id: new ObjectId(String(id)) }, {
    $set: { activa: true, clasificado: true, evento: null, restoredAt: new Date(), restoredBy: autor },
    $unset: { venceAt: "", archivado: "", removedAt: "", removedBy: "" },
  });
  return Boolean(r.modifiedCount);
};

/** Lo archivado porque su evento pasó (últimos 30 días), de todos los bots. */
export const archivedItems = async (db, now = new Date()) => {
  const desde = new Date(now.getTime() - 30 * 86400e3);
  const out = [];
  for (const [tipo, col] of Object.entries(COLS)) {
    for (const d of await db.collection(col).find({ archivado: true, removedAt: { $gte: desde } }).toArray()) {
      out.push({ id: String(d._id), tipo, bot: d.bot || "tixy", evento: d.evento?.nombre || "", at: d.removedAt, texto: String(tipo === "indicacion" ? d.texto : tipo === "correccion" ? d.bien : d.titulo).slice(0, 140) });
    }
  }
  return out.sort((a, b) => new Date(b.at) - new Date(a.at));
};

/** Resumen de lo que sabe un bot (para el panel y Telegram). */
export const trainingSummary = async (db, bot) => {
  const [notes, corrections, knowledge, historial] = await Promise.all([
    listNotes(db, bot), listCorrections(db, bot, 100), listKnowledge(db, bot),
    Promise.all(Object.entries(COLS).map(async ([tipo, col]) =>
      (await db.collection(col).find({ ...deBot(bot) }).sort({ createdAt: -1 }).limit(15).toArray()).map((d) => ({ tipo, d }))
    )).then((l) => l.flat().sort((a, b) => new Date(b.d.removedAt || b.d.createdAt) - new Date(a.d.removedAt || a.d.createdAt)).slice(0, 20)),
  ]);
  return { notes, corrections, knowledge, historial };
};
