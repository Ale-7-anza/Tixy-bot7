// El Gerente: supervisa que cada sector de la oficina haga bien su trabajo.
// Corre solo (cron a /api/gerente) y separado de los bots que controla: si Tixy se cae, el Gerente lo ve.
//   - Revisión rápida (cada 10 min, solo base): Tixy sigue revisando, casos sin atender, canal, Creativo, seguimiento.
//   - Revisión de DMs (cada 30 min, Instagram): mensajes que quedaron sin respuesta.
//   - Control de calidad (cada 2 h, Claude): lee lo que respondió Tixy y lo que preparó el canal.
//   - Parte diario (9 h): resumen de ayer por sector.
// Cada problema es un "hallazgo" con su sector y gravedad. Los nuevos le llegan a Ale por Telegram una sola vez.
import crypto from "crypto";
import { getBotDb } from "./db.js";
import { callClaudeDefault, takeoverActive } from "./agent.js";
import { sendTelegram } from "./notify.js";
import { apiGet } from "./publicapi.js";
import { canalEnabled, dueSlots, argParts } from "./canal.js";
import { composioEnabled, listConversationIndex, getConversation } from "./composio.js";
import { classifyConversation } from "./poll.js";
import { isGloballyPaused } from "./settings.js";
import { syncEvents, classifyTraining, expireTraining } from "./vigencia.js";
import { BOTS } from "./training.js";

const MIN = 60e3;
const HOUR = 60 * MIN;

export const SECTORES = {
  tixy: { nombre: "Atención al cliente", bot: "Tixy" },
  canal: { nombre: "Comunicación", bot: "Canal" },
  creativo: { nombre: "Contenido", bot: "Creativo" },
  seguimiento: { nombre: "Recupero", bot: "Seguimiento" },
  sistema: { nombre: "Sistema", bot: "Infraestructura" },
};

export const INTERVALOS = { rapida: 10 * MIN, dms: 30 * MIN, calidad: 2 * HOUR, eventos: HOUR };
const PESO = { critico: 35, atencion: 12, info: 3 };
export const RANGO = { critico: 0, atencion: 1, info: 2 };
export const porGravedad = (a, b) => (RANGO[a.severidad] ?? 3) - (RANGO[b.severidad] ?? 3) || new Date(b.primera) - new Date(a.primera);
const model = () => process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";

