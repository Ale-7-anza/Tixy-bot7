// El Gerente por Telegram: Ale le escribe al bot de avisos y el Gerente coordina a cada sector
// (Tixy, Canal, Creativo, Seguimiento) y le cuenta cómo vienen. Solo responde al chat de TELEGRAM_CHAT_ID.
import { ObjectId } from "mongodb";
import { getBotDb, rememberSent } from "./db.js";
import { callClaudeDefault } from "./agent.js";
import { searchEvents } from "./publicapi.js";
import { sendInstagramText } from "./meta.js";
import { setGlobalPause, isGloballyPaused, listNotes } from "./settings.js";
import { buildCanalMessage } from "./canal.js";
import { apiGet } from "./publicapi.js";
import { waitUntil } from "@vercel/functions";
import { startIdeas, runIdeasJob, telegramDelivery } from "./ideas.js";
import { runGerente, resolveFinding, scoreSectores, porGravedad, SECTORES } from "./gerente.js";
import { sendTo, getOficina } from "./telegram.js";
import { eventoFields } from "./vigencia.js";
import { restoreItem, archivedItems } from "./training.js";

const MAX_ROUNDS = 6;
const HISTORY = 12;

const SYSTEM = `Sos el Gerente de la oficina de TixPays y hablás por Telegram con Ale, el dueño. La oficina tiene un bot por sector:
- Tixy (Atención al cliente): responde los DMs de Instagram y deriva casos.
- Canal (Comunicación): prepara los mensajes del canal de difusión.
- Creativo (Contenido): ideas, guiones, captions y piezas.
- Seguimiento (Recupero): recordatorios a quien no terminó la compra.
Tu trabajo: pasarle cada pedido de Ale al sector que corresponde (con tus herramientas) y controlar que cada uno haga bien su trabajo. Vos revisás solo cada pocos minutos y le avisás a Ale de los problemas; él te puede preguntar cómo viene la oficina, pedir una revisión ya, marcar pendientes como resueltos o aplicar tus sugerencias.
Español rioplatense, corto y claro, como un gerente que reporta: primero lo importante. Confirmá lo que hiciste en una o dos líneas. Si algo es ambiguo (por ejemplo, a qué cliente responder), preguntá antes de actuar.
- Cómo viene todo / pendientes / problemas: usá oficina_estado. Revisión inmediata: revisar_ahora.
- Vigencia: todos los días revisás la cartelera publicada en TixPays (cartelera). Lo que los bots aprenden de un evento puntual se archiva solo cuando el evento termina, para que no se mezcle con el próximo; lo general queda siempre. Si Ale quiere recuperar algo archivado: archivados_listar y archivado_reactivar.
- Pendientes: hallazgo_resolver (o descartar si Ale dice que no es un problema). "Aplicá [código]": hallazgo_aplicar, que suma la sugerencia como indicación para Tixy.
- Mensajes del canal de difusión: usá canal_reescribir con lo que pida. Después de reescribir, no repitas el texto: el texto nuevo se le manda aparte, listo para copiar.
- Indicaciones para los DMs: usá nota_agregar con el texto claro y en tercera persona ("Las puertas abren a las 23"). Para ver o borrar: nota_listar y nota_borrar.
- Responder a un cliente: usá responder_cliente con el texto EXACTO que Ale te dicta (corregí solo ortografía si hace falta, no cambies el sentido). Si no dice a quién, usá el caso abierto más reciente y aclaralo.
- Pausas: bot_pausar / bot_reactivar, para todo el bot o para un usuario.
- Ideas de contenido (reels, carruseles, captions, piezas): usá ideas_generar con el tema o evento que pida. Tarda 1 o 2 minutos y las ideas le llegan aparte: vos solo confirmá que ya las está preparando el Creativo.
- Nunca inventes datos. No muestres tokens ni claves.
- En el historial, lo que ya hiciste figura entre [Hecho: ...]. Eso YA está hecho: no lo repitas ni lo vuelvas a mandar salvo que Ale te lo pida explícitamente ("mandalo de nuevo"). No te disculpes por cosas anteriores ni digas que antes no lo habías hecho.
- Si Ale solo comenta o agradece ("ok", "gracias", "listo"), respondé corto y no ejecutes nada.`;

