// API del panel de control. Todas las rutas (salvo login y setup) exigen sesión.
import { ObjectId, Binary } from "mongodb";
import { getBotDb, rememberSent } from "../../../../lib/db.js";
import {
  json, requireUser, isPanelRequest, logAction, hashPassword, verifyPassword,
  createSessionToken, sessionCookie, clearCookie,
} from "../../../../lib/panel/auth.js";
import { moduleStatuses, MODULES, CLAUDE_TASKS } from "../../../../lib/panel/registry.js";
import { nextRun } from "../../../../lib/panel/cron.js";
import { listNotes, isGloballyPaused } from "../../../../lib/settings.js";
import { apiGet, searchEvents } from "../../../../lib/publicapi.js";
import { upcomingSlots, buildCanalMessage, canalEnabled } from "../../../../lib/canal.js";
import { sendInstagramText } from "../../../../lib/meta.js";
import { takeoverActive } from "../../../../lib/agent.js";
import { waitUntil } from "@vercel/functions";
import { startIdeas, runIdeasJob, redesignPiece, getPiece, listReferences, bytes, PASOS, MAX_REFS } from "../../../../lib/ideas.js";
import { higgsfieldEnabled } from "../../../../lib/higgsfield.js";
import { listCarpetas, addMaterial, updateMaterial, removeMaterial, replaceMaterialData, TIPOS as TIPOS_MATERIAL, CARPETA_MARCA } from "../../../../lib/material.js";
import { restoreItem } from "../../../../lib/training.js";
import { eventoFields } from "../../../../lib/vigencia.js";
import { BOTS, esBot, addNote, addCorrection, saveKnowledge, removeItem, trainingSummary, loadTraining, listNotes as notasDe, listCorrections, listKnowledge } from "../../../../lib/training.js";
import { simulateReply } from "../../../../lib/agent.js";
import { runGerente, resolveFinding, scoreSectores, porGravedad, SECTORES, INTERVALOS } from "../../../../lib/gerente.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const convoId = (c) => `${c.channel}:${c.userId}`;
const parseConvoId = (id) => {
  const [channel, ...rest] = String(id || "").split(":");
  return { channel, userId: rest.join(":") };
};
const toDate = (d) => (d ? new Date(d).toISOString() : null);
const preview = (msgs = []) => {
  const last = msgs[msgs.length - 1];
  return last ? { rol: last.role, texto: String(last.content || "").slice(0, 140), at: toDate(last.at) } : null;
};

// ---------- Rutas públicas ----------
async function login(req) {
  const { usuario, password } = await req.json().catch(() => ({}));
  const db = await getBotDb();
  const u = String(usuario || "").trim().toLowerCase();
  const since = new Date(Date.now() - 15 * 60e3);
  const fails = await db.collection("panel_logins").countDocuments({ usuario: u, ok: false, at: { $gte: since } });
  if (fails >= 5) return json({ error: "Demasiados intentos. Probá de nuevo en 15 minutos." }, 429);
  const user = await db.collection("panel_users").findOne({ usuario: u, activo: true });
  const ok = Boolean(user && verifyPassword(password, user.hash));
  await db.collection("panel_logins").insertOne({ usuario: u, ok, at: new Date() });
  if (!ok) return json({ error: "Usuario o contraseña incorrectos" }, 401);
  await db.collection("panel_users").updateOne({ _id: user._id }, { $set: { lastLoginAt: new Date() } });
  await logAction(db, user, "Inició sesión");
  return json({ ok: true }, 200, { "set-cookie": sessionCookie(createSessionToken(user)) });
}

async function setupInfo() {
  const db = await getBotDb();
  return json({ necesitaSetup: (await db.collection("panel_users").countDocuments({})) === 0 });
}

