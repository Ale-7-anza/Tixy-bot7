// Modo "revisión cada minuto": en vez de esperar el webhook de Meta (que pide verificación
// del negocio), un cron llama a /api/poll, Tixy lee los DMs recientes por Composio y responde.
import { getBotDb, claimEvent, rememberSent, wasSentByBot } from "./db.js";
import { listConversationIndex, getConversation } from "./composio.js";
import { sendInstagramText } from "./meta.js";
import { sendBubbles } from "./format.js";
import { sendTelegram } from "./notify.js";
import { handleIncoming, takeoverActive, isBotEcho, FALLBACK_REPLY } from "./agent.js";

export const UNSUPPORTED_REPLY = "Por acá no podemos escuchar audios ni ver fotos, ¿nos lo escribís así te ayudamos más rápido? 🙏";

// Mensajes automáticos de la cuenta (bienvenida a seguidores nuevos, respuestas con botones):
// llegan como plantilla. No son una respuesta del equipo ni una charla nueva.
const PLANTILLAS = ["generic_template", "template", "button_template", "media_template", "quick_replies"];
export const esAutomatico = (m) =>
  (m.attachments?.data || []).some((a) => a && PLANTILLAS.some((k) => k in a)) || Boolean(m.quick_replies?.length);
// Textos de los botones de esos mensajes (si el seguidor toca uno, Instagram lo manda como mensaje suyo).
const botonesDe = (m) =>
  (m.attachments?.data || []).flatMap((a) => [
    ...(a.generic_template?.cta || []), ...(a.generic_template?.buttons || []), ...(a.template?.buttons || []), ...(a.quick_replies || []),
  ]).map((b) => norm(b?.title)).filter(Boolean);
const norm = (t) => String(t || "").replace(/\s+/g, " ").trim().toLowerCase();

// Qué tipo de mensaje es (Instagram manda las menciones en historias como un DM vacío).
export const messageKind = (m) => {
  if (esAutomatico(m)) return "auto";
  const text = String(m.message || "").trim();
  if (m.story?.mention) return text ? "text" : "mention";
  if (m.story?.reply_to) return text ? "story_reply" : "ignore";
  if (text) return "text";
  if (m.is_unsupported) return "ignore";
  if (m.attachments?.data?.length || m.shares?.data?.length) return "media";
  return "ignore";
};
const WINDOW_MS = 24 * 3600 * 1000; // Meta solo deja responder dentro de las 24 h
const MAX_REPLIES_PER_RUN = 8;
const MAX_FETCH_PER_RUN = 10;
// Freno de seguridad: si el bot ya mandó esto en los últimos 10 minutos en un chat, se pausa y avisa.
const MAX_BOT_REPLIES_10MIN = 4;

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
// Un mensaje es nuestro si coincide el id, el usuario de la cuenta o si lo mandó el bot.
// (Según la conexión, la API puede devolver otro id para la misma cuenta: no alcanza con el id.)
export const ownMatcher = ({ ownId, ownUsername = process.env.IG_USERNAME || "tixpays", botMids = new Set() }) => {
  const user = String(ownUsername || "").toLowerCase().replace(/^@/, "");
  return (p) => Boolean(p) && (
    String(p.id ?? "") === ownId ||
    (user && String(p.username || "").toLowerCase() === user) ||
    (p.mid && botMids.has(p.mid))
  );
};

export const classifyConversation = (conv, { ownId, since, now = Date.now(), ownUsername, botMids, botConvo }) => {
  const isOwn = ownMatcher({ ownId, ownUsername, botMids });
  // Último respaldo: el texto coincide con algo que respondió el bot en ese chat.
  const mine = (m) => isOwn({ ...(m.from || {}), mid: m.id }) || (botConvo && isBotEcho(m.message, botConvo, [UNSUPPORTED_REPLY, FALLBACK_REPLY]));
  const msgs = [...(conv.messages?.data || [])].sort((a, b) => ts(b) - ts(a));
  if (!msgs.length) return { action: "skip" };
  const other = (conv.participants?.data || []).find((p) => !isOwn(p));
  if (!other) return { action: "skip" };
  const newest = msgs[0];
  if (ts(newest) < since) return { action: "skip" };

  if (mine(newest)) {
    // Una historia nuestra que menciona a alguien o algo vacío no es una respuesta del equipo.
    // El mensaje automático de bienvenida (o con botones) tampoco: Tixy sigue atento a ese chat.
    if (["mention", "ignore", "auto"].includes(messageKind(newest))) return { action: "skip", auto: messageKind(newest) === "auto" ? newest.id : undefined };
    return { action: "own", userId: String(other.id), mid: newest.id, text: newest.message || "" };
  }
  if (now - ts(newest) > WINDOW_MS) return { action: "skip" };

  const pending = [];
  let ultimoNuestro = null;
  for (const m of msgs) {
    if (mine(m)) { ultimoNuestro = m; break; }
    if (ts(m) >= since) pending.push(m);
  }
  // Si el seguidor solo tocó un botón del mensaje automático, la respuesta la da la automatización.
  const botones = new Set(ultimoNuestro && esAutomatico(ultimoNuestro) ? botonesDe(ultimoNuestro) : []);
  if (botones.size) {
    for (let i = pending.length - 1; i >= 0; i--) if (botones.has(norm(pending[i].message))) pending.splice(i, 1);
    if (!pending.length) return { action: "skip" };
  }
  pending.reverse();
  const kinds = pending.map(messageKind);
  const texts = pending
    .map((m, i) => {
      const t = String(m.message || "").trim();
      if (kinds[i] === "story_reply") return `(Respondió a una historia de TixPays) ${t}`;
      return kinds[i] === "text" ? t : "";
    })
    .filter(Boolean);
  const base = { userId: String(other.id), username: other.username || "", newestMid: newest.id };

  // Solo nos mencionaron en una historia (o mandaron algo sin contenido): no se responde.
  if (!texts.length && !kinds.includes("media")) {
    return { ...base, action: kinds.includes("mention") ? "mention" : "skip" };
  }
  return { ...base, action: "reply", text: texts.join("\n"), unsupported: texts.length === 0 };
};

