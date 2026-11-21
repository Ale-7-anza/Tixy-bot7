// Modo "revisión cada minuto": en vez de esperar el webhook de Meta (que pide verificación
// del negocio), un cron llama a /api/poll, Tixy lee los DMs recientes por Composio y responde.
import { getBotDb, claimEvent, rememberSent, wasSentByBot } from "./db.js";
import { listRecentConversations } from "./composio.js";
import { sendInstagramText } from "./meta.js";
import { handleIncoming, takeoverActive, isBotEcho, FALLBACK_REPLY } from "./agent.js";

export const UNSUPPORTED_REPLY = "Por ahora solo puedo leer mensajes de texto ✍️ ¿Me lo escribís?";
const WINDOW_MS = 24 * 3600 * 1000; // Meta solo deja responder dentro de las 24 h
const MAX_REPLIES_PER_RUN = 8;

const ts = (m) => new Date(String(m.created_time || "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2")).getTime();

/**
 * Decide qué hacer con una conversación. Devuelve:
 *  { action: "reply", userId, username, text, newestMid, unsupported }
 *  { action: "human", userId, mid }   → alguien del equipo respondió a mano
 *  { action: "skip" }
 */
export const classifyConversation = (conv, { ownId, since, now = Date.now() }) => {
  const msgs = [...(conv.messages?.data || [])].sort((a, b) => ts(b) - ts(a));
  if (!msgs.length) return { action: "skip" };
  const other = (conv.participants?.data || []).find((p) => String(p.id) !== ownId);
  if (!other) return { action: "skip" };
  const newest = msgs[0];
  if (ts(newest) < since) return { action: "skip" };

  if (String(newest.from?.id) === ownId) {
    return { action: "own", userId: String(other.id), mid: newest.id, text: newest.message || "" };
  }
  if (now - ts(newest) > WINDOW_MS) return { action: "skip" };

  const pending = [];
  for (const m of msgs) {
    if (String(m.from?.id) === ownId) break;
    if (ts(m) >= since) pending.push(m);
  }
  const texts = pending.reverse().map((m) => (m.message || "").trim()).filter(Boolean);
  return {
    action: "reply", userId: String(other.id), username: other.username || "",
    newestMid: newest.id, text: texts.join("\n"), unsupported: texts.length === 0,
  };
};

const getState = async (db) => {
  const state = await db.collection("state").findOne({ _id: "poll" });
  if (state) return state;
  // Primera corrida: arranca desde ahora para no contestar mensajes viejos.
  const fresh = { _id: "poll", startedAt: new Date() };
  await db.collection("state").updateOne({ _id: "poll" }, { $setOnInsert: fresh }, { upsert: true });
  return (await db.collection("state").findOne({ _id: "poll" })) || fresh;
};

export const runPoll = async ({
  getDb = getBotDb, list = listRecentConversations, send = sendInstagramText,
  handle = handleIncoming, claim = claimEvent, remember = rememberSent, sentByBot = wasSentByBot, now = Date.now(),
} = {}) => {
  const ownId = String(process.env.IG_USER_ID || "");
  if (!ownId) throw new Error("Falta IG_USER_ID");
  const db = await getDb();
  const state = await getState(db);
  const since = Math.max(new Date(state.startedAt).getTime(), now - WINDOW_MS);
  const result = { revisadas: 0, respondidas: 0, pausadas: 0, errores: 0 };

  for (const conv of await list()) {
    result.revisadas++;
    const c = classifyConversation(conv, { ownId, since, now });
    if (c.action === "skip") continue;
    const key = { channel: "instagram", userId: c.userId };

    try {
      if (c.action === "own") {
        const convo = await db.collection("conversations").findOne(key);
        if (convo?.lastHumanMid === c.mid) continue;
        if ((await sentByBot(c.mid)) || isBotEcho(c.text, convo, [UNSUPPORTED_REPLY, FALLBACK_REPLY])) continue;
        await db.collection("conversations").updateOne(
          key,
          { $set: { humanTakeover: true, takeoverAt: new Date(now), takeoverReason: "Respuesta manual del equipo", lastHumanMid: c.mid } },
          { upsert: true }
        );
        result.pausadas++;
        continue;
      }

      if (result.respondidas >= MAX_REPLIES_PER_RUN) break;
      if (!(await claim(c.newestMid))) continue; // ya respondido en una corrida anterior

      let reply;
      if (c.unsupported) {
        const convo = await db.collection("conversations").findOne(key);
        reply = takeoverActive(convo, now) ? null : UNSUPPORTED_REPLY;
      } else {
        try {
          reply = await handle({ channel: "instagram", userId: c.userId, text: c.text, profileName: c.username });
        } catch (err) {
          console.error("[Tixy] error generando respuesta:", err.message);
          reply = FALLBACK_REPLY;
        }
      }
      if (!reply) continue;
      await remember(await send(c.userId, reply));
      result.respondidas++;
    } catch (err) {
      result.errores++;
      console.error(`[Tixy] poll ${c.userId}:`, err.message);
    }
  }

  await db.collection("state").updateOne({ _id: "poll" }, { $set: { lastRunAt: new Date(now), lastResult: result } });
  return result;
};
