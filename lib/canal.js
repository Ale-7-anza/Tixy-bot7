// Canal de difusión de Instagram: Instagram no tiene API para publicar ahí, así que Tixy
// prepara cada mensaje (texto + imagen del evento) y se lo manda a Ale por Telegram para pegarlo.
//
// Agenda (hora argentina), elegida por las métricas de @tixpays (mejor alcance: lun, jue y mar, de 17 a 20 h):
//   lunes 18:15 → novedad del evento        martes 18:15 → consumiciones o encuesta
//   jueves 18:15 → precio y tanda           el día anterior a cada evento, 18:15 → último llamado
// Se manda 15 minutos antes para publicarlo a las 18:30. Cada mensaje cierra con un llamado a la acción.
import { getBotDb } from "./db.js";
import { apiGet, getEventDetails } from "./publicapi.js";
import { buildEventLink, formatDate } from "./format.js";
import { callClaudeDefault } from "./agent.js";

const TZ = "America/Argentina/Buenos_Aires";
const HOUR = 3600e3;

export const canalEnabled = () => process.env.CANAL_ENABLED === "true";

// "1@18:15=novedad,2@18:15=consumiciones,4@18:15=precio" (día 0=domingo … 6=sábado)
export const canalSchedule = () =>
  (process.env.CANAL_SCHEDULE || "1@18:15=novedad,2@18:15=consumiciones,4@18:15=precio")
    .split(",").map((s) => s.trim()).filter(Boolean)
    .map((s) => {
      const [, day, hh, mm, tipo] = s.match(/^(\d)@(\d{1,2}):(\d{2})=(\w+)$/) || [];
      return day ? { day: Number(day), minutes: Number(hh) * 60 + Number(mm), tipo } : null;
    })
    .filter(Boolean);

const preEventMinutes = () => {
  const [h, m] = (process.env.CANAL_PRE_EVENT_TIME || "18:15").split(":").map(Number);
  return h * 60 + (m || 0);
};

// Fecha y minutos del día en hora argentina.
export const argParts = (date) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(date).map((x) => [x.type, x.value])
  );
  const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { ymd: `${p.year}-${p.month}-${p.day}`, day: days[p.weekday], minutes: Number(p.hour) * 60 + Number(p.minute) };
};

/** Qué mensajes del canal tocan ahora (ventana de 30 min después de la hora para no perder ninguno). */
export const dueSlots = (now, events) => {
  const t = argParts(now);
  const inWindow = (mins) => t.minutes >= mins && t.minutes < mins + 30;
  const out = [];
  const upcoming = events.filter((e) => new Date(e.date).getTime() > now.getTime() + 2 * HOUR).sort((a, b) => new Date(a.date) - new Date(b.date));
  if (upcoming.length) {
    for (const s of canalSchedule()) {
      if (s.day === t.day && inWindow(s.minutes)) out.push({ id: `${t.ymd}-${s.tipo}`, tipo: s.tipo, evento: upcoming[0] });
    }
  }
  // Último llamado: el día anterior al evento (en hora argentina; los eventos de madrugada cuentan para el día anterior).
  for (const e of upcoming) {
    const eventDay = argParts(new Date(new Date(e.date).getTime() - 6 * HOUR)).ymd;
    const dayBefore = argParts(new Date(new Date(`${eventDay}T12:00:00-03:00`).getTime() - 24 * HOUR)).ymd;
    if (dayBefore === t.ymd && inWindow(preEventMinutes())) out.push({ id: `${t.ymd}-ultimo-${e._id}`, tipo: "ultimo_llamado", evento: e });
  }
  return out;
};

const GUIA = {
  novedad: "Contá la novedad del evento: qué es, cuándo y dónde, en tono de expectativa. CTA: sacar la entrada con el link.",
  consumiciones: "Si el evento tiene consumiciones a la venta, contá que se pueden comprar anticipadas y canjear sin fila. Si no tiene, armá una ENCUESTA divertida sobre el evento (pregunta + 2 a 4 opciones) para que la cargue en el canal. CTA: link del evento.",
  precio: "Contá la tanda que está a la venta y su precio + costo de servicio (sin el monto del cargo), y generá urgencia sana (la tanda puede cambiar). No digas cuántas entradas quedan. CTA: link para comprar.",
  ultimo_llamado: "Es el día antes del evento: último llamado, recordá hora y lugar y qué tienen que llevar (el QR en el celu). CTA: link para comprar ahora.",
};