export const shortKey = (clave) => crypto.createHash("sha1").update(clave).digest("hex").slice(0, 5);
const hace = (ms) => {
  const m = Math.round(ms / MIN);
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} días`;
};
const hallazgo = (sector, severidad, clave, titulo, detalle, extra = {}) => ({ sector, severidad, clave: `${sector}:${clave}`, titulo, detalle, auto: true, ...extra });

// ---------- Revisión rápida (solo base de datos) ----------
export const quickChecks = async ({ db, now = new Date(), events = () => apiGet("/api/events/public") } = {}) => {
  const t = now.getTime();
  const out = [];
  const botOn = process.env.BOT_ENABLED === "true";

  // Sistema: ¿Tixy sigue revisando los DMs cada minuto?
  const poll = await db.collection("state").findOne({ _id: "poll" });
  if (botOn) {
    const last = poll?.lastRunAt ? new Date(poll.lastRunAt).getTime() : 0;
    if (!last || t - last > 5 * MIN) {
      out.push(hallazgo("sistema", "critico", "poll-parado", "Tixy dejó de revisar los DMs",
        last ? `La última revisión fue hace ${hace(t - last)}. Revisá el cron de cron-job.org y los registros de Vercel.` : "Nunca corrió la revisión de DMs.",
        { sugerencia: "Abrí cron-job.org y fijate que el trabajo de /api/poll esté activo y respondiendo 200." }));
    } else if (poll?.lastResult?.errores > 0) {
      out.push(hallazgo("sistema", "atencion", "poll-errores", "Errores al responder DMs", `En la última revisión hubo ${poll.lastResult.errores} error(es) respondiendo mensajes.`));
    }
  }

  // Sistema: la cuenta de Claude sin saldo frena a todos los bots.
  const claude = await db.collection("state").findOne({ _id: "claude" });
  if (claude?.sinSaldoAt && new Date(claude.sinSaldoAt) > new Date(claude.okAt || 0) && t - new Date(claude.sinSaldoAt).getTime() < 6 * HOUR) {
    out.push(hallazgo("sistema", "critico", "claude-sin-saldo", "La cuenta de Claude se quedó sin saldo",
      "Tixy no puede responder DMs (contesta el mensaje de respaldo) y el Canal, el Creativo y el Gerente no pueden trabajar.",
      { sugerencia: "Cargá crédito en console.anthropic.com → Settings → Billing y activá la recarga automática." }));
  }

  // Tixy: freno por respuestas repetidas en las últimas 24 h.
  const frenados = await db.collection("conversations").find({ takeoverReason: /^Freno/, takeoverAt: { $gte: new Date(t - 24 * HOUR) } }).limit(10).toArray();
  for (const c of frenados) {
    out.push(hallazgo("tixy", "atencion", `freno-${c.userId}`, `Tixy se frenó con @${c.profileName || c.userId}`,
      "Iba a responder demasiadas veces seguidas y quedó en pausa en ese chat. Conviene leer la conversación.", { ref: { channel: c.channel, userId: c.userId } }));
  }

  // Casos derivados sin atender.
  const casos = await db.collection("alerts").find({ resolved: { $ne: true }, createdAt: { $lte: new Date(t - 2 * HOUR) } }).sort({ createdAt: 1 }).limit(20).toArray();
  for (const c of casos) {
    const edad = t - new Date(c.createdAt).getTime();
    out.push(hallazgo("tixy", edad > 12 * HOUR ? "critico" : "atencion", `caso-${c._id}`, `Caso sin atender: @${c.profileName || c.userId}`,
      `${String(c.motivo || "Derivado al equipo").trim().replace(/[.\s]+$/, "")}. Lleva ${hace(edad)} esperando.`, { ref: { channel: c.channel, userId: c.userId, caso: String(c._id) } }));
  }

  // Canal: mensajes que tocaban en las últimas 24 h y no se prepararon.
  if (canalEnabled()) {
    const evs = (await events().catch(() => null)) || [];
    const ids = new Map();
    for (let x = Math.ceil((t - 24 * HOUR) / (15 * MIN)) * 15 * MIN; x <= t - 35 * MIN; x += 15 * MIN) {
      for (const s of dueSlots(new Date(x), evs)) ids.set(s.id, s);
    }
    if (ids.size) {
      const hechos = new Set((await db.collection("canal").find({ _id: { $in: [...ids.keys()] }, texto: { $exists: true } }).project({ _id: 1 }).toArray()).map((d) => d._id));
      for (const [id, s] of ids) {
        if (!hechos.has(id)) {
          out.push(hallazgo("canal", "critico", `faltante-${id}`, `No se preparó el mensaje del canal (${s.tipo.replace("_", " ")})`,
            `Tocaba para ${s.evento?.name || "el próximo evento"} y no llegó a Telegram.`, { sugerencia: "Pedile a Tixy por Telegram que lo reescriba, o revisá los registros de /api/poll." }));
        }
      }
    }
  }

  // Creativo: pedidos con error o trabados, y falta de saldo para imágenes.
  const ideas = await db.collection("ideas").find({ updatedAt: { $gte: new Date(t - 24 * HOUR) } }).toArray();
  for (const j of ideas) {
    const trabado = ["datos", "ideas", "pieza"].includes(j.estado) && t - new Date(j.updatedAt).getTime() > 6 * MIN;
    if (j.estado === "error" || trabado) {
      out.push(hallazgo("creativo", "atencion", `pedido-${j._id}`, `Pedido de ideas sin terminar: ${j.tema || "ideas libres"}`, j.error || "Se quedó trabado más de 6 minutos."));
    }
    if (/saldo/i.test(j.errorPieza || "")) {
      out.push(hallazgo("creativo", "critico", "sin-saldo", "Higgsfield se quedó sin saldo", "Las ideas salen, pero sin pieza.", { sugerencia: "Cargá saldo en console.higgsfield.ai." }));
    }
  }

  // Seguimiento: si está prendido en el servidor, tiene que correr cada 15 min.
  const fu = await db.collection("state").findOne({ _id: "followup" });
  if (fu && ["on", "preview"].includes(fu.mode)) {
    const last = new Date(fu.lastRunAt || 0).getTime();
    if (t - last > HOUR) {
      out.push(hallazgo("seguimiento", "critico", "parado", "El seguimiento de compras dejó de correr", `La última corrida fue hace ${hace(t - last)}. Revisá el servidor del seguimiento.`));
    } else if (fu.lastResult?.errores > 0) {
      out.push(hallazgo("seguimiento", "atencion", "errores", "Errores enviando recordatorios", `${fu.lastResult.errores} recordatorio(s) fallaron en la última corrida.`));
    }
  }
  return out;
};

// ---------- Revisión de DMs (Instagram) ----------
export const dmChecks = async ({ db, now = new Date(), index = listConversationIndex, fetchConv = getConversation } = {}) => {
  if (process.env.BOT_ENABLED !== "true" || !composioEnabled()) return [];
  if (await isGloballyPaused(async () => db)) return [];
  const t = now.getTime();
  const ownId = String(process.env.IG_USER_ID || "");
  const recientes = (await index(20)).filter((c) => t - new Date(c.updated_time).getTime() < 24 * HOUR).slice(0, 12);
  const out = [];
  for (const c of recientes) {
    const conv = await fetchConv(c.id, 6).catch(() => null);
    if (!conv) continue;
    const ids = (conv.messages?.data || []).map((m) => m.id).filter(Boolean);
    const botMids = new Set(ids.length ? (await db.collection("sent").find({ mid: { $in: ids } }).toArray()).map((d) => d.mid) : []);
    const people = (conv.participants?.data || []).map((p) => String(p.id)).filter((id) => id !== ownId);
    const botConvo = people.length ? await db.collection("conversations").findOne({ channel: "instagram", userId: { $in: people } }) : null;
    const r = classifyConversation(conv, { ownId, since: t - 24 * HOUR, now: t, botMids, botConvo });
    if (r.action !== "reply") continue;
    const newest = [...conv.messages.data].sort((a, b) => new Date(b.created_time) - new Date(a.created_time))[0];
    const edad = t - new Date(newest.created_time).getTime();
    if (edad < 10 * MIN) continue; // le damos tiempo a Tixy
    if (takeoverActive(botConvo, t)) continue; // lo está atendiendo el equipo
    out.push(hallazgo("tixy", edad > HOUR ? "critico" : "atencion", `sin-respuesta-${r.userId}`, `DM sin respuesta: @${r.username || r.userId}`,
      `Escribió hace ${hace(edad)}: "${String(r.text || "(foto o audio)").slice(0, 140)}"`, { ref: { channel: "instagram", userId: r.userId } }));
  }
  return out;
};

// ---------- Control de calidad (Claude) ----------
const CALIDAD_SYSTEM = `Sos el Gerente de la oficina de TixPays (ticketera de eventos del interior de Argentina). Supervisás el trabajo de dos bots:
- Tixy responde los DMs de Instagram como "el equipo de TixPays". Reglas: mensajes cortos y humanos en rioplatense; responde solo lo que le preguntan; precios siempre como "$X + costo de servicio"; nunca inventa datos (eventos, horarios, stock, estados de compra); no dice que revisó algo que no puede revisar; ante problemas (QR que no llegó, pagos, "ya utilizada", reclamos) tranquiliza ("tranqui, ya lo paso al equipo") y deriva; no manda a la gente al organizador; no repite lo mismo; no usa expresiones como "uh, qué macana"; si le piden que pare, solo "Dale, perdón 🙏".
- Canal prepara mensajes para el canal de difusión: 2 a 5 líneas, tono canchero, un llamado a la acción con link, precios con "+ costo de servicio", sin datos inventados.

