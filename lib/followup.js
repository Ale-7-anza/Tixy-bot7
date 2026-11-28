// Seguimiento de compras sin terminar por WhatsApp.
// Lee TixPays (solo lectura) y guarda en la base del bot a quién se le escribió, para no repetir.
//
// Modo (FOLLOWUP_MODE):
//   off      → no hace nada (default)
//   preview  → no envía; manda a Telegram la lista de a quién le escribiría
//   on       → envía las plantillas de WhatsApp aprobadas por Meta
import { getTixpaysDb, getBotDb } from "./db.js";
import { buildEventLink } from "./format.js";
import { sendWhatsAppTemplate } from "./meta.js";
import { sendTelegram } from "./notify.js";

const HOUR = 3600 * 1000;
const MAX_PER_RUN = 40;

export const followupMode = () => (["preview", "on"].includes(process.env.FOLLOWUP_MODE) ? process.env.FOLLOWUP_MODE : "off");

const abandonedStatuses = () =>
  (process.env.FOLLOWUP_STATUSES || "pending,rejected,expired,cancelled,created")
    .split(",").map((s) => s.trim()).filter(Boolean);

// "+54 9 3827 43-8139", "3827438139", "0382715438139" → "5493827438139" (móvil argentino para WhatsApp)
export const toWhatsAppNumber = (raw, prefix = process.env.FOLLOWUP_COUNTRY_PREFIX || "549") => {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length < 10) return null;
  d = d.replace(/^0+/, "");
  if (d.startsWith("54")) d = d.slice(2);
  if (d.startsWith("9")) d = d.slice(1);
  d = d.replace(/^(\d{2,4})15(\d{6,8})$/, "$1$2"); // quita el 15 de celulares viejos
  if (d.length !== 10) return null;
  return prefix + d;
};

const firstName = (u) => String(u?.first_name || u?.name || "").trim().split(/\s+/)[0] || "";

// Etapa que corresponde según la antigüedad del intento y lo ya enviado.
export const dueStage = (ageMs, sent = {}) => {
  if (!sent.h1 && ageMs >= 1 * HOUR && ageMs < 20 * HOUR) return "h1";
  if (!sent.h24 && ageMs >= 24 * HOUR && ageMs < 30 * HOUR) return "h24";
  return null;
};

/** Candidatos: intentos sin aprobar de las últimas 30 h, sin compra aprobada posterior, evento futuro. */
export const findCandidates = async ({ getDb = getTixpaysDb, now = new Date() } = {}) => {
  const db = await getDb();
  const since = new Date(now.getTime() - 30 * HOUR);
  const until = new Date(now.getTime() - 1 * HOUR);

  const intents = await db.collection("payment_intents")
    .find(
      { status: { $in: abandonedStatuses() }, createdAt: { $gte: since, $lte: until } },
      { projection: { buyer: 1, event: 1, status: 1, createdAt: 1, items: 1 } }
    )
    .sort({ createdAt: -1 })
    .limit(500)
    .toArray();
  if (!intents.length) return [];

  // Un candidato por persona y evento (el intento más reciente).
  const byKey = new Map();
  for (const i of intents) {
    if (!i.buyer || !i.event) continue;
    const key = `${i.buyer}:${i.event}`;
    if (!byKey.has(key)) byKey.set(key, i);
  }
  const list = [...byKey.values()];
  const buyerIds = [...new Set(list.map((i) => String(i.buyer)))].map((id) => list.find((i) => String(i.buyer) === id).buyer);
  const eventIds = [...new Set(list.map((i) => String(i.event)))].map((id) => list.find((i) => String(i.event) === id).event);

  const [approved, users, events] = await Promise.all([
    db.collection("payment_intents")
      .find({ buyer: { $in: buyerIds }, event: { $in: eventIds }, status: "approved", createdAt: { $gte: since } }, { projection: { buyer: 1, event: 1 } })
      .toArray(),
    db.collection("users").find({ _id: { $in: buyerIds } }, { projection: { first_name: 1, name: 1, phone: 1 } }).toArray(),
    db.collection("events")
      .find({ _id: { $in: eventIds }, status: "published", date: { $gte: new Date(now.getTime() + 2 * HOUR) } }, { projection: { name: 1, slug: 1, date: 1, organization: 1 } })
      .toArray(),
  ]);
  const bought = new Set(approved.map((a) => `${a.buyer}:${a.event}`));
  const userMap = new Map(users.map((u) => [String(u._id), u]));
  const eventMap = new Map(events.map((e) => [String(e._id), e]));
  const orgIds = events.map((e) => e.organization).filter(Boolean);
  const orgs = orgIds.length ? await db.collection("organizations").find({ _id: { $in: orgIds } }, { projection: { name: 1, slug: 1 } }).toArray() : [];
  const orgMap = new Map(orgs.map((o) => [String(o._id), o]));

  return list.flatMap((i) => {
    const key = `${i.buyer}:${i.event}`;
    const ev = eventMap.get(String(i.event));
    const user = userMap.get(String(i.buyer));
    const phone = toWhatsAppNumber(user?.phone);
    if (bought.has(key) || !ev || !phone) return [];
    return [{
      key, phone, nombre: firstName(user), eventoId: String(ev._id), evento: ev.name,
      link: buildEventLink(ev, orgMap.get(String(ev.organization))),
      estado: i.status, createdAt: new Date(i.createdAt),
    }];
  });
};

