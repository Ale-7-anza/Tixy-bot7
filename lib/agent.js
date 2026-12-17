// Cerebro de Tixy: historial por usuario + Claude con herramientas.
// Lee TixPays (solo lectura) y escribe únicamente en la base propia del bot.
import { getBotDb } from "./db.js";
import { searchEvents, getEventDetails } from "./publicapi.js";
import { notifyOwner } from "./notify.js";
import { buildSystemPrompt } from "./prompt.js";
import { splitBubbles } from "./format.js";
import { loadTraining } from "./training.js";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const HISTORY_TURNS = 20;
const STORED_MESSAGES = 60;
const MAX_TOOL_ROUNDS = 6;

export const FALLBACK_REPLY = "¡Gracias por escribirnos! 🙌 En breve te responde alguien del equipo TixPays.";

const COMMON_TOOLS = [
  {
    name: "buscar_eventos",
    description: "Lista eventos publicados próximos de TixPays (nombre, productora, fecha, lugar, link). Opcionalmente filtra por texto en nombre o lugar.",
    input_schema: { type: "object", properties: { texto: { type: "string", description: "Parte del nombre del evento o del lugar" } } },
  },
  {
    name: "detalle_evento",
    description: "Detalle de un evento: tipos de entrada con precio final (precio + cargo de servicio), si hay disponibilidad, máximo por compra y consumiciones a la venta. Requiere el evento_id que devuelve buscar_eventos (formato productora/evento).",
    input_schema: { type: "object", properties: { evento_id: { type: "string" } }, required: ["evento_id"] },
  },
  {
    name: "registrar_lead",
    description: "Guarda o actualiza datos de calificación de un ORGANIZADOR. Llamala con cada dato nuevo. Devuelve el nivel (A/B/C) y el link de demo.",
    input_schema: {
      type: "object",
      properties: {
        productora: { type: "string" },
        contacto: { type: "string" },
        email: { type: "string" },
        tipo_evento: { type: "string", description: "Fiesta, Festival, Recital, Corporativo, Deportivo, Otro" },
        asistentes: { type: "integer" },
        recurrente: { type: "boolean" },
        canales: { type: "string" },
        dolor: { type: "string" },
      },
    },
  },
  {
    name: "escalar_a_humano",
    description: "Deriva la conversación a una persona del equipo TixPays (reclamos, pagos, entradas ya utilizadas, devoluciones concretas, productoras, artistas, prensa, lo que no puedas resolver o si piden hablar con alguien). Avisa al equipo y el bot deja de responder esa conversación.",
    input_schema: {
      type: "object",
      properties: { motivo: { type: "string" }, urgencia: { type: "string", enum: ["alta", "normal"] } },
      required: ["motivo"],
    },
  },
];

// Tixy conversación no tiene acceso a compras ni datos personales: mismas herramientas en todos los canales.
export const toolsFor = () => COMMON_TOOLS;

// Mismos criterios que la planilla "Calificación B2B".
export const calcularNivel = ({ asistentes, tipoEvento, recurrente } = {}) => {
  const minA = Number(process.env.LEAD_MIN_A) || 1500;
  const minB = Number(process.env.LEAD_MIN_B) || 300;
  const has = typeof asistentes === "number" && Number.isFinite(asistentes);
  if ((has && asistentes >= minA) || String(tipoEvento || "").toLowerCase() === "festival") return "A";
  if (!has) return null;
  if (asistentes >= minB && recurrente === true) return "B";
  return "C";
};

const NEXT_STEP = {
  A: "Prioridad alta: proponé demo en las próximas 24 h.",
  B: "Proponé demo dentro de la semana.",
  C: "Ofrecé la prueba real en su próximo evento y el material informativo.",
};

export const callClaudeDefault = async (body, { timeoutMs = 45000 } = {}) => {
  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: {
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    if (/credit balance/i.test(detail)) await marcarSaldoClaude(false);
    throw new Error(`Anthropic API ${res.status}: ${detail.slice(0, 300)}`);
  }
  if (globalThis.__claudeSinSaldo !== false) await marcarSaldoClaude(true);
  return res.json();
};

// Registra si la cuenta de Claude se quedó sin saldo (el Gerente lo lee y avisa como urgente).
const marcarSaldoClaude = async (ok) => {
  const antes = globalThis.__claudeSinSaldo;
  globalThis.__claudeSinSaldo = !ok;
  if (ok && antes === false) return; // ya estaba bien, no escribimos en cada llamada
  try {
    const db = await getBotDb();
    await db.collection("state").updateOne({ _id: "claude" }, { $set: ok ? { okAt: new Date() } : { sinSaldoAt: new Date() } }, { upsert: true });
  } catch { /* sin base: no es crítico */ }
};