Te paso lo último que hicieron. Marcá SOLO problemas reales y concretos (no gustos). Para cada uno, una sugerencia que se pueda aplicar como indicación para el bot, escrita en tercera persona ("Cuando preguntan por X, Tixy ..."). Si todo está bien, devolvé problemas vacío.
Respondé SOLO JSON: {"nota": 1-10, "resumen": "una línea", "problemas": [{"sector": "tixy" | "canal", "gravedad": "critico" | "atencion", "chat": "usuario o id del mensaje", "problema": "qué pasó, concreto", "sugerencia": "indicación para el bot"}]}`;

export const qualityReview = async ({ db, since, now = new Date(), callClaude = callClaudeDefault } = {}) => {
  const desde = since || new Date(now.getTime() - INTERVALOS.calidad);
  const convos = await db.collection("conversations").find({ lastBotReplyAt: { $gte: desde } }).sort({ lastBotReplyAt: -1 }).limit(12).toArray();
  const canal = await db.collection("canal").find({ at: { $gte: desde }, texto: { $exists: true } }).limit(5).toArray();
  if (!convos.length && !canal.length) return { revisado: false };
  const chats = convos.map((c) => {
    const msgs = (c.messages || []).filter((m) => new Date(m.at) >= new Date(desde.getTime() - 30 * MIN)).slice(-8);
    return `### Chat @${c.profileName || c.userId}\n${msgs.map((m) => `${m.role === "user" ? "Cliente" : "Tixy"}: ${String(m.content).slice(0, 500)}`).join("\n")}`;
  }).filter((s) => s.includes("Tixy:"));
  const textoCanal = canal.map((c) => `### Canal ${c._id} (${c.tipo})\n${c.texto}`);
  if (!chats.length && !textoCanal.length) return { revisado: false };
  const res = await callClaude({
    model: model(), max_tokens: 3000, system: CALIDAD_SYSTEM,
    messages: [{ role: "user", content: [...chats, ...textoCanal].join("\n\n").slice(0, 60000) }],
  }, { timeoutMs: 90000 });
  const text = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const dia = argParts(now).ymd;
  const problemas = (Array.isArray(raw.problemas) ? raw.problemas : []).slice(0, 8).map((p) => {
    const sector = p.sector === "canal" ? "canal" : "tixy";
    const problema = String(p.problema || "").slice(0, 400);
    return hallazgo(sector, p.gravedad === "critico" ? "critico" : "atencion", `calidad-${dia}-${shortKey(problema)}`,
      `${sector === "tixy" ? "Respuesta a revisar" : "Mensaje del canal a revisar"}${p.chat ? `: ${String(p.chat).slice(0, 40)}` : ""}`,
      problema, { auto: false, sugerencia: String(p.sugerencia || "").slice(0, 300) });
  }).filter((h) => h.detalle);
  return {
    revisado: true,
    nota: Math.max(1, Math.min(10, Number(raw.nota) || 0)) || null,
    resumen: String(raw.resumen || "").slice(0, 300),
    chats: chats.length, canal: textoCanal.length, problemas,
  };
};