const templateFor = (stage, promo) => {
  if (promo?.cupon) return { name: process.env.WA_TEMPLATE_PROMO || "tixpays_recordatorio_cupon", extra: [promo.cupon] };
  return {
    name: stage === "h1"
      ? process.env.WA_TEMPLATE_1H || "tixpays_recordatorio_1"
      : process.env.WA_TEMPLATE_24H || "tixpays_recordatorio_2",
    extra: [],
  };
};

export const runFollowups = async ({
  mode = followupMode(), now = new Date(), candidates = findCandidates, getDb = getBotDb,
  sendTemplate = sendWhatsAppTemplate, notify = sendTelegram,
} = {}) => {
  if (mode === "off") return { modo: "off" };
  const db = await getDb();
  const list = await candidates({ now });
  const result = { modo: mode, candidatos: list.length, enviados: 0, salteados: 0, errores: 0, detalle: [] };

  for (const c of list) {
    if (result.enviados + result.detalle.length >= MAX_PER_RUN) break;
    const [state, optout, promo] = await Promise.all([
      db.collection("followups").findOne({ _id: c.key }),
      db.collection("optouts").findOne({ _id: c.phone }),
      db.collection("promos").findOne({ _id: c.eventoId, activo: true }),
    ]);
    if (optout) { result.salteados++; continue; }
    const stage = dueStage(now.getTime() - c.createdAt.getTime(), state?.sent || {});
    if (!stage) continue;

    const tpl = templateFor(stage, promo);
    const params = [c.nombre || "¡Hola", c.evento, c.link, ...tpl.extra];

    if (mode === "preview") {
      result.detalle.push(`${stage === "h1" ? "1 h" : "24 h"} · ${c.nombre || "(sin nombre)"} · ${c.evento}${promo?.cupon ? ` · cupón ${promo.cupon}` : ""}`);
      continue;
    }
    try {
      await sendTemplate(c.phone, tpl.name, params);
      await db.collection("followups").updateOne(
        { _id: c.key },
        { $set: { [`sent.${stage}`]: now, phone: c.phone, evento: c.evento, eventoId: c.eventoId, template: tpl.name }, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
      // Para que, si responde, el bot sepa de qué le estamos hablando.
      await db.collection("conversations").updateOne(
        { channel: "whatsapp", userId: c.phone },
        {
          $push: { messages: { $each: [
            { role: "user", content: "(La persona no escribió todavía: TixPays le mandó un recordatorio automático.)", at: now },
            { role: "assistant", content: `Recordatorio enviado: ${c.nombre ? c.nombre + ", " : ""}te quedó pendiente la compra para ${c.evento}. Link: ${c.link}${promo?.cupon ? ` · Cupón: ${promo.cupon}` : ""}`, at: now },
          ], $slice: -60 } },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true }
      );
      result.enviados++;
    } catch (err) {
      result.errores++;
      console.error("[Tixy] seguimiento:", err.message);
    }
  }

  if (mode === "preview" && result.detalle.length) {
    await notify(`👀 Vista previa de recordatorios (no se envió nada):\n${result.detalle.join("\n")}`).catch(() => {});
  }
  if (mode === "on" && (result.enviados || result.errores)) {
    await notify(`📲 Recordatorios de compra: ${result.enviados} enviados${result.errores ? `, ${result.errores} con error` : ""}.`).catch(() => {});
  }
  return result;
};

// "BAJA", "stop", "no me manden más"...
export const isOptOut = (text) => /^\s*(baja|stop|parar|no\s+(me\s+)?(manden|escriban|env[ií]en)\s+m[aá]s)\b/i.test(String(text || ""));

export const saveOptOut = async (phone, getDb = getBotDb) => {
  const db = await getDb();
  await db.collection("optouts").updateOne({ _id: phone }, { $set: { at: new Date() } }, { upsert: true });
};