const SYSTEM = `Escribís mensajes para el canal de difusión de Instagram de TixPays (@tixpays), la plataforma de entradas.
Tono: cercano y canchero, español rioplatense (vos), frases cortas, 2 o 3 emojis, sin hashtags.
Largo: 2 a 5 líneas. Siempre termina con un llamado a la acción claro y el link del evento.
Usá solo los datos que te paso: no inventes nada. Precios: "$15.000 + costo de servicio".
Respondé SOLO un JSON: {"texto": "...", "encuesta": null} o, si corresponde, {"texto": "...", "encuesta": {"pregunta": "...", "opciones": ["...", "..."]}}.`;

export const buildCanalMessage = async (slot, { details = getEventDetails, callClaude = callClaudeDefault, previos = [], extra = "" } = {}) => {
  const ev = slot.evento;
  const d = await details({ evento_id: `${ev.organization?.slug}/${ev.slug}` });
  const datos = {
    evento: ev.name, productora: ev.organization?.name, fecha: formatDate(ev.date), lugar: ev.location,
    link: buildEventLink(ev, ev.organization),
    entradas: (d.entradas || []).map((e) => ({ tanda: e.tipo, precio: e.precio, estado: e.estado })),
    consumiciones: (d.consumiciones || []).slice(0, 8),
    descripcion: d.descripcion || "",
  };
  const res = await callClaude({
    model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
    max_tokens: 600,
    system: SYSTEM,
    messages: [{
      role: "user",
      content: `Tipo de mensaje: ${slot.tipo}. ${GUIA[slot.tipo] || ""}\n\nDatos del evento:\n${JSON.stringify(datos, null, 1)}\n\nÚltimos mensajes del canal (no los repitas):\n${previos.map((p) => `- ${p}`).join("\n") || "(ninguno)"}${extra ? `\n\n${extra}` : ""}`,
    }],
  });
  const raw = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  if (!json.texto) throw new Error("Mensaje del canal vacío");
  return { texto: String(json.texto).trim(), encuesta: json.encuesta || null, imagen: ev.logo || null, link: datos.link };
};

const telegram = async (method, body) => {
  const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, ...body }),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description || res.status}`);
};

const ETIQUETA = { novedad: "Novedad", consumiciones: "Consumiciones / encuesta", precio: "Precio y tanda", ultimo_llamado: "Último llamado" };

export const deliverToTelegram = async (slot, msg, send = telegram) => {
  await send("sendMessage", {
    text: `📣 Canal de difusión · ${ETIQUETA[slot.tipo] || slot.tipo} · ${slot.evento.name}\nPublicalo a las 18:30. Abajo: la imagen y el texto para copiar.`,
  });
  if (msg.imagen) await send("sendPhoto", { photo: msg.imagen }).catch(() => {});
  await send("sendMessage", { text: msg.texto, disable_web_page_preview: true });
  if (msg.encuesta?.pregunta) {
    await send("sendMessage", { text: `📊 Encuesta para cargar en el canal:\n${msg.encuesta.pregunta}\n${(msg.encuesta.opciones || []).map((o) => `• ${o}`).join("\n")}` });
  }
};

export const runCanal = async ({
  now = new Date(), getDb = getBotDb, events = () => apiGet("/api/events/public"),
  build = buildCanalMessage, deliver = deliverToTelegram,
} = {}) => {
  if (!canalEnabled()) return { canal: "off" };
  const slots = dueSlots(now, (await events()) || []);
  if (!slots.length) return { canal: "nada" };
  const db = await getDb();
  const enviados = [];
  for (const slot of slots) {
    // Se reserva antes de generar para no mandarlo dos veces si el cron se superpone.
    const claim = await db.collection("canal").updateOne({ _id: slot.id }, { $setOnInsert: { at: now, tipo: slot.tipo, evento: slot.evento.name } }, { upsert: true });
    if (!claim.upsertedCount) continue;
    try {
      const previos = (await db.collection("canal").find({ texto: { $exists: true } }).sort({ at: -1 }).limit(4).toArray()).map((p) => p.texto);
      const msg = await build(slot, { previos });
      await deliver(slot, msg);
      await db.collection("canal").updateOne({ _id: slot.id }, { $set: { texto: msg.texto, encuesta: msg.encuesta } });
      enviados.push(slot.id);
    } catch (err) {
      console.error("[Tixy canal]", err.message);
      await db.collection("canal").deleteOne({ _id: slot.id }).catch(() => {});
    }
  }
  return { canal: enviados };
};

/** Próximos mensajes del canal (para el panel): recorre los próximos días cada 15 minutos. */
export const upcomingSlots = (now, events, days = 7) => {
  const out = [];
  const seen = new Set();
  const step = 15 * 60e3;
  const start = Math.ceil(now.getTime() / step) * step;
  for (let t = start; t < start + days * 24 * HOUR; t += step) {
    for (const s of dueSlots(new Date(t), events)) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({ id: s.id, tipo: s.tipo, evento: s.evento.name, at: new Date(t).toISOString() });
    }
  }
  return out;
};