// ---------- Hallazgos ----------
export const scoreSectores = (abiertos) => {
  const out = {};
  for (const id of Object.keys(SECTORES)) {
    const mios = abiertos.filter((h) => h.sector === id);
    out[id] = {
      puntaje: Math.max(0, 100 - mios.reduce((s, h) => s + (PESO[h.severidad] || 0), 0)),
      criticos: mios.filter((h) => h.severidad === "critico").length,
      abiertos: mios.length,
    };
  }
  return out;
};

/**
 * Guarda lo que encontró una revisión. Los automáticos que ya no aparecen se dan por resueltos
 * (solo dentro de los sectores/prefijos que esa revisión mira). Devuelve los hallazgos nuevos.
 */
export const syncFindings = async (db, encontrados, { now = new Date(), alcance = [] } = {}) => {
  const col = db.collection("gerente_hallazgos");
  const nuevos = [];
  for (const h of encontrados) {
    const prev = await col.findOne({ _id: h.clave });
    if (prev && prev.estado !== "abierto") {
      // No reabrir lo que Ale cerró a mano (descartado nunca; resuelto, hasta 12 h después).
      const aMano = prev.resueltoPor && prev.resueltoPor !== "Se solucionó solo";
      if (prev.estado === "descartado" || !h.auto || (aMano && now - new Date(prev.resueltoAt) < 12 * HOUR)) continue;
    }
    if (prev && prev.estado === "abierto") {
      const escalado = prev.severidad !== "critico" && h.severidad === "critico";
      await col.updateOne({ _id: h.clave }, { $set: { ultima: now, detalle: h.detalle, severidad: h.severidad, titulo: h.titulo }, $inc: { veces: 1 } });
      if (escalado) nuevos.push({ ...h, escalado: true });
      continue;
    }
    const doc = { _id: h.clave, corto: shortKey(h.clave), ...h, estado: "abierto", primera: now, ultima: now, veces: 1 };
    delete doc.clave;
    await col.updateOne({ _id: h.clave }, { $set: doc }, { upsert: true });
    nuevos.push(h);
  }
  if (alcance.length) {
    const vistos = encontrados.map((h) => h.clave);
    const or = alcance.map((p) => ({ _id: { $regex: `^${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` } }));
    await col.updateMany(
      { estado: "abierto", auto: true, _id: { $nin: vistos }, $or: or },
      { $set: { estado: "resuelto", resueltoAt: now, resueltoPor: "Se solucionó solo" } }
    );
  }
  return nuevos;
};

