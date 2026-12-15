// Telegram de la oficina: un grupo con un tema por bot (Gerente, Tixy, Canal, Creativo, Seguimiento).
// Cada bot escribe en su tema y escucha solo lo que le escriben ahí. Si el grupo no está instalado,
// todo sigue llegando al chat privado de Ale (TELEGRAM_CHAT_ID), como antes.
import { getBotDb } from "./db.js";

export const TEMAS = [
  { bot: "gerente", nombre: "🧑‍💼 Gerente", color: 0x6fb9f0 },
  { bot: "tixy", nombre: "💬 Tixy · Atención", color: 0x8eee98 },
  { bot: "canal", nombre: "📣 Canal · Comunicación", color: 0xffd67e },
  { bot: "creativo", nombre: "💡 Creativo · Contenido", color: 0xcb86db },
  { bot: "seguimiento", nombre: "📲 Seguimiento · Recupero", color: 0xff93b2 },
];

export const tgCall = async (method, body, { token = process.env.TELEGRAM_BOT_TOKEN, fetchImpl = fetch } = {}) => {
  if (!token) throw new Error("Falta TELEGRAM_BOT_TOKEN");
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description || res.status}`);
  return json.result;
};

const CACHE_MS = 60e3;
export const getOficina = async (getDb = getBotDb) => {
  const c = globalThis.__tixyOficina;
  if (c && Date.now() - c.at < CACHE_MS) return c.value;
  let value = null;
  try { value = await (await getDb()).collection("settings").findOne({ _id: "telegram_oficina" }); } catch { value = null; }
  globalThis.__tixyOficina = { at: Date.now(), value };
  return value;
};
export const clearOficinaCache = () => { globalThis.__tixyOficina = null; };

/** A dónde escribe cada bot: su tema del grupo, o el chat privado de Ale si no hay grupo. */
export const destino = async (bot = "gerente", { getDb } = {}) => {
  const of = await getOficina(getDb);
  const thread = of?.topics?.[bot];
  if (of?.groupId && thread) return { chat_id: of.groupId, message_thread_id: thread };
  return { chat_id: process.env.TELEGRAM_CHAT_ID };
};

/** Función (method, body) que manda todo al tema del bot. */
export const tgFor = (bot, opts = {}) => async (method, body = {}) => tgCall(method, { ...(await destino(bot, opts)), ...body }, opts);

export const sendTo = (bot, opts = {}) => async (text) => {
  if (!process.env.TELEGRAM_BOT_TOKEN) return false;
  await tgFor(bot, opts)("sendMessage", { text: String(text).slice(0, 4000), disable_web_page_preview: true });
  return true;
};

/** Crea los temas en el grupo (tiene que ser un supergrupo con temas, con el bot como administrador). */
export const setupOficina = async (groupId, { getDb = getBotDb, call = tgCall } = {}) => {
  const db = await getDb();
  const prev = await db.collection("settings").findOne({ _id: "telegram_oficina" });
  const topics = { ...(prev?.groupId === String(groupId) ? prev.topics : {}) };
  for (const t of TEMAS) {
    if (topics[t.bot]) continue;
    const r = await call("createForumTopic", { chat_id: groupId, name: t.nombre, icon_color: t.color });
    topics[t.bot] = r.message_thread_id;
  }
  await db.collection("settings").updateOne(
    { _id: "telegram_oficina" },
    { $set: { groupId: String(groupId), topics, updatedAt: new Date() } },
    { upsert: true }
  );
  clearOficinaCache();
  return topics;
};

/** Qué bot atiende un mensaje del grupo, según el tema en el que se escribió. */
export const botDelTema = (oficina, threadId) => {
  if (!oficina?.topics || !threadId) return null;
  return Object.entries(oficina.topics).find(([, id]) => Number(id) === Number(threadId))?.[0] || null;
};
