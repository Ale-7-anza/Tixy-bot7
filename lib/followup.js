// Tixy seguimiento: recordatorios de carritos abandonados.
// Corre en un servidor con IP fija (scripts/followup-worker.mjs), NO en Vercel ni dentro del bot que conversa.
// Solo lee la colección de carritos; lo que anota (a quién le escribió, bajas) va a la base del bot.
//
// FOLLOWUP_MODE: off (default) · preview (avisa por Telegram a quién le escribiría, no envía) · on
import { getCartsDb, getBotDb } from "./db.js";
import { buildEventLink } from "./format.js";
import { apiGet } from "./publicapi.js";
import { sendWhatsAppTemplate } from "./meta.js";
import { sendTelegram } from "./notify.js";

const HOUR = 3600 * 1000;
const MAX_PER_RUN = 40;
const TZ = "America/Argentina/Buenos_Aires";

export const followupMode = () => (["preview", "on"].includes(process.env.FOLLOWUP_MODE) ? process.env.FOLLOWUP_MODE : "off");

// Nombres de campos de abandoned_carts (se pueden ajustar sin tocar código).
export const cartFields = () => ({
  collection: "abandoned_carts",
  event: "event",
  email: "email",
  phone: "phone",
  name: "name",
  createdAt: "createdAt",
  quantity: "quantity",
  status: "status",
  converted: "converted",
  ...JSON.parse(process.env.FOLLOWUP_FIELDS || "{}"),
});

const get = (doc, path) => String(path).split(".").reduce((o, k) => (o == null ? o : o[k]), doc);

// "+54 9 3827 43-8139", "03827 15 438139" → "5493827438139"
export const toWhatsAppNumber = (raw, prefix = process.env.FOLLOWUP_COUNTRY_PREFIX || "549") => {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length < 10) return null;
  d = d.replace(/^0+/, "");
  if (d.startsWith("54")) d = d.slice(2);
  if (d.startsWith("9")) d = d.slice(1);
  d = d.replace(/^(\d{2,4})15(\d{6,8})$/, "$1$2");
  if (d.length !== 10) return null;
  return prefix + d;
};

const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";

const waitMs = () => (Number(process.env.FOLLOWUP_WAIT_MINUTES) || 60) * 60 * 1000;
const maxMessages = () => (Number(process.env.FOLLOWUP_MAX_MESSAGES) === 1 ? 1 : 2);

// Etapa que toca según la antigüedad del carrito y lo ya enviado.
export const dueStage = (ageMs, sent = {}, max = maxMessages(), wait = waitMs()) => {
  if (!sent.h1 && ageMs >= wait && ageMs < 20 * HOUR) return "h1";
  if (max === 2 && !sent.h24 && ageMs >= 24 * HOUR && ageMs < 30 * HOUR) return "h24";
  return null;
};

// Horario de silencio en hora argentina, por defecto de 0 a 8 h.
export const inQuietHours = (now = new Date(), range = process.env.FOLLOWUP_QUIET_HOURS || "0-8") => {
  const [from, to] = range.split("-").map(Number);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return false;
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(now));
  return from < to ? h >= from && h < to : h >= from || h < to;
};