const TOOLS = [
  { name: "oficina_estado", description: "Cómo viene cada sector de la oficina según tus revisiones: puntaje, pendientes abiertos (con código, sector, gravedad y sugerencia) y última nota de calidad de Tixy.", input_schema: { type: "object", properties: {} } },
  { name: "revisar_ahora", description: "Corre ya todas tus revisiones (sistema, casos, canal, Creativo, DMs sin respuesta y calidad de las respuestas). El resultado le llega a Ale aparte en 1 o 2 minutos.", input_schema: { type: "object", properties: {} } },
  { name: "hallazgo_resolver", description: "Cierra un pendiente por su código de 5 caracteres. descartar=true si Ale dice que no es un problema (no vuelve a avisar).", input_schema: { type: "object", properties: { codigo: { type: "string" }, descartar: { type: "boolean" } }, required: ["codigo"] } },
  { name: "hallazgo_aplicar", description: "Suma la sugerencia de un pendiente de calidad como indicación para Tixy y lo cierra.", input_schema: { type: "object", properties: { codigo: { type: "string" } }, required: ["codigo"] } },
  { name: "estado", description: "Estado del sector Atención (Tixy): si está pausado, DMs respondidos hoy, casos abiertos, chats en pausa e indicaciones vigentes.", input_schema: { type: "object", properties: {} } },
  { name: "casos_abiertos", description: "Lista los casos derivados sin resolver (id corto, usuario, motivo, último mensaje).", input_schema: { type: "object", properties: {} } },
  { name: "caso_resolver", description: "Marca un caso como resuelto.", input_schema: { type: "object", properties: { caso: { type: "string", description: "id corto (5 caracteres) o usuario de Instagram" } }, required: ["caso"] } },
  {
    name: "responder_cliente",
    description: "Manda un DM por Instagram a un cliente (de parte del equipo). El bot queda en pausa en ese chat para que siga el equipo.",
    input_schema: { type: "object", properties: { destino: { type: "string", description: "usuario de Instagram (@...) o id corto de caso" }, texto: { type: "string" }, reenviar: { type: "boolean", description: "true solo si Ale pide explícitamente mandar de nuevo el mismo mensaje" } }, required: ["destino", "texto"] },
  },
  { name: "bot_pausar", description: "Pausa a Tixy. Sin usuario: pausa todos los DMs. Con usuario: solo ese chat.", input_schema: { type: "object", properties: { usuario: { type: "string" } } } },
  { name: "bot_reactivar", description: "Reactiva a Tixy. Sin usuario: todo el bot. Con usuario: solo ese chat.", input_schema: { type: "object", properties: { usuario: { type: "string" } } } },
  { name: "nota_agregar", description: "Agrega una indicación que Tixy aplica en los DMs desde ahora. Si es de un evento puntual, pasá evento: se archiva sola cuando termina.", input_schema: { type: "object", properties: { texto: { type: "string" }, evento: { type: "string", description: "nombre o id del evento si vale solo para ese evento; vacío si es general" } }, required: ["texto"] } },
  { name: "archivados_listar", description: "Lo aprendido por los bots que se archivó porque su evento ya pasó (últimos 30 días), numerado.", input_schema: { type: "object", properties: {} } },
  { name: "archivado_reactivar", description: "Vuelve a activar algo archivado (queda como general, sin vencimiento). Número de archivados_listar.", input_schema: { type: "object", properties: { numero: { type: "integer" } }, required: ["numero"] } },
  { name: "cartelera", description: "Eventos que conoce el Gerente según la página de TixPays: próximos, recién publicados y terminados, con lo aprendido que vence con cada uno.", input_schema: { type: "object", properties: {} } },
  { name: "nota_listar", description: "Lista las indicaciones vigentes con su número.", input_schema: { type: "object", properties: {} } },
  { name: "nota_borrar", description: "Borra una indicación por su número (de nota_listar) o todas.", input_schema: { type: "object", properties: { numero: { type: "integer" }, todas: { type: "boolean" } } } },
  { name: "canal_ultimo", description: "Muestra el último mensaje del canal de difusión que preparó Tixy.", input_schema: { type: "object", properties: {} } },
  {
    name: "canal_reescribir",
    description: "Reescribe el último mensaje del canal con los cambios pedidos (más corto, otro llamado a la acción, otro enfoque, otro evento). Se le manda a Ale la versión nueva para copiar.",
    input_schema: { type: "object", properties: { cambios: { type: "string" } }, required: ["cambios"] },
  },
  { name: "eventos", description: "Eventos publicados (para saber nombres e ids).", input_schema: { type: "object", properties: {} } },
  {
    name: "ideas_generar",
    description: "Le pide al Creativo ideas de contenido para Instagram (formato, gancho, guion o slides, caption) y una pieza visual para la principal. Llegan aparte en 1 o 2 minutos.",
    input_schema: { type: "object", properties: { tema: { type: "string", description: "lo que pide Ale, ej: 'reel para SABROSO' o 'algo para productoras'. Vacío si no especifica" }, evento_id: { type: "string", description: "id_interno o evento_id de la herramienta eventos, si pide un evento puntual" }, cantidad: { type: "integer", description: "1 a 5, por defecto 3" } } },
  },
  { name: "cupon", description: "Activa o quita un cupón para los recordatorios de compra de un evento.", input_schema: { type: "object", properties: { evento_id: { type: "string", description: "el id_interno que devuelve la herramienta eventos" }, cupon: { type: "string", description: "vacío para quitarlo" } }, required: ["evento_id"] } },
];