const clean = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== ""));

export const pauseConversation = (db, key, reason) =>
  db.collection("conversations").updateOne(
    key,
    { $set: { humanTakeover: true, takeoverAt: new Date(), takeoverReason: String(reason || "").slice(0, 500) } },
    { upsert: true }
  );

// Horas que el bot queda callado después de una derivación o de una respuesta manual del equipo.
export const takeoverHours = () => {
  const h = Number(process.env.HUMAN_TAKEOVER_HOURS);
  return Number.isFinite(h) && h > 0 ? h : 12;
};

export const takeoverActive = (convo, now = Date.now()) =>
  Boolean(convo?.humanTakeover) &&
  (!convo.takeoverAt || now - new Date(convo.takeoverAt).getTime() < takeoverHours() * 3600 * 1000);

// ¿El eco corresponde a algo que respondió el bot? (respaldo cuando el envío no devuelve el id)
const norm = (t) => String(t || "").replace(/\s+/g, " ").trim();
export const isBotEcho = (echoText, convo, fixedReplies = []) => {
  const text = norm(echoText);
  if (!text) return false;
  if (fixedReplies.some((r) => norm(r) === text)) return true;
  const recent = (convo?.messages || []).filter((m) => m.role === "assistant").slice(-3);
  return recent.some((m) => norm(m.content).includes(text));
};

export const createToolRunner = ({ getDb = getBotDb, tixpays = { searchEvents, getEventDetails }, notify = notifyOwner } = {}) =>
  async (name, input, ctx) => {
    if (name === "buscar_eventos") {
      const eventos = await tixpays.searchEvents(input);
      return { eventos, total: eventos.length };
    }
    if (name === "detalle_evento") return tixpays.getEventDetails(input);

    const db = await getDb();
    const key = { channel: ctx.channel, userId: ctx.userId };

    if (name === "registrar_lead") {
      const update = clean({
        productora: input.productora,
        contacto: input.contacto,
        email: input.email,
        tipoEvento: input.tipo_evento,
        asistentes: Number.isInteger(input.asistentes) ? input.asistentes : undefined,
        recurrente: typeof input.recurrente === "boolean" ? input.recurrente : undefined,
        canales: input.canales,
        dolor: input.dolor,
      });
      const prev = (await db.collection("leads").findOne(key)) || {};
      const nivel = calcularNivel({ ...prev, ...update });
      await db.collection("leads").updateOne(
        key,
        {
          $set: { ...update, nivel, perfil: ctx.profileName || prev.perfil || "", updatedAt: new Date(), ...(ctx.channel === "whatsapp" ? { whatsapp: ctx.userId } : {}) },
          $setOnInsert: { estado: "Nuevo", createdAt: new Date() },
        },
        { upsert: true }
      );
      return { ok: true, nivel, demo_link: process.env.DEMO_URL || null, indicacion: NEXT_STEP[nivel] || "Faltan datos: seguí calificando (asistentes, recurrencia)." };
    }

    if (name === "escalar_a_humano") {
      const motivo = String(input.motivo || "").slice(0, 500);
      await pauseConversation(db, key, motivo);
      const ins = await db.collection("alerts").insertOne({
        ...key, motivo, urgencia: input.urgencia || "normal", profileName: ctx.profileName || "",
        ultimoMensaje: String(ctx.text || "").slice(0, 500), resolved: false, createdAt: new Date(),
      });
      const avisado = await notify({ ...ctx, motivo, urgencia: input.urgencia, ultimoMensaje: ctx.text, casoId: String(ins?.insertedId || "") });
      if (!avisado.length) console.warn("[Tixy] derivación sin aviso: configurá TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID");
      return { ok: true, mensaje: "Derivado. Decile con calma y seguridad que se lo pasaste al equipo que se encarga, que lo resuelven y le escriben por este chat. Sin lamentos ni plazos." };
    }

    return { error: "herramienta desconocida" };
  };