const excluded = (email, phone) => {
  const list = (process.env.FOLLOWUP_EXCLUDE || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const e = String(email || "").toLowerCase();
  return list.some((x) => (x.startsWith("@") ? e.endsWith(x) : x === e || (phone && x.replace(/\D/g, "") && phone.endsWith(x.replace(/\D/g, "").slice(-10)))));
};

const isConverted = (cart, f) => {
  const v = get(cart, f.status);
  return v === f.converted || (f.converted === "true" && v === true) || get(cart, "converted") === true;
};

/** Carritos abandonados de las últimas 30 h, sin carrito convertido para ese mail y evento, con evento en venta. */
export const findCandidates = async ({ getDb = getCartsDb, now = new Date(), events = () => apiGet("/api/events/public") } = {}) => {
  const f = cartFields();
  const db = await getDb();
  const since = new Date(now.getTime() - 30 * HOUR);
  const carts = await db.collection(f.collection)
    .find({ [f.createdAt]: { $gte: since } })
    .sort({ [f.createdAt]: -1 })
    .limit(2000)
    .toArray();

  const converted = new Set();
  for (const c of carts) if (isConverted(c, f)) converted.add(`${String(get(c, f.email)).toLowerCase()}:${get(c, f.event)}`);

  const onSale = new Map(((await events()) || [])
    .filter((e) => new Date(e.date).getTime() > now.getTime() + 2 * HOUR)
    .map((e) => [String(e._id), e]));

  const seen = new Set();
  const out = [];
  for (const c of carts) {
    if (isConverted(c, f)) continue;
    const email = String(get(c, f.email) || "").toLowerCase();
    const eventId = String(get(c, f.event) || "");
    const key = `${email}:${eventId}`;
    const createdAt = new Date(get(c, f.createdAt));
    if (!email || seen.has(key) || converted.has(key)) continue;
    seen.add(key);
    if (now.getTime() - createdAt.getTime() < waitMs()) continue;
    const ev = onSale.get(eventId);
    const phone = toWhatsAppNumber(get(c, f.phone));
    if (!ev || !phone || excluded(email, phone)) continue;
    out.push({
      key, phone, nombre: firstName(get(c, f.name)), eventoId: eventId, evento: ev.name,
      cantidad: Number(get(c, f.quantity)) || null, link: buildEventLink(ev, ev.organization), createdAt,
    });
  }
  return out;
};

const templateFor = (stage, promo) => {
  if (promo?.cupon) return { name: process.env.WA_TEMPLATE_PROMO || "tixpays_recordatorio_cupon", extra: [promo.cupon] };
  return {
    name: stage === "h1" ? process.env.WA_TEMPLATE_1H || "tixpays_recordatorio_1" : process.env.WA_TEMPLATE_24H || "tixpays_recordatorio_2",
    extra: [],
  };
};

export const runFollowups = async ({
  mode = followupMode(), now = new Date(), candidates = findCandidates, getDb = getBotDb,
  sendTemplate = sendWhatsAppTemplate, notify = (t) => sendTelegram(t, { bot: "seguimiento" }),
} = {}) => {
  if (mode === "off") return { modo: "off" };
  if (inQuietHours(now)) return { modo: mode, silencio: true };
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
      result.detalle.push(`${stage === "h1" ? "1.º" : "2.º"} · ${c.nombre || "(sin nombre)"} · ${c.evento}${c.cantidad ? ` · ${c.cantidad} entr.` : ""}${promo?.cupon ? ` · cupón ${promo.cupon}` : ""}`);
      continue;
    }
    try {
      await sendTemplate(c.phone, tpl.name, params);
      await db.collection("followups").updateOne(
        { _id: c.key },
        { $set: { [`sent.${stage}`]: now, phone: c.phone, evento: c.evento, eventoId: c.eventoId, canal: "whatsapp", template: tpl.name }, $setOnInsert: { createdAt: now } },
        { upsert: true }
      );
      // Nota para Tixy conversación: SOLO los datos de este número (evento, cantidad, link).
      const cantidad = c.cantidad ? ` (${c.cantidad} ${c.cantidad === 1 ? "entrada" : "entradas"})` : "";
      await db.collection("conversations").updateOne(
        { channel: "whatsapp", userId: c.phone },
        {
          $push: { messages: { $each: [
            { role: "user", content: "(Mensaje automático: la persona todavía no escribió.)", at: now },
            { role: "assistant", content: `Le recordé por WhatsApp su compra pendiente para ${c.evento}${cantidad}. Link para retomarla: ${c.link}${promo?.cupon ? ` · Cupón: ${promo.cupon}` : ""}`, at: now },
          ], $slice: -60 } },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true }
      );
      result.enviados++;
    } catch (err) {
      result.errores++;
      console.error("[Tixy seguimiento]", err.message);
    }
  }

  await db.collection("state").updateOne(
    { _id: "followup" },
    { $set: { lastRunAt: now, mode, lastResult: { ...result, detalle: result.detalle.length } } },
    { upsert: true }
  ).catch(() => {});

  if (mode === "preview" && result.detalle.length) {
    await notify(`👀 Vista previa de recordatorios (no se envió nada):\n${result.detalle.join("\n")}`).catch(() => {});
  }
  if (mode === "on" && (result.enviados || result.errores)) {
    await notify(`📲 Recordatorios de compra: ${result.enviados} enviados${result.errores ? `, ${result.errores} con error` : ""}.`).catch(() => {});
  }
  return result;
};

export const isOptOut = (text) => /^\s*(baja|stop|parar|no\s+(me\s+)?(manden|escriban|env[ií]en)\s+m[aá]s)\b/i.test(String(text || ""));

export const saveOptOut = async (phone, getDb = getBotDb) => {
  const db = await getDb();
  await db.collection("optouts").updateOne({ _id: phone }, { $set: { at: new Date() } }, { upsert: true });
};
