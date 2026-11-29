// Modo "revisión cada minuto": en vez de esperar el webhook de Meta (que pide verificación
// del negocio), un cron llama a /api/poll, Tixy lee los DMs recientes por Composio y responde.
import { getBotDb, claimEvent, rememberSent, wasSentByBot } from "./db.js";
import { listConversationIndex, getConversation } from "./composio.js";
import { sendInstagramText } from "./meta.js";
import { sendBubbles } from "./format.js";
import { handleIncoming, takeoverActive, isBotEcho, FALLBACK_REPLY } from "./agent.js";

export const UNSUPPORTED_REPLY = "Por ahora solo puedo leer mensajes de texto ✍️ ¿Me lo escribís?";
const WINDOW_MS = 24 * 3600 * 1000; // Meta solo deja responder dentro de las 24 h
const MAX_REPLIES_PER_RUN = 8;
const MAX_FETCH_PER_RUN = 10;

// Solo trae los mensajes de las conversaciones que cambiaron desde la última revisión.
// Ahorra llamadas a Composio: con el bot quieto, 1 llamada por minuto.
export const listChangedConversations = async ({ db, since, index = listConversationIndex, fetchConv = getConversation }) => {
  const idx = (await index(15)).filter((c) => ts({ created_time: c.updated_time }) >= since);
  if (!idx.length) return [];
  const cached = await db.collection("convcache").find({ _id: { $in: idx.map((c) => c.id) } }).toArray();
  const seen = new Map(cached.map((c) => [c._id, c.updated_time]));
  const changed = idx.filter((c) => seen.get(c.id) !== c.updated_time).slice(0, MAX_FETCH_PER_RUN);
  const out = [];
  for (const c of changed) {
    try {
      out.push({ ...(await fetchConv(c.id)), updated_time: c.updated_time });
    } catch (err) {
      console.error("[Tixy] no pude leer la conversación:", err.message);
    }
  }
  return out;
};

const markSeen = (db, conv) =>
  conv.updated_time
    ? db.collection("convcache").updateOne({ _id: conv.id }, { $set: { updated_time: conv.updated_time, at: new Date() } }, { upsert: true })
    : null;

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
  getDb = getBotDb, list = listChangedConversations, send = sendInstagramText,
  handle = handleIncoming, claim = claimEvent, remember = rememberSent, sentByBot = wasSentByBot, now = Date.now(), bubblePauseMs = 1200,
} = {}) => {
  const ownId = String(process.env.IG_USER_ID || "");
  if (!ownId) throw new Error("Falta IG_USER_ID");
  const db = await getDb();
  const state = await getState(db);
  const since = Math.max(new Date(state.startedAt).getTime(), now - WINDOW_MS);
  const result = { revisadas: 0, respondidas: 0, pausadas: 0, errores: 0 };

  for (const conv of await list({ db, since })) {
    result.revisadas++;
    const c = classifyConversation(conv, { ownId, since, now });
    if (c.action === "skip") { await markSeen(db, conv); continue; }
    const key = { channel: "instagram", userId: c.userId };
    if (c.action === "reply" && result.respondidas >= MAX_REPLIES_PER_RUN) break;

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
      await remember(await sendBubbles(send, c.userId, reply, { pauseMs: bubblePauseMs }));
      result.respondidas++;
    } catch (err) {
      result.errores++;
      console.error(`[Tixy] poll ${c.userId}:`, err.message);
    } finally {
      await markSeen(db, conv);
    }
  }

  await db.collection("state").updateOne({ _id: "poll" }, { $set: { lastRunAt: new Date(now), lastResult: result } });
  return result;
};