async function setup(req) {
  const { token, nombre, usuario, password } = await req.json().catch(() => ({}));
  const expected = (process.env.POLL_TOKEN || "").trim();
  if (!expected || token !== expected) return json({ error: "La clave de instalación no es correcta" }, 401);
  const db = await getBotDb();
  if ((await db.collection("panel_users").countDocuments({})) > 0) return json({ error: "El panel ya está configurado" }, 409);
  const u = String(usuario || "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(u)) return json({ error: "Usuario: 3 a 30 letras, números, punto o guion" }, 400);
  if (String(password || "").length < 8) return json({ error: "La contraseña tiene que tener al menos 8 caracteres" }, 400);
  const doc = { usuario: u, nombre: String(nombre || u).slice(0, 40), rol: "admin", hash: hashPassword(password), activo: true, createdAt: new Date() };
  const ins = await db.collection("panel_users").insertOne(doc);
  await db.collection("panel_users").createIndex({ usuario: 1 }, { unique: true }).catch(() => {});
  await logAction(db, doc, "Creó el panel");
  return json({ ok: true }, 200, { "set-cookie": sessionCookie(createSessionToken({ ...doc, _id: ins.insertedId })) });
}

// ---------- Lectura ----------
const GET_ROUTES = {
  async me({ user }) { return { user }; },

  async overview({ db }) {
    const [modulos, actividad, casos] = await Promise.all([
      moduleStatuses(db),
      db.collection("panel_audit").find({}).sort({ at: -1 }).limit(12).toArray(),
      db.collection("alerts").find({ resolved: { $ne: true } }).sort({ createdAt: -1 }).limit(5).toArray(),
    ]);
    return {
      modulos,
      casos: casos.map((a) => ({ id: String(a._id), usuario: a.profileName || a.userId, motivo: a.motivo, urgencia: a.urgencia, at: toDate(a.createdAt), conversacion: convoId(a) })),
      actividad: actividad.map((a) => ({ at: toDate(a.at), nombre: a.nombre, accion: a.accion, detalle: a.detalle })),
    };
  },

  async conversaciones({ db, url }) {
    const filtro = url.searchParams.get("filtro") || "todas";
    const q = (url.searchParams.get("q") || "").trim().toLowerCase();
    const query = filtro === "pausadas" ? { humanTakeover: true } : {};
    const rows = await db.collection("conversations").find(query).sort({ updatedAt: -1 }).limit(80).toArray();
    const open = await db.collection("alerts").find({ resolved: { $ne: true } }).toArray();
    const withCase = new Set(open.map(convoId));
    return {
      conversaciones: rows
        .filter((c) => !q || String(c.profileName || c.userId).toLowerCase().includes(q))
        .filter((c) => filtro !== "casos" || withCase.has(convoId(c)))
        .map((c) => ({
          id: convoId(c), canal: c.channel, usuario: c.profileName || c.userId,
          pausada: takeoverActive(c), caso: withCase.has(convoId(c)),
          ultimo: preview(c.messages), at: toDate(c.updatedAt || c.lastBotReplyAt),
        })),
    };
  },

  async conversacion({ db, url }) {
    const key = parseConvoId(url.searchParams.get("id"));
    const c = await db.collection("conversations").findOne(key);
    if (!c) return { error: "No existe esa conversación", status: 404 };
    const casos = await db.collection("alerts").find({ ...key, resolved: { $ne: true } }).toArray();
    return {
      id: convoId(c), canal: c.channel, usuario: c.profileName || c.userId,
      pausada: takeoverActive(c), motivoPausa: c.takeoverReason || null,
      casos: casos.map((a) => ({ id: String(a._id), motivo: a.motivo, urgencia: a.urgencia, at: toDate(a.createdAt) })),
      mensajes: (c.messages || []).map((m) => ({ rol: m.role, texto: m.content, at: toDate(m.at) })),
    };
  },

  async casos({ db, url }) {
    const ver = url.searchParams.get("ver") === "resueltos";
    const rows = await db.collection("alerts").find(ver ? { resolved: true } : { resolved: { $ne: true } }).sort({ createdAt: -1 }).limit(60).toArray();
    return {
      casos: rows.map((a) => ({
        id: String(a._id), usuario: a.profileName || a.userId, canal: a.channel, motivo: a.motivo, urgencia: a.urgencia,
        ultimoMensaje: a.ultimoMensaje, at: toDate(a.createdAt), resuelto: Boolean(a.resolved), resueltoAt: toDate(a.resolvedAt),
        resueltoPor: a.resolvedBy || null, conversacion: convoId(a),
      })),
    };
  },

  async canal({ db }) {
    const events = (await apiGet("/api/events/public").catch(() => [])) || [];
    const historial = await db.collection("canal").find({ texto: { $exists: true } }).sort({ at: -1 }).limit(30).toArray();
    return {
      activo: canalEnabled(),
      proximos: upcomingSlots(new Date(), events, 10),
      historial: historial.map((c) => ({ id: c._id, tipo: c.tipo, evento: c.evento, texto: c.texto, encuesta: c.encuesta || null, at: toDate(c.at), editado: toDate(c.editadoAt), editadoPor: c.editadoPor || null })),
    };
  },

  async notas({ db }) {
    const notas = await listNotes(async () => db);
    return { notas: notas.map((n) => ({ id: String(n._id), texto: n.texto, at: toDate(n.createdAt), autor: n.autor || "Telegram" })) };
  },

  async seguimiento({ db }) {
    const [state, enviados, bajas, promos, eventos] = await Promise.all([
      db.collection("state").findOne({ _id: "followup" }),
      db.collection("followups").find({}).sort({ createdAt: -1 }).limit(30).toArray(),
      db.collection("optouts").countDocuments({}),
      db.collection("promos").find({ activo: true }).toArray(),
      searchEvents({}).catch(() => []),
    ]);
    return {
      instalado: Boolean(state), modo: state?.mode || "off", ultimo: toDate(state?.lastRunAt), resultado: state?.lastResult || null,
      bajas,
      enviados: enviados.map((f) => ({ evento: f.evento, primero: toDate(f.sent?.h1), segundo: toDate(f.sent?.h24), at: toDate(f.createdAt) })),
      promos: promos.map((p) => ({ eventoId: p._id, cupon: p.cupon })),
      eventos,
    };
  },

  async ideas({ db }) {
    const [rows, eventos] = await Promise.all([
      db.collection("ideas").find({}).sort({ createdAt: -1 }).limit(20).toArray(),
      searchEvents({}).catch(() => []),
    ]);
    const vencido = (r) => ["datos", "ideas", "pieza"].includes(r.estado) && Date.now() - new Date(r.updatedAt).getTime() > 6 * 60e3;
    const refs = await listReferences(db);
    return {
      imagenes: higgsfieldEnabled(),
      referencias: refs.map((r) => ({ id: String(r._id), nombre: r.nombre, nota: r.nota || "", logo: Boolean(r.logo), autor: r.autor, at: toDate(r.createdAt) })),
      maxReferencias: MAX_REFS,
      eventos: (Array.isArray(eventos) ? eventos : []).map((e) => ({ id: e.evento_id, nombre: e.nombre, fecha: e.fecha })),
      pedidos: rows.map((r) => {
        const estado = vencido(r) ? "error" : r.estado;
        return {
          id: String(r._id), tema: r.tema, eventoId: r.eventoId, autor: r.autor, origen: r.origen,
          estado, paso: PASOS[estado] || estado, at: toDate(r.createdAt), terminada: toDate(r.terminadaAt),
          error: estado === "error" ? r.error || "Tardó demasiado y se cortó. Probá de nuevo." : null,
          errorPieza: r.errorPieza || null,
          faltaMaterial: r.faltaMaterial || {},
          resumen: r.resultado?.resumen || "", ideas: r.resultado?.ideas || [],
          piezas: r.piezas || [], piezasEnCurso: r.piezasEnCurso || [], version: new Date(r.updatedAt || r.createdAt).getTime(),
        };
      }),
    };
  },

  async material({ db }) {
    const carpetas = await listCarpetas(db);
    return {
      tipos: TIPOS_MATERIAL, marca: CARPETA_MARCA,
      carpetas: carpetas.map((c) => ({
        id: c.id, nombre: c.nombre, tipos: c.tipos,
        items: c.items.map((m) => ({ id: String(m._id), tipo: m.tipo, nota: m.nota, nombre: m.nombre, autor: m.autor, origen: m.origen, at: toDate(m.createdAt), recorte: Boolean(m.sinFondo), v: new Date(m.recortadaAt || m.createdAt).getTime() })),
      })),
    };
  },

  async gerente({ db }) {
    const [abiertos, cerrados, revisiones, st] = await Promise.all([
      db.collection("gerente_hallazgos").find({ estado: "abierto" }).toArray(),
      db.collection("gerente_hallazgos").find({ estado: { $ne: "abierto" } }).sort({ resueltoAt: -1 }).limit(12).toArray(),
      db.collection("gerente_revisiones").find({ tipo: { $ne: "rapida" } }).sort({ at: -1 }).limit(14).toArray(),
      db.collection("state").findOne({ _id: "gerente" }),
    ]);
    abiertos.sort(porGravedad);
    const puntajes = scoreSectores(abiertos);
    const h = (x) => ({
      id: x._id, corto: x.corto, sector: x.sector, bot: SECTORES[x.sector]?.bot || x.sector, severidad: x.severidad,
      titulo: x.titulo, detalle: x.detalle, sugerencia: x.sugerencia || null, auto: x.auto !== false, veces: x.veces || 1,
      primera: toDate(x.primera), ultima: toDate(x.ultima), estado: x.estado, resueltoAt: toDate(x.resueltoAt), resueltoPor: x.resueltoPor || null,
      conversacion: x.ref?.userId ? `${x.ref.channel}:${x.ref.userId}` : null,
    });
    return {
      activo: Boolean(st?.lastPingAt || st?.lastRunAt) && Date.now() - new Date(st.lastPingAt || st.lastRunAt).getTime() < 20 * 60e3,
      revisando: Boolean(st?.revisandoHasta && new Date(st.revisandoHasta) > new Date()),
      ultima: toDate(st?.lastRunAt),
      proximas: { rapida: toDate(st?.proximaRapida), dms: toDate(st?.proximaDms), calidad: toDate(st?.proximaCalidad) },
      intervalos: Object.fromEntries(Object.entries(INTERVALOS).map(([k, v]) => [k, v / 60e3])),
      calidad: st?.calidad ? { nota: st.calidad.nota, resumen: st.calidad.resumen, at: toDate(st.calidad.at), chats: st.calidad.chats } : null,
      sectores: Object.entries(SECTORES).map(([id, s]) => ({ id, ...s, ...puntajes[id] })),
      abiertos: abiertos.map(h),
      cerrados: cerrados.map(h),
      revisiones: revisiones.map((r) => ({ tipo: r.tipo, at: toDate(r.at), autor: r.autor, nota: r.nota ?? null, resumen: r.resumen || null, hallazgos: r.hallazgos ?? null, error: r.error || null })),
    };
  },

  async entrenamiento({ db, url }) {
    const bot = esBot(url.searchParams.get("bot")) ? url.searchParams.get("bot") : "tixy";
    const [sum, conteos] = await Promise.all([
      trainingSummary(db, bot),
      Promise.all(Object.keys(BOTS).map(async (b) => {
        const [n, c, k] = await Promise.all([notasDe(db, b), listCorrections(db, b, 100), listKnowledge(db, b)]);
        return [b, n.length + c.length + k.length];
      })),
    ]);
    const conteo = Object.fromEntries(conteos);
    const vig = (d) => (d.evento?.nombre ? { evento: d.evento.nombre, venceAt: toDate(d.venceAt) } : {});
    const desc = ({ tipo, d }) => ({
      id: String(d._id), archivado: Boolean(d.archivado), evento: d.evento?.nombre || null,
      tipo, at: toDate(d.removedAt || d.createdAt), quitado: !d.activa, autor: d.removedAt ? d.removedBy || "" : d.autor || "",
      texto: tipo === "indicacion" ? d.texto : tipo === "correccion" ? d.bien : d.titulo,
    });
    return {
      bot,
      bots: Object.entries(BOTS).map(([id, b]) => ({ id, ...b, total: conteo[id] })),
      indicaciones: sum.notes.map((n) => ({ ...vig(n), id: String(n._id), texto: n.texto, autor: n.autor || (n.origen === "Gerente" ? "Gerente" : ""), origen: n.origen || "", at: toDate(n.createdAt) })),
      correcciones: sum.corrections.map((c) => ({ ...vig(c), id: String(c._id), contexto: c.contexto, mal: c.mal, bien: c.bien, porque: c.porque, autor: c.autor || "", origen: c.origen || "", at: toDate(c.createdAt), conversacion: c.ref?.conversacion || null })),
      conocimiento: sum.knowledge.map((k) => ({ ...vig(k), id: String(k._id), titulo: k.titulo, contenido: k.contenido, autor: k.autor || "", at: toDate(k.updatedAt || k.createdAt) })),
      historial: sum.historial.map(desc),
      puedeProbar: bot === "tixy",
    };
  },

  async tareas() {
    return { tareas: CLAUDE_TASKS.map((t) => ({ ...t, proxima: toDate(nextRun(t.cron)) })) };
  },

  async equipo({ db, user }) {
    if (user.rol !== "admin") return { usuarios: [], soloAdmin: true };
    const users = await db.collection("panel_users").find({}).sort({ createdAt: 1 }).toArray();
    return { usuarios: users.map((u) => ({ id: String(u._id), usuario: u.usuario, nombre: u.nombre, rol: u.rol, activo: u.activo, ultimoIngreso: toDate(u.lastLoginAt) })) };
  },

  async actividad({ db }) {
    const rows = await db.collection("panel_audit").find({}).sort({ at: -1 }).limit(100).toArray();
    return { actividad: rows.map((a) => ({ at: toDate(a.at), nombre: a.nombre, accion: a.accion, detalle: a.detalle })) };
  },

  async estadoBot({ db }) {
    return { pausado: await isGloballyPaused(async () => db), encendido: process.env.BOT_ENABLED === "true" };
  },
};

// ---------- Acciones ----------
const REF_MIMES = ["image/jpeg", "image/png", "image/webp"];
const POST_ROUTES = {
  async material({ db, user, body }) {
    try {
      if (body.accion === "subir") {
        await addMaterial(db, body, { autor: user.nombre, origen: "panel" });
        await logAction(db, user, "Subió material gráfico", `${body.carpeta} · ${TIPOS_MATERIAL[body.tipo] || "Otro"}`);
        return { ok: true };
      }
      if (body.accion === "editar") return (await updateMaterial(db, body.id, body)) ? { ok: true } : { error: "No existe", status: 404 };
      if (body.accion === "reemplazar") return (await replaceMaterialData(db, body.id, body)) ? { ok: true } : { error: "No existe", status: 404 };
      if (body.accion === "borrar") {
        if (!(await removeMaterial(db, body.id))) return { error: "No existe", status: 404 };
        await logAction(db, user, "Borró material gráfico", "");
        return { ok: true };
      }
    } catch (err) {
      return { error: err.message, status: 400 };
    }
    return { error: "Acción no válida", status: 400 };
  },
  async entrenamiento({ db, user, body }) {
    const bot = body.bot;
    if (!esBot(bot)) return { error: "Bot desconocido", status: 400 };
    const meta = { autor: user.nombre, origen: "panel" };
    const nombre = BOTS[bot].nombre;
    try {
      const extra = body.evento ? await eventoFields(db, body.evento) : {};
      if (body.accion === "reactivar") {
        if (!(await restoreItem(db, body.tipo, body.id, meta))) return { error: "No existe", status: 404 };
        await logAction(db, user, `Reactivó algo archivado de ${nombre}`, body.tipo);
        return { ok: true };
      }
      if (body.accion === "indicacion") {
        await addNote(db, bot, body.texto, { ...meta, extra });
        await logAction(db, user, `Le dio una indicación a ${nombre}`, String(body.texto).slice(0, 120));
        return { ok: true };
      }
      if (body.accion === "correccion") {
        await addCorrection(db, bot, { contexto: body.contexto, mal: body.mal, bien: body.bien, porque: body.porque, ref: body.ref }, { ...meta, extra });
        await logAction(db, user, `Corrigió a ${nombre}`, String(body.bien).slice(0, 120));
        return { ok: true };
      }
      if (body.accion === "conocimiento") {
        await saveKnowledge(db, bot, { id: body.id, titulo: body.titulo, contenido: body.contenido }, meta);
        await logAction(db, user, `${body.id ? "Actualizó" : "Le cargó"} conocimiento a ${nombre}`, body.titulo);
        return { ok: true };
      }
      if (body.accion === "quitar") {
        if (!(await removeItem(db, body.tipo, body.id, meta))) return { error: "No existe", status: 404 };
        await logAction(db, user, `Le sacó algo del entrenamiento a ${nombre}`, body.tipo);
        return { ok: true };
      }
      if (body.accion === "probar") {
        if (bot !== "tixy") return { error: "Por ahora solo se puede probar a Tixy", status: 400 };
        const mensaje = String(body.mensaje || "").trim().slice(0, 1000);
        if (!mensaje) return { error: "Escribí un mensaje de prueba", status: 400 };
        let training = await loadTraining(db, bot);
        const borrador = String(body.borrador || "").trim().slice(0, 400);
        if (borrador) training += `\n\nINDICACIÓN NUEVA (en prueba, aplicala): ${borrador}`;
        const out = await simulateReply({ text: mensaje, training });
        return { ok: true, ...out };
      }
    } catch (err) {
      return { error: err.message, status: 400 };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async gerente({ db, user, body }) {
    if (body.accion === "revisar") {
      const st = await db.collection("state").findOne({ _id: "gerente" });
      if (st?.revisandoHasta && new Date(st.revisandoHasta) > new Date()) return { error: "Ya hay una revisión en marcha", status: 409 };
      await db.collection("state").updateOne({ _id: "gerente" }, { $set: { revisandoHasta: new Date(Date.now() + 3 * 60e3) } }, { upsert: true });
      waitUntil(runGerente({ getDb: async () => db, force: ["rapida", "dms", "calidad"], autor: user.nombre })
        .catch((e) => console.warn("[Gerente] panel:", e.message))
        .finally(() => db.collection("state").updateOne({ _id: "gerente" }, { $unset: { revisandoHasta: "" } })));
      await logAction(db, user, "Le pidió una revisión al Gerente", "");
      return { ok: true };
    }
    if (body.accion === "resolver" || body.accion === "descartar") {
      const h = await resolveFinding(db, body.id, { estado: body.accion === "descartar" ? "descartado" : "resuelto", por: user.nombre });
      if (!h) return { error: "No existe ese pendiente", status: 404 };
      await logAction(db, user, body.accion === "descartar" ? "Descartó un pendiente del Gerente" : "Resolvió un pendiente del Gerente", h.titulo);
      return { ok: true };
    }
    if (body.accion === "aplicar") {
      const h = await db.collection("gerente_hallazgos").findOne({ _id: String(body.id || "") });
      if (!h?.sugerencia) return { error: "Ese pendiente no tiene sugerencia", status: 400 };
      await db.collection("notas").insertOne({ bot: "tixy", texto: h.sugerencia, activa: true, createdAt: new Date(), origen: "Gerente" });
      await resolveFinding(db, h._id, { por: "Sugerencia aplicada" });
      await logAction(db, user, "Aplicó una sugerencia del Gerente", h.sugerencia);
      return { ok: true };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async referencias({ db, user, body }) {
    const col = db.collection("ideas_referencias");
    if (body.accion === "subir") {
      if (!REF_MIMES.includes(body.mime)) return { error: "Subí una imagen JPG, PNG o WEBP", status: 400 };
      const data = Buffer.from(String(body.data || ""), "base64");
      if (!data.length || data.length > 3.5 * 1024 * 1024) return { error: "La imagen tiene que pesar menos de 3,5 MB", status: 400 };
      if ((await col.countDocuments({})) >= MAX_REFS) return { error: `Hay un máximo de ${MAX_REFS} referencias. Borrá alguna para sumar otra.`, status: 409 };
      const logo = Boolean(body.logo);
      if (logo) await col.updateMany({}, { $set: { logo: false } });
      await col.insertOne({ nombre: String(body.nombre || "Referencia").slice(0, 80), nota: String(body.nota || "").slice(0, 160), logo, mime: body.mime, data: new Binary(data), autor: user.nombre, createdAt: new Date() });
      await logAction(db, user, logo ? "Subió el logo para las piezas" : "Subió una referencia de estilo", body.nombre || "");
      return { ok: true };
    }
    if (!ObjectId.isValid(body.id)) return { error: "No existe esa referencia", status: 404 };
    const _id = new ObjectId(body.id);
    if (body.accion === "borrar") {
      await col.deleteOne({ _id });
      await logAction(db, user, "Borró una referencia de estilo", "");
      return { ok: true };
    }
    if (body.accion === "logo") {
      await col.updateMany({}, { $set: { logo: false } });
      if (body.logo) await col.updateOne({ _id }, { $set: { logo: true } });
      return { ok: true };
    }
    if (body.accion === "nota") {
      await col.updateOne({ _id }, { $set: { nota: String(body.nota || "").slice(0, 160) } });
      return { ok: true };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async ideas({ db, user, body }) {
    if (body.accion === "generar") {
      let id;
      try {
        id = await startIdeas({ tema: body.tema, eventoId: body.eventoId, cantidad: body.cantidad, origen: "panel", autor: user.nombre }, { getDb: async () => db });
      } catch (err) { return { error: err.message, status: 429 }; }
      waitUntil(runIdeasJob(id, { getDb: async () => db }));
      await logAction(db, user, "Pidió ideas de contenido", body.tema || "");
      return { ok: true, id };
    }
    if (body.accion === "pieza") {
      if (!ObjectId.isValid(body.id)) return { error: "No existe ese pedido", status: 404 };
      const _id = new ObjectId(body.id);
      const idx = Math.max(0, Number(body.idea) || 0);
      const job = await db.collection("ideas").findOne({ _id });
      if (!job?.resultado?.ideas?.[idx]) return { error: "No existe esa idea", status: 404 };
      if ((job.piezasEnCurso || []).includes(idx)) return { error: "Esa pieza ya se está diseñando", status: 409 };
      await db.collection("ideas").updateOne({ _id }, { $addToSet: { piezasEnCurso: idx }, $set: { updatedAt: new Date() } });
      waitUntil((async () => {
        try { await redesignPiece({ jobId: body.id, idx, cambios: body.cambios }, { getDb: async () => db }); }
        catch (err) { console.warn("[Ideas] pieza:", err.message); }
        await db.collection("ideas").updateOne({ _id }, { $pull: { piezasEnCurso: idx }, $set: { updatedAt: new Date() } });
      })());
      await logAction(db, user, body.cambios ? "Pidió otra versión de una pieza" : "Pidió una pieza", job.resultado.ideas[idx].titulo);
      return { ok: true };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async logout() { return { ok: true, _headers: { "set-cookie": clearCookie() } }; },

  async modulo({ db, user, body }) {
    const m = MODULES.find((x) => x.id === body.id);
    if (!m?.action || !(m.acciones || []).includes(body.accion)) return { error: "Acción no disponible", status: 400 };
    await m.action(db, body.accion);
    await logAction(db, user, `${body.accion === "pausar" ? "Pausó" : "Reactivó"} ${m.nombre}`);
    return { ok: true };
  },

  async conversacion({ db, user, body }) {
    const key = parseConvoId(body.id);
    const c = await db.collection("conversations").findOne(key);
    if (!c) return { error: "No existe esa conversación", status: 404 };
    const quien = c.profileName ? `@${c.profileName}` : c.userId;
    if (body.accion === "responder") {
      const texto = String(body.texto || "").trim();
      if (!texto) return { error: "Escribí un mensaje", status: 400 };
      if (c.channel !== "instagram") return { error: "Por ahora solo se puede responder por Instagram", status: 400 };
      try {
        await rememberSent(await sendInstagramText(c.userId, texto)).catch(() => {});
      } catch (err) {
        return { error: `Instagram no dejó enviarlo (¿pasaron más de 24 h desde su último mensaje?)`, status: 502 };
      }
      await db.collection("conversations").updateOne(key, {
        $set: { humanTakeover: true, takeoverAt: new Date(), takeoverReason: `Responde ${user.nombre} desde el panel`, updatedAt: new Date() },
        $push: { messages: { $each: [{ role: "assistant", content: `(Equipo · ${user.nombre}) ${texto}`, at: new Date() }], $slice: -60 } },
      });
      await logAction(db, user, `Respondió a ${quien}`, texto);
      return { ok: true };
    }
    if (body.accion === "pausar" || body.accion === "reactivar") {
      const pausar = body.accion === "pausar";
      await db.collection("conversations").updateOne(key, pausar
        ? { $set: { humanTakeover: true, takeoverAt: new Date(), takeoverReason: `Pausado por ${user.nombre}` } }
        : { $set: { humanTakeover: false, resumedAt: new Date() } });
      await logAction(db, user, `${pausar ? "Pausó" : "Reactivó"} a Tixy en el chat de ${quien}`);
      return { ok: true };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async caso({ db, user, body }) {
    if (!ObjectId.isValid(body.id)) return { error: "Caso inválido", status: 400 };
    const a = await db.collection("alerts").findOne({ _id: new ObjectId(body.id) });
    if (!a) return { error: "No existe ese caso", status: 404 };
    const reabrir = body.accion === "reabrir";
    await db.collection("alerts").updateOne({ _id: a._id }, reabrir
      ? { $set: { resolved: false }, $unset: { resolvedAt: "", resolvedBy: "" } }
      : { $set: { resolved: true, resolvedAt: new Date(), resolvedBy: user.nombre } });
    await logAction(db, user, `${reabrir ? "Reabrió" : "Resolvió"} el caso de ${a.profileName ? `@${a.profileName}` : a.userId}`, a.motivo);
    return { ok: true };
  },

  async canal({ db, user, body }) {
    const c = await db.collection("canal").findOne({ _id: body.id });
    if (!c) return { error: "No existe ese mensaje", status: 404 };
    if (body.accion === "editar") {
      const texto = String(body.texto || "").trim();
      if (!texto) return { error: "El texto no puede quedar vacío", status: 400 };
      await db.collection("canal").updateOne({ _id: c._id }, { $set: { texto, editadoAt: new Date(), editadoPor: user.nombre } });
      await logAction(db, user, "Editó un mensaje del canal", c.evento);
      return { ok: true, texto };
    }
    if (body.accion === "regenerar") {
      const events = (await apiGet("/api/events/public")) || [];
      const evento = events.find((e) => e.name === c.evento) || events[0];
      if (!evento) return { error: "No hay eventos publicados", status: 400 };
      const msg = await buildCanalMessage({ tipo: c.tipo, evento }, { extra: `Versión anterior:\n${c.texto}\n\nCambios pedidos: ${String(body.cambios || "otra versión distinta").slice(0, 500)}` });
      await db.collection("canal").updateOne({ _id: c._id }, { $set: { texto: msg.texto, encuesta: msg.encuesta, editadoAt: new Date(), editadoPor: user.nombre } });
      await logAction(db, user, "Regeneró un mensaje del canal", body.cambios || "");
      return { ok: true, texto: msg.texto, encuesta: msg.encuesta };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async notas({ db, user, body }) {
    if (body.accion === "agregar") {
      const texto = String(body.texto || "").trim().slice(0, 400);
      if (!texto) return { error: "Escribí la indicación", status: 400 };
      await db.collection("notas").insertOne({ bot: "tixy", texto, activa: true, createdAt: new Date(), autor: user.nombre });
      await logAction(db, user, "Agregó una indicación para Tixy", texto);
      return { ok: true };
    }
    if (body.accion === "borrar" && ObjectId.isValid(body.id)) {
      const n = await db.collection("notas").findOne({ _id: new ObjectId(body.id) });
      await db.collection("notas").updateOne({ _id: new ObjectId(body.id) }, { $set: { activa: false, removedAt: new Date() } });
      await logAction(db, user, "Borró una indicación", n?.texto || "");
      return { ok: true };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async seguimiento({ db, user, body }) {
    const id = String(body.eventoId || "");
    if (!id) return { error: "Elegí un evento", status: 400 };
    const cupon = String(body.cupon || "").trim().slice(0, 40);
    await db.collection("promos").updateOne({ _id: id }, cupon
      ? { $set: { cupon, activo: true, updatedAt: new Date() } }
      : { $set: { activo: false, updatedAt: new Date() } }, { upsert: Boolean(cupon) });
    await logAction(db, user, cupon ? `Activó el cupón ${cupon}` : "Quitó un cupón", id);
    return { ok: true };
  },

  async equipo({ db, user, body }) {
    if (user.rol !== "admin") return { error: "Solo administradores", status: 403 };
    if (body.accion === "crear") {
      const u = String(body.usuario || "").trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,30}$/.test(u)) return { error: "Usuario: 3 a 30 letras, números, punto o guion", status: 400 };
      if (String(body.password || "").length < 8) return { error: "La contraseña tiene que tener al menos 8 caracteres", status: 400 };
      if (await db.collection("panel_users").findOne({ usuario: u })) return { error: "Ese usuario ya existe", status: 409 };
      await db.collection("panel_users").insertOne({ usuario: u, nombre: String(body.nombre || u).slice(0, 40), rol: body.rol === "admin" ? "admin" : "operador", hash: hashPassword(body.password), activo: true, createdAt: new Date() });
      await logAction(db, user, `Sumó a ${body.nombre || u} al equipo`, body.rol === "admin" ? "administrador" : "operador");
      return { ok: true };
    }
    if (!ObjectId.isValid(body.id)) return { error: "Usuario inválido", status: 400 };
    const target = await db.collection("panel_users").findOne({ _id: new ObjectId(body.id) });
    if (!target) return { error: "No existe ese usuario", status: 404 };
    if (body.accion === "desactivar" || body.accion === "activar") {
      if (String(target._id) === user.id) return { error: "No podés desactivarte a vos mismo", status: 400 };
      await db.collection("panel_users").updateOne({ _id: target._id }, { $set: { activo: body.accion === "activar" } });
      await logAction(db, user, `${body.accion === "activar" ? "Activó" : "Desactivó"} a ${target.nombre}`);
      return { ok: true };
    }
    if (body.accion === "password") {
      if (String(body.password || "").length < 8) return { error: "La contraseña tiene que tener al menos 8 caracteres", status: 400 };
      await db.collection("panel_users").updateOne({ _id: target._id }, { $set: { hash: hashPassword(body.password) } });
      await logAction(db, user, `Cambió la contraseña de ${target.nombre}`);
      return { ok: true };
    }
    return { error: "Acción no válida", status: 400 };
  },

  async password({ db, user, body }) {
    const me = await db.collection("panel_users").findOne({ _id: new ObjectId(user.id) });
    if (!verifyPassword(body.actual, me.hash)) return { error: "La contraseña actual no es correcta", status: 400 };
    if (String(body.nueva || "").length < 8) return { error: "La nueva contraseña tiene que tener al menos 8 caracteres", status: 400 };
    await db.collection("panel_users").updateOne({ _id: me._id }, { $set: { hash: hashPassword(body.nueva) } });
    await logAction(db, user, "Cambió su contraseña");
    return { ok: true };
  },
};

async function piezaPng(req, url) {
  const auth = await requireUser(req);
  if (auth.error) return auth.error;
  const id = url.searchParams.get("id") || "";
  const idx = Number(url.searchParams.get("idea") || 0);
  if (!ObjectId.isValid(id)) return json({ error: "No existe" }, 404);
  const p = await getPiece(auth.db, id, idx);
  if (!p) return json({ error: "No existe" }, 404);
  const name = `tixpays-idea-${id.slice(-5)}-${idx + 1}.${(p.mime || "image/png").split("/")[1]}`;
  return new Response(p.png, {
    headers: {
      "content-type": p.mime || "image/png",
      "cache-control": "private, max-age=31536000, immutable",
      ...(url.searchParams.get("descargar") ? { "content-disposition": `attachment; filename="${name}"` } : {}),
    },
  });
}

async function materialImg(req, url) {
  const auth = await requireUser(req);
  if (auth.error) return auth.error;
  const id = url.searchParams.get("id") || "";
  if (!ObjectId.isValid(id)) return json({ error: "No existe" }, 404);
  const m = await auth.db.collection("material").findOne({ _id: new ObjectId(id) });
  if (!m) return json({ error: "No existe" }, 404);
  return new Response(bytes(m.data), { headers: { "content-type": m.mime, "cache-control": "private, max-age=31536000, immutable" } });
}

async function referenciaImg(req, url) {
  const auth = await requireUser(req);
  if (auth.error) return auth.error;
  const id = url.searchParams.get("id") || "";
  if (!ObjectId.isValid(id)) return json({ error: "No existe" }, 404);
  const r = await auth.db.collection("ideas_referencias").findOne({ _id: new ObjectId(id) });
  if (!r) return json({ error: "No existe" }, 404);
  return new Response(bytes(r.data), { headers: { "content-type": r.mime, "cache-control": "private, max-age=31536000, immutable" } });
}

const respond = (out) => {
  if (out?.error) return json({ error: out.error }, out.status || 400);
  const { _headers, ...rest } = out || {};
  return json(rest, 200, _headers || {});
};

export async function GET(req, { params }) {
  const [name] = (await params).path || [];
  try {
    if (name === "setup") return await setupInfo();
    if (name === "pieza") return await piezaPng(req, new URL(req.url));
    if (name === "referencia") return await referenciaImg(req, new URL(req.url));
    if (name === "materialimg") return await materialImg(req, new URL(req.url));
    const handler = GET_ROUTES[name];
    if (!handler) return json({ error: "No existe" }, 404);
    const auth = await requireUser(req);
    if (auth.error) return auth.error;
    return respond(await handler({ ...auth, url: new URL(req.url) }));
  } catch (err) {
    console.error("[Panel]", name, err.message);
    return json({ error: "Error del servidor" }, 500);
  }
}

export async function POST(req, { params }) {
  const [name] = (await params).path || [];
  try {
    if (!isPanelRequest(req)) return json({ error: "Solicitud inválida" }, 400);
    if (name === "login") return await login(req);
    if (name === "setup") return await setup(req);
    const handler = POST_ROUTES[name];
    if (!handler) return json({ error: "No existe" }, 404);
    const auth = await requireUser(req);
    if (auth.error) return auth.error;
    const body = await req.json().catch(() => ({}));
    return respond(await handler({ ...auth, body }));
  } catch (err) {
    console.error("[Panel]", name, err.message);
    return json({ error: "Error del servidor" }, 500);
  }
}