export const formatNuevos = (nuevos) => {
  const crit = nuevos.filter((h) => h.severidad === "critico");
  const resto = nuevos.filter((h) => h.severidad !== "critico");
  const linea = (h) => `• [${shortKey(h.clave)}] ${SECTORES[h.sector]?.bot || h.sector}: ${h.titulo}\n  ${h.detalle}${h.sugerencia ? `\n  💡 ${h.sugerencia}` : ""}`;
  const partes = ["🧑‍💼 Gerente"];
  if (crit.length) partes.push(`🔴 Urgente\n${crit.map(linea).join("\n")}`);
  if (resto.length) partes.push(`🟡 Para revisar\n${resto.map(linea).join("\n")}`);
  if (nuevos.some((h) => h.sugerencia && !h.auto && h.sector === "tixy")) partes.push('Si querés que Tixy aplique una sugerencia, decime "aplicá [código]".');
  return partes.join("\n\n");
};

// ---------- Parte diario ----------
export const dailyReport = async ({ db, now = new Date() }) => {
  const fin = new Date(`${argParts(now).ymd}T00:00:00-03:00`);
  const ini = new Date(fin.getTime() - 24 * HOUR);
  const rango = { $gte: ini, $lt: fin };
  const [dms, casosNuevos, casosResueltos, casosAbiertos, canal, ideas, abiertos, calidad] = await Promise.all([
    db.collection("conversations").countDocuments({ lastBotReplyAt: rango }),
    db.collection("alerts").countDocuments({ createdAt: rango }),
    db.collection("alerts").countDocuments({ resolvedAt: rango }),
    db.collection("alerts").countDocuments({ resolved: { $ne: true } }),
    db.collection("canal").countDocuments({ at: rango, texto: { $exists: true } }),
    db.collection("ideas").countDocuments({ createdAt: rango, estado: "lista" }),
    db.collection("gerente_hallazgos").find({ estado: "abierto" }).toArray().then((l) => l.sort(porGravedad)),
    db.collection("gerente_revisiones").find({ tipo: "calidad", at: rango, nota: { $ne: null } }).toArray(),
  ]);
  const fu = await db.collection("state").findOne({ _id: "followup" });
  const [evNuevos, evTerminados, archivados] = await Promise.all([
    db.collection("eventos_conocidos").find({ primeraVez: rango }).toArray(),
    db.collection("eventos_conocidos").find({ terminadoAt: rango }).toArray(),
    Promise.all(["notas", "correcciones", "conocimiento"].map((c) => db.collection(c).countDocuments({ archivado: true, removedAt: rango }))).then((l) => l.reduce((a, b) => a + b, 0)),
  ]);
  const notaMedia = calidad.length ? (calidad.reduce((s, r) => s + r.nota, 0) / calidad.length).toFixed(1) : null;
  const score = scoreSectores(abiertos);
  const semaforo = (id) => (score[id].criticos ? "🔴" : score[id].abiertos ? "🟡" : "🟢");
  const lineas = [
    `🧑‍💼 Parte diario del Gerente · ${ini.toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", weekday: "long", day: "numeric", month: "long" })}`,
    `${semaforo("tixy")} Atención (Tixy): ${dms} chats respondidos · ${casosNuevos} casos nuevos, ${casosResueltos} resueltos, ${casosAbiertos} abiertos${notaMedia ? ` · calidad ${notaMedia}/10` : ""}`,
    `${semaforo("canal")} Comunicación (Canal): ${canal} mensaje(s) preparados${canalEnabled() ? "" : " · apagado"}`,
    `${semaforo("creativo")} Contenido (Creativo): ${ideas} pedido(s) de ideas resueltos`,
    `${semaforo("seguimiento")} Recupero (Seguimiento): ${fu?.mode && fu.mode !== "off" ? `modo ${fu.mode}` : "apagado"}`,
    `${semaforo("sistema")} Sistema: ${score.sistema.abiertos ? "con problemas" : "todo funcionando"}`,
  ];
  if (evNuevos.length || evTerminados.length || archivados) {
    lineas.push("", `📅 Cartelera: ${[
      evNuevos.length ? `${evNuevos.length} evento(s) nuevo(s) (${evNuevos.map((e) => e.nombre).join(", ")})` : "",
      evTerminados.length ? `terminaron ${evTerminados.map((e) => e.nombre).join(", ")}` : "",
      archivados ? `archivé ${archivados} cosa(s) aprendida(s) de eventos que ya pasaron` : "",
    ].filter(Boolean).join(" · ")}`);
  }
  if (abiertos.length) {
    lineas.push("", `Pendientes (${abiertos.length}):`, ...abiertos.slice(0, 8).map((h) => `• [${h.corto}] ${h.titulo}`));
  } else {
    lineas.push("", "Sin pendientes. 👌");
  }
  return lineas.join("\n");
};