/** Arma la respuesta de Tixy (con herramientas) a partir del historial. No guarda nada. */
export const generateReply = async ({ ctx, history = [], training = "", callClaude = callClaudeDefault, runTool }) => {
  const hist = [...history];
  while (hist.length && hist[0].role !== "user") hist.shift();
  const working = [...hist, { role: "user", content: ctx.text }];
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const res = await callClaude({
      model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
      max_tokens: 900,
      system: buildSystemPrompt(ctx.channel) + training,
      tools: toolsFor(ctx.channel),
      messages: working,
    });
    if (res.stop_reason === "tool_use") {
      working.push({ role: "assistant", content: res.content });
      const results = [];
      for (const block of res.content || []) {
        if (block.type !== "tool_use") continue;
        const out = await runTool(block.name, block.input || {}, ctx).catch((err) => {
          console.error(`[Tixy] herramienta ${block.name} falló:`, err.message);
          return { error: "No pude consultar ese dato ahora." };
        });
        results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(out) });
      }
      working.push({ role: "user", content: results });
      continue;
    }
    const text = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    return text;
  }
  return "";
};

/**
 * Prueba de Tixy sin consecuencias: mismo prompt, entrenamiento y consultas de eventos,
 * pero derivar o registrar un lead solo se simulan (no se avisa a nadie ni se guarda nada).
 * training: el bloque a usar (para probar una indicación antes de guardarla).
 */
export const simulateReply = async ({ text, history = [], training = "", callClaude = callClaudeDefault, tixpays = { searchEvents, getEventDetails } }) => {
  const acciones = [];
  const runTool = async (name, input) => {
    if (name === "buscar_eventos") { const eventos = await tixpays.searchEvents(input); return { eventos, total: eventos.length }; }
    if (name === "detalle_evento") return tixpays.getEventDetails(input);
    if (name === "escalar_a_humano") { acciones.push(`Derivaría al equipo: ${input.motivo}`); return { ok: true, mensaje: "Derivado. Decile con calma y seguridad que se lo pasaste al equipo que se encarga, que lo resuelven y le escriben por este chat. Sin lamentos ni plazos." }; }
    if (name === "registrar_lead") { acciones.push(`Registraría un lead: ${JSON.stringify(input)}`); return { ok: true, nivel: calcularNivel({ asistentes: input.asistentes, tipoEvento: input.tipo_evento, recurrente: input.recurrente }) }; }
    return { error: "herramienta desconocida" };
  };
  const reply = await generateReply({ ctx: { channel: "instagram", userId: "prueba", text, profileName: "prueba" }, history, training, callClaude, runTool });
  return { burbujas: splitBubbles(reply || FALLBACK_REPLY), acciones };
};

/**
 * Procesa un mensaje entrante y devuelve el texto a responder, o null si la conversación
 * está derivada a una persona. ctx = { channel, userId, text, profileName }
 */
export const handleIncoming = async (ctx, { callClaude = callClaudeDefault, getDb = getBotDb, runTool = createToolRunner() } = {}) => {
  const db = await getDb();
  const key = { channel: ctx.channel, userId: ctx.userId };
  const convo = (await db.collection("conversations").findOne(key)) || {};

  if (takeoverActive(convo)) {
    await db.collection("conversations").updateOne(key, {
      $set: { updatedAt: new Date(), ...(ctx.profileName ? { profileName: ctx.profileName } : {}) },
      $push: { messages: { $each: [{ role: "user", content: ctx.text, at: new Date() }], $slice: -STORED_MESSAGES } },
    });
    return null;
  }

  if (convo.humanTakeover) {
    // La pausa venció: el bot retoma la conversación.
    await db.collection("conversations").updateOne(key, { $set: { humanTakeover: false, resumedAt: new Date() } });
  }

  const history = (convo.messages || []).slice(-HISTORY_TURNS).map(({ role, content }) => ({ role, content }));
  let reply = await generateReply({ ctx, history, training: await loadTraining(db, "tixy").catch(() => ""), callClaude, runTool });

  if (!reply) reply = FALLBACK_REPLY;
  // Se guarda sin separadores: así los ecos de cada mensaje se reconocen como del bot.
  const stored = splitBubbles(reply).join("\n");

  await db.collection("conversations").updateOne(
    key,
    {
      $push: {
        messages: {
          $each: [
            { role: "user", content: ctx.text, at: new Date() },
            { role: "assistant", content: stored, at: new Date() },
          ],
          $slice: -STORED_MESSAGES,
        },
      },
      $set: { profileName: ctx.profileName || convo.profileName || "", updatedAt: new Date(), lastBotReplyAt: new Date() },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true }
  );

  return reply;
};
