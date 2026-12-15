// Ajustes que Ale cambia desde Telegram, guardados en la base del bot.
import { getBotDb } from "./db.js";
import { listNotes as trainingNotes } from "./training.js";

// Pausa general del bot (además de BOT_ENABLED en Vercel).
export const isGloballyPaused = async (getDb = getBotDb) => {
  const db = await getDb();
  const s = await db.collection("settings").findOne({ _id: "bot" });
  return Boolean(s?.paused);
};

export const setGlobalPause = async (paused, getDb = getBotDb) => {
  const db = await getDb();
  await db.collection("settings").updateOne({ _id: "bot" }, { $set: { paused, updatedAt: new Date() } }, { upsert: true });
};

// Indicaciones del equipo que Tixy aplica en los DMs ("las puertas abren a las 23").
// (Las de todos los bots viven en training.js; esta es la lista de Tixy, para compatibilidad.)
export const listNotes = async (getDb = getBotDb, bot = "tixy") => trainingNotes(await getDb(), bot);

export const notesBlock = (notes) =>
  notes.length
    ? `\n\nINDICACIONES DEL EQUIPO (vigentes; aplicalas en tus respuestas, tienen prioridad sobre lo anterior cuando hablan del mismo tema):\n${notes.map((n) => `- ${n.texto}`).join("\n")}`
    : "";