// ---------- Orquestación ----------
const claimTurn = async (db, campo, cada, now, force) => {
  const filtro = force ? { _id: "gerente" } : { _id: "gerente", $or: [{ [campo]: { $exists: false } }, { [campo]: { $lte: now } }] };
  try {
    const r = await db.collection("state").updateOne(filtro, { $set: { [campo]: new Date(now.getTime() + cada) } }, { upsert: true });
    return Boolean(r.modifiedCount || r.upsertedCount);
  } catch (err) {
    if (err?.code === 11000) return false; // otra corrida ganó la carrera
    throw err;
  }
};

/**
 * Corre las revisiones que toquen. force = ["rapida","dms","calidad"] para correrlas ya.
 * notify recibe el texto para Telegram (solo si hay hallazgos nuevos).
 */
export const runGerente = async ({
  getDb = getBotDb, now = new Date(), force = [], notify = (t) => sendTelegram(t, { bot: "gerente" }), callClaude = callClaudeDefault,
  quick = quickChecks, dms = dmChecks, quality = qualityReview, report = dailyReport, autor = "Gerente",
  events = syncEvents, classify = classifyTraining, expire = expireTraining,
} = {}) => {
  const db = await getDb();
  const hechos = {};
  const nuevos = [];
  const avisos = [];
  const registrar = (tipo, extra) => db.collection("gerente_revisiones").insertOne({ tipo, at: now, autor, ...extra });

  if (await claimTurn(db, "proximaRapida", INTERVALOS.rapida, now, force.includes("rapida"))) {
    const enc = await quick({ db, now });
    nuevos.push(...(await syncFindings(db, enc, { now, alcance: ["sistema:", "tixy:freno-", "tixy:caso-", "canal:faltante-", "creativo:", "seguimiento:"] })));
    hechos.rapida = enc.length;
    await registrar("rapida", { hallazgos: enc.length });
  }
  if (await claimTurn(db, "proximaDms", INTERVALOS.dms, now, force.includes("dms"))) {
    try {
      const enc = await dms({ db, now });
      nuevos.push(...(await syncFindings(db, enc, { now, alcance: ["tixy:sin-respuesta-"] })));
      hechos.dms = enc.length;
      await registrar("dms", { hallazgos: enc.length });
    } catch (err) {
      hechos.dms = `error: ${err.message}`;
      await registrar("dms", { error: err.message.slice(0, 200) });
    }
  }
  if (await claimTurn(db, "proximaCalidad", INTERVALOS.calidad, now, force.includes("calidad"))) {
    try {
      const st = await db.collection("state").findOne({ _id: "gerente" });
      const q = await quality({ db, since: st?.calidadDesde ? new Date(st.calidadDesde) : undefined, now, callClaude });
      await db.collection("state").updateOne({ _id: "gerente" }, { $set: { calidadDesde: now } });
      if (q.revisado) {
        nuevos.push(...(await syncFindings(db, q.problemas, { now })));
        await db.collection("state").updateOne({ _id: "gerente" }, { $set: { calidad: { nota: q.nota, resumen: q.resumen, at: now, chats: q.chats, canal: q.canal } } });
        await registrar("calidad", { nota: q.nota, resumen: q.resumen, chats: q.chats, canal: q.canal, hallazgos: q.problemas.length });
      }
      hechos.calidad = q.revisado ? q.problemas.length : "nada nuevo";
    } catch (err) {
      hechos.calidad = `error: ${err.message}`;
      await registrar("calidad", { error: err.message.slice(0, 200) });
    }
  }
  // Cartelera y vigencia de lo aprendido: eventos cada hora; clasificar y archivar en cada revisión rápida.
  if (await claimTurn(db, "proximaEventos", INTERVALOS.eventos, now, force.includes("eventos"))) {
    try {
      const ev = await events({ db, now });
      hechos.eventos = { publicados: ev.publicados, nuevos: ev.nuevos.length, terminados: ev.terminados.length };
      const primeraVez = !(await db.collection("state").findOne({ _id: "gerente", eventosIniciados: true }));
      if (ev.nuevos.length && !primeraVez) {
        avisos.push(`📅 ${ev.nuevos.length === 1 ? "Se publicó un evento nuevo" : `Se publicaron ${ev.nuevos.length} eventos nuevos`} en TixPays: ${ev.nuevos.map((e) => e.nombre).join(", ")}. Tixy ya los puede informar.`);
      }
      if (primeraVez) await db.collection("state").updateOne({ _id: "gerente" }, { $set: { eventosIniciados: true } });
    } catch (err) {
      hechos.eventos = `error: ${err.message}`;
    }
  }
  if (hechos.rapida !== undefined || force.includes("vigencia")) {
    try {
      const c = await classify({ db, now, callClaude });
      const arch = await expire({ db, now });
      hechos.vigencia = { clasificados: c.clasificados, deEvento: c.deEvento, archivados: arch.length };
      if (arch.length) {
        const porEvento = {};
        for (const a of arch) (porEvento[a.evento || "evento terminado"] ||= []).push(a);
        avisos.push(`🗂 Archivé ${arch.length} cosa(s) aprendida(s) de eventos que ya terminaron, para que no se mezclen con los próximos:\n${
          Object.entries(porEvento).map(([ev, l]) => `• ${ev}: ${l.map((a) => `${BOTS[a.bot]?.nombre || a.bot} (${a.tipo}) "${a.texto}"`).join("; ")}`).join("\n")
        }\nSi alguna sigue sirviendo, decímelo y la vuelvo a activar.`);
      }
    } catch (err) {
      hechos.vigencia = `error: ${err.message}`;
    }
  }
  // Parte diario: una vez por día, desde las 9.
  const ar = argParts(now);
  if (ar.minutes >= 9 * 60) {
    const st = await db.collection("state").findOne({ _id: "gerente" });
    if (st?.ultimoParte !== ar.ymd) {
      const r = await db.collection("state").updateOne({ _id: "gerente", ultimoParte: { $ne: ar.ymd } }, { $set: { ultimoParte: ar.ymd } });
      if (r.modifiedCount) {
        const texto = await report({ db, now });
        await notify(texto).catch(() => {});
        await registrar("parte", { texto });
        hechos.parte = true;
      }
    }
  }
  if (nuevos.length) await notify(formatNuevos(nuevos)).catch((e) => console.warn("[Gerente] aviso:", e.message));
  for (const a of avisos) await notify(`🧑‍💼 Gerente\n\n${a}`).catch((e) => console.warn("[Gerente] aviso:", e.message));
  return { ...hechos, nuevos: nuevos.length };
};

export const resolveFinding = async (db, ref, { estado = "resuelto", por = "Ale", now = new Date() } = {}) => {
  const r = String(ref || "").trim().replace(/^\[|\]$/g, "");
  const col = db.collection("gerente_hallazgos");
  const h = (await col.findOne({ _id: r })) || (await col.findOne({ corto: r, estado: "abierto" })) || (await col.findOne({ corto: r }));
  if (!h) return null;
  await col.updateOne({ _id: h._id }, { $set: { estado, resueltoAt: now, resueltoPor: por } });
  return h;
};