const norm = (u) => String(u || "").trim().replace(/^@/, "").toLowerCase();
const shortId = (id) => String(id).slice(-5);

const findCase = async (db, ref) => {
  const r = norm(ref);
  const open = await db.collection("alerts").find({ resolved: { $ne: true } }).sort({ createdAt: -1 }).limit(50).toArray();
  return open.find((a) => shortId(a._id) === r) || open.find((a) => norm(a.profileName) === r) || null;
};

const findChat = async (db, ref) => {
  const r = norm(ref);
  const c = await findCase(db, r);
  if (c) return { channel: c.channel, userId: c.userId, profileName: c.profileName, caso: c };
  const convo = await db.collection("conversations").findOne({ $or: [{ profileName: new RegExp(`^${r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }, { userId: r }] });
  return convo ? { channel: convo.channel, userId: convo.userId, profileName: convo.profileName } : null;
};

export const createAdminTools = ({ getDb = getBotDb, send = sendInstagramText, reply = async () => {}, build = buildCanalMessage, now = () => new Date(), background = waitUntil, ideas = { startIdeas, runIdeasJob }, gerente = runGerente } = {}) =>
  async (name, input = {}) => {
    const db = await getDb();
    switch (name) {
      case "estado": {
        const hoy = new Date(now()); hoy.setHours(0, 0, 0, 0);
        const [pausado, casos, pausados, notas, respondidos] = await Promise.all([
          isGloballyPaused(async () => db),
          db.collection("alerts").countDocuments({ resolved: { $ne: true } }),
          db.collection("conversations").find({ humanTakeover: true }).project({ profileName: 1, userId: 1 }).toArray(),
          listNotes(async () => db),
          db.collection("conversations").countDocuments({ lastBotReplyAt: { $gte: hoy } }),
        ]);
        return { bot_pausado: pausado, chats_respondidos_hoy: respondidos, casos_abiertos: casos, chats_en_pausa: pausados.map((p) => p.profileName || p.userId), indicaciones: notas.map((n) => n.texto) };
      }
      case "casos_abiertos": {
        const list = await db.collection("alerts").find({ resolved: { $ne: true } }).sort({ createdAt: -1 }).limit(15).toArray();
        return list.map((a) => ({ caso: shortId(a._id), usuario: a.profileName ? `@${a.profileName}` : a.userId, motivo: a.motivo, ultimo_mensaje: a.ultimoMensaje, cuando: a.createdAt }));
      }
      case "caso_resolver": {
        const c = await findCase(db, input.caso);
        if (!c) return { error: "No encontré ese caso abierto" };
        await db.collection("alerts").updateOne({ _id: c._id }, { $set: { resolved: true, resolvedAt: now() } });
        return { ok: true, caso: shortId(c._id), usuario: c.profileName };
      }
      case "responder_cliente": {
        const chat = await findChat(db, input.destino);
        if (!chat) return { error: "No encontré a ese cliente entre los chats del bot" };
        if (chat.channel !== "instagram") return { error: "Por ahora solo puedo responder por Instagram" };
        const texto = String(input.texto || "").trim();
        if (!texto) return { error: "Falta el texto" };
        // No mandar dos veces lo mismo al mismo cliente.
        const prev = await db.collection("conversations").findOne({ channel: chat.channel, userId: chat.userId });
        const dup = (prev?.messages || []).some((m) => m.content === `(Equipo) ${texto}` && now() - new Date(m.at) < 30 * 60e3);
        if (dup && !input.reenviar) return { ok: true, ya_enviado: true, nota: "Ese mensaje ya se le había mandado; no lo reenvié." };
        try {
          const mids = await send(chat.userId, texto);
          await rememberSent(mids).catch(() => {});
        } catch (err) {
          return { error: `Instagram no lo dejó enviar (puede haber pasado la ventana de 24 h): ${String(err.message).slice(0, 150)}` };
        }
        await db.collection("conversations").updateOne(
          { channel: chat.channel, userId: chat.userId },
          {
            $set: { humanTakeover: true, takeoverAt: now(), takeoverReason: "Responde el equipo desde Telegram" },
            $push: { messages: { $each: [{ role: "assistant", content: `(Equipo) ${texto}`, at: now() }], $slice: -60 } },
          },
          { upsert: true }
        );
        return { ok: true, enviado_a: chat.profileName ? `@${chat.profileName}` : chat.userId, nota: "Tixy queda en pausa en ese chat 12 h." };
      }
      case "bot_pausar":
      case "bot_reactivar": {
        const pausar = name === "bot_pausar";
        if (!input.usuario) {
          await setGlobalPause(pausar, async () => db);
          return { ok: true, todo_el_bot: pausar ? "pausado" : "activo" };
        }
        const chat = await findChat(db, input.usuario);
        if (!chat) return { error: "No encontré ese chat" };
        await db.collection("conversations").updateOne(
          { channel: chat.channel, userId: chat.userId },
          pausar ? { $set: { humanTakeover: true, takeoverAt: now(), takeoverReason: "Pausado desde Telegram" } } : { $set: { humanTakeover: false, resumedAt: now() } },
          { upsert: true }
        );
        return { ok: true, chat: chat.profileName || chat.userId, estado: pausar ? "pausado 12 h" : "activo" };
      }
      case "nota_agregar": {
        const texto = String(input.texto || "").trim().slice(0, 400);
        if (!texto) return { error: "Falta el texto" };
        const extra = input.evento ? await eventoFields(db, input.evento) : {};
        if (input.evento && !extra.evento) return { error: `No encontré el evento "${input.evento}" en la cartelera` };
        await db.collection("notas").insertOne({ bot: "tixy", texto, activa: true, createdAt: now(), origen: "telegram", ...extra });
        return { ok: true, vigentes: (await listNotes(async () => db)).length, ...(extra.evento ? { solo_para: extra.evento.nombre, se_archiva: extra.venceAt } : {}) };
      }
      case "archivados_listar":
        return (await archivedItems(db, now())).map((a, i) => ({ numero: i + 1, bot: a.bot, tipo: a.tipo, evento: a.evento, texto: a.texto, archivado: a.at }));
      case "archivado_reactivar": {
        const a = (await archivedItems(db, now()))[Number(input.numero) - 1];
        if (!a) return { error: "No existe ese número" };
        await restoreItem(db, a.tipo, a.id, { autor: "Gerente" });
        return { ok: true, reactivado: a.texto, bot: a.bot };
      }
      case "cartelera": {
        const t = now().getTime();
        const evs = await db.collection("eventos_conocidos").find({ fecha: { $gte: new Date(t - 7 * 86400e3) } }).sort({ fecha: 1 }).limit(25).toArray();
        const atados = {};
        for (const c of ["notas", "correcciones", "conocimiento"]) {
          for (const d of await db.collection(c).find({ activa: true, "evento.id": { $exists: true } }).toArray()) atados[d.evento.id] = (atados[d.evento.id] || 0) + 1;
        }
        return evs.map((e) => ({ evento: e.nombre, fecha: e.fecha, lugar: e.lugar, publicado: e.publicado !== false, terminado: Boolean(e.terminado), cosas_aprendidas_de_este_evento: atados[String(e._id)] || 0 }));
      }
      case "nota_listar":
        return (await listNotes(async () => db)).map((n, i) => ({ numero: i + 1, texto: n.texto }));
      case "nota_borrar": {
        const notas = await listNotes(async () => db);
        const target = input.todas ? notas : [notas[Number(input.numero) - 1]].filter(Boolean);
        if (!target.length) return { error: "No existe esa indicación" };
        await db.collection("notas").updateMany({ _id: { $in: target.map((n) => n._id) } }, { $set: { activa: false, removedAt: now() } });
        return { ok: true, borradas: target.map((n) => n.texto) };
      }
      case "canal_ultimo": {
        const last = await db.collection("canal").find({ texto: { $exists: true } }).sort({ at: -1 }).limit(1).toArray();
        return last[0] ? { tipo: last[0].tipo, evento: last[0].evento, texto: last[0].texto, encuesta: last[0].encuesta || null } : { error: "Todavía no hay mensajes del canal" };
      }
      case "canal_reescribir": {
        const [last] = await db.collection("canal").find({ texto: { $exists: true } }).sort({ at: -1 }).limit(1).toArray();
        if (!last) return { error: "Todavía no hay mensajes del canal para reescribir" };
        const events = (await apiGet("/api/events/public")) || [];
        const evento = events.find((e) => e.name === last.evento) || events[0];
        if (!evento) return { error: "No hay eventos publicados" };
        const msg = await build({ tipo: last.tipo, evento }, {
          previos: [],
          extra: `Versión anterior:\n${last.texto}\n\nCambios que pide Ale: ${input.cambios}`,
        });
        await db.collection("canal").updateOne({ _id: last._id }, { $set: { texto: msg.texto, encuesta: msg.encuesta, editadoAt: now() } });
        await reply(msg.texto);
        if (msg.encuesta?.pregunta) await reply(`📊 Encuesta:\n${msg.encuesta.pregunta}\n${(msg.encuesta.opciones || []).map((o) => `• ${o}`).join("\n")}`);
        return { ok: true, nota: "Texto nuevo enviado aparte para copiar." };
      }
      case "eventos":
        return searchEvents({});
      case "oficina_estado": {
        const abiertos = (await db.collection("gerente_hallazgos").find({ estado: "abierto" }).toArray()).sort(porGravedad).slice(0, 20);
        const st = await db.collection("state").findOne({ _id: "gerente" });
        const puntajes = scoreSectores(abiertos);
        return {
          sectores: Object.entries(SECTORES).map(([id, s]) => ({ sector: s.nombre, bot: s.bot, ...puntajes[id] })),
          pendientes: abiertos.map((h) => ({ codigo: h.corto, sector: SECTORES[h.sector]?.bot || h.sector, gravedad: h.severidad, titulo: h.titulo, detalle: h.detalle, sugerencia: h.sugerencia || null })),
          calidad_tixy: st?.calidad ? { nota: st.calidad.nota, resumen: st.calidad.resumen, cuando: st.calidad.at } : null,
          ultima_revision: st?.lastRunAt || null,
        };
      }
      case "revisar_ahora": {
        background((async () => {
          const out = await gerente({ getDb: async () => db, force: ["rapida", "dms", "calidad"], notify: reply, autor: "Telegram" });
          if (!out.nuevos) {
            const abiertos = await db.collection("gerente_hallazgos").countDocuments({ estado: "abierto" });
            await reply(`🧑‍💼 Revisé todos los sectores: nada nuevo.${abiertos ? ` Siguen ${abiertos} pendiente(s) de antes.` : " Todo en orden. 👌"}`);
          }
        })().catch((e) => reply(`No pude terminar la revisión: ${e.message}`)));
        return { ok: true, nota: "Revisión en marcha; el resultado llega aparte." };
      }
      case "hallazgo_resolver": {
        const h = await resolveFinding(db, input.codigo, { estado: input.descartar ? "descartado" : "resuelto", por: "Ale (Telegram)", now: now() });
        return h ? { ok: true, titulo: h.titulo, estado: input.descartar ? "descartado" : "resuelto" } : { error: "No encontré ese código" };
      }
      case "hallazgo_aplicar": {
        const h = await db.collection("gerente_hallazgos").findOne({ corto: String(input.codigo || "").trim().replace(/^\[|\]$/g, "") });
        if (!h?.sugerencia) return { error: "Ese pendiente no tiene una sugerencia para aplicar" };
        await db.collection("notas").insertOne({ bot: "tixy", texto: h.sugerencia, activa: true, createdAt: now(), origen: "Gerente" });
        await resolveFinding(db, h._id, { por: "Sugerencia aplicada", now: now() });
        return { ok: true, indicacion: h.sugerencia };
      }
      case "ideas_generar": {
        const id = await ideas.startIdeas({ tema: input.tema || "", eventoId: input.evento_id || "", cantidad: input.cantidad || 3, origen: "telegram", autor: "Telegram" }, { getDb: async () => db });
        const enGrupo = Boolean((await getOficina(async () => db))?.topics?.creativo);
        background(ideas.runIdeasJob(id, { getDb: async () => db, deliver: telegramDelivery(enGrupo ? sendTo("creativo") : reply) }));
        return { ok: true, nota: enGrupo ? "El Creativo ya está trabajando; las manda en su tema en 1 o 2 minutos." : "El Creativo ya está trabajando; las ideas llegan aparte en 1 o 2 minutos." };
      }
      case "cupon": {
        const id = String(input.evento_id || "");
        if (!input.cupon) {
          await db.collection("promos").updateOne({ _id: id }, { $set: { activo: false, updatedAt: now() } });
          return { ok: true, cupon: "quitado" };
        }
        await db.collection("promos").updateOne({ _id: id }, { $set: { cupon: String(input.cupon).slice(0, 40), activo: true, updatedAt: now() } }, { upsert: true });
        return { ok: true, cupon: input.cupon };
      }
      default:
        return { error: "herramienta desconocida" };
    }
  };

/**
 * Conversación con herramientas y memoria corta (la usan el Gerente y cada bot en su tema de Telegram).
 * key: dónde se guarda el historial. Lo que se ejecutó queda anotado como [Hecho: ...] para no repetirlo.
 */
export const chatLoop = async ({ db, key, system, tools, run, text, lectura = [], callClaude = callClaudeDefault, autor = "" }) => {
  const state = (await db.collection("admin").findOne({ _id: key })) || { messages: [] };
  const history = (state.messages || []).slice(-HISTORY).map((m) => ({ role: m.role, content: m.content }));
  while (history.length && history[0].role !== "user") history.shift();
  const entrada = `${autor ? `[${autor}] ` : ""}${String(text).slice(0, 3000)}`;
  const messages = [...history, { role: "user", content: entrada }];

  let answer = "";
  const hechos = [];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await callClaude({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 900, system, tools, messages });
    messages.push({ role: "assistant", content: res.content });
    const uses = (res.content || []).filter((b) => b.type === "tool_use");
    if (res.stop_reason !== "tool_use" || !uses.length) {
      answer = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      break;
    }
    const results = [];
    for (const u of uses) {
      let out;
      try { out = await run(u.name, u.input || {}); } catch (err) { out = { error: String(err.message).slice(0, 200) }; }
      if (!lectura.includes(u.name)) {
        const detalle = u.name === "responder_cliente" ? ` a ${u.input?.destino}: "${String(u.input?.texto || "").slice(0, 120)}"` : u.input && Object.keys(u.input).length ? ` ${JSON.stringify(u.input).slice(0, 160)}` : "";
        hechos.push(`${u.name}${detalle} → ${out?.error ? `error: ${out.error}` : out?.ya_enviado ? "ya estaba enviado" : "ok"}`);
      }
      results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out).slice(0, 6000) });
    }
    messages.push({ role: "user", content: results });
  }
  if (!answer) answer = "Listo.";

  await db.collection("admin").updateOne(
    { _id: key },
    { $push: { messages: { $each: [
      { role: "user", content: entrada },
      { role: "assistant", content: hechos.length ? `${answer}\n[Hecho: ${hechos.join(" | ")}]` : answer },
    ], $slice: -40 } } },
    { upsert: true }
  );
  return answer;
};

/** Procesa un mensaje para el Gerente y devuelve la respuesta para Telegram. */
export const handleAdminMessage = async (text, { getDb = getBotDb, callClaude = callClaudeDefault, runTool, reply, autor = "" } = {}) => {
  const db = await getDb();
  const run = runTool || createAdminTools({ getDb: async () => db, reply });
  return chatLoop({
    db, key: "chat", system: SYSTEM, tools: TOOLS, run, text, callClaude, autor,
    lectura: ["estado", "casos_abiertos", "nota_listar", "canal_ultimo", "eventos", "oficina_estado"],
  });
};