// Versiones anteriores tomaban la bienvenida automática como "respuesta manual del equipo":
// pausaban a Tixy en ese chat y lo mostraban como conversación nueva en el panel.
const MOTIVO_MANUAL = "Respuesta manual del equipo";
const deshacerPausaAutomatica = async (db, mid) => {
  const col = db.collection("conversations");
  const c = await col.findOne({ channel: "instagram", lastHumanMid: mid });
  if (!c || c.takeoverReason !== MOTIVO_MANUAL) return;
  if (!(c.messages || []).length) await col.deleteOne({ _id: c._id });
  else await col.updateOne({ _id: c._id }, { $set: { humanTakeover: false }, $unset: { lastHumanMid: "", takeoverReason: "" } });
};

// Limpieza única: chats vacíos que quedaron creados solo por esa pausa (ya vencida).
export const limpiarPausasAutomaticas = async (db, now = Date.now()) => {
  const hecho = await db.collection("state").findOne({ _id: "limpieza_bienvenida" });
  if (hecho) return 0;
  const vencidas = new Date(now - 12 * 3600e3);
  const r = await db.collection("conversations").deleteMany({
    channel: "instagram", takeoverReason: MOTIVO_MANUAL, takeoverAt: { $lt: vencidas },
    $or: [{ messages: { $exists: false } }, { messages: { $size: 0 } }],
  });
  await db.collection("state").updateOne({ _id: "limpieza_bienvenida" }, { $set: { at: new Date(now), borradas: r.deletedCount || 0 } }, { upsert: true });
  return r.deletedCount || 0;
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
  notifyLoop = (t) => sendTelegram(t, { bot: "tixy" }),
} = {}) => {
  const ownId = String(process.env.IG_USER_ID || "");
  if (!ownId) throw new Error("Falta IG_USER_ID");
  const db = await getDb();
  const state = await getState(db);
  const since = Math.max(new Date(state.startedAt).getTime(), now - WINDOW_MS);
  const result = { revisadas: 0, respondidas: 0, pausadas: 0, errores: 0 };
  await limpiarPausasAutomaticas(db, now).catch((err) => console.error("[Tixy] limpieza:", err.message));

  for (const conv of await list({ db, since })) {
    result.revisadas++;
    const ids = (conv.messages?.data || []).map((m) => m.id).filter(Boolean);
    const botMids = new Set(ids.length ? (await db.collection("sent").find({ mid: { $in: ids } }).toArray()).map((d) => d.mid) : []);
    const peopleIds = (conv.participants?.data || []).map((p) => String(p.id));
    const botConvo = peopleIds.length
      ? await db.collection("conversations").findOne({ channel: "instagram", userId: { $in: peopleIds } })
      : null;
    const c = classifyConversation(conv, { ownId, since, now, botMids, botConvo });
    if (c.action === "skip") {
      if (c.auto) await deshacerPausaAutomatica(db, c.auto);
      await markSeen(db, conv);
      continue;
    }
    if (c.action === "mention") {
      // Queda registrada para el resumen de comentarios y menciones; no se responde.
      await db.collection("mentions").updateOne(
        { _id: c.newestMid },
        { $setOnInsert: { channel: "instagram", userId: c.userId, username: c.username, at: new Date(now) } },
        { upsert: true }
      ).catch(() => {});
      result.menciones = (result.menciones || 0) + 1;
      await markSeen(db, conv);
      continue;
    }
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

      const prev = await db.collection("conversations").findOne(key);
      const recentBot = (prev?.messages || []).filter((m) => m.role === "assistant" && new Date(m.at).getTime() > now - 10 * 60e3).length;
      if (recentBot >= MAX_BOT_REPLIES_10MIN) {
        await db.collection("conversations").updateOne(key, {
          $set: { humanTakeover: true, takeoverAt: new Date(now), takeoverReason: "Freno: demasiadas respuestas seguidas" },
        }, { upsert: true });
        await notifyLoop(`⚠️ Tixy frenó solo en un chat de Instagram (${c.username || c.userId}): iba a responder demasiadas veces seguidas. Quedó en pausa 12 h; revisalo.`).catch(() => {});
        result.pausadas++;
        continue;
      }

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
