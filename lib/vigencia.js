// Vigencia de lo que aprenden los bots: lo que es de un evento puntual se archiva solo cuando el evento termina.
// El Gerente revisa la cartelera publicada de TixPays (la misma API pública de tixpays.com):
//   - guarda los eventos que conoce (nuevos, terminados) para el parte diario,
//   - clasifica cada indicación, corrección o documento nuevo: ¿es general o de un evento?,
//   - archiva lo de eventos que ya pasaron, para que no se mezcle con el próximo.
import { apiGet } from "./publicapi.js";
import { buildEventLink } from "./format.js";
import { callClaudeDefault } from "./agent.js";

const HOUR = 3600e3;
// Un evento se da por terminado 12 h después de su hora de inicio (los eventos nocturnos terminan de madrugada).
export const DURACION = 12 * HOUR;
const COLS = [
  { col: "notas", tipo: "indicacion", texto: (d) => d.texto },
  { col: "correcciones", tipo: "correccion", texto: (d) => [d.contexto, d.mal && `Mal: ${d.mal}`, `Bien: ${d.bien}`].filter(Boolean).join(" | ") },
  { col: "conocimiento", tipo: "conocimiento", texto: (d) => `${d.titulo}: ${String(d.contenido).slice(0, 500)}` },
];

export const eventKey = (e) => `${e.organization?.slug || "sin-productora"}/${e.slug}`;
const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Lee la cartelera publicada y actualiza los eventos conocidos. Devuelve qué cambió. */
export const syncEvents = async ({ db, now = new Date(), get = apiGet } = {}) => {
  const raw = (await get("/api/events/public")) || [];
  const col = db.collection("eventos_conocidos");
  const nuevos = [];
  const publicados = new Set();
  for (const e of raw) {
    const id = eventKey(e);
    publicados.add(id);
    const prev = await col.findOne({ _id: id });
    const doc = { nombre: e.name, fecha: new Date(e.date), lugar: e.location || "", productora: e.organization?.name || "", link: buildEventLink(e, e.organization), publicado: true, vistoAt: now };
    if (!prev) {
      await col.updateOne({ _id: id }, { $set: { ...doc, primeraVez: now } }, { upsert: true });
      nuevos.push({ id, ...doc });
    } else {
      await col.updateOne({ _id: id }, { $set: doc });
    }
  }
  // Los que dejaron de estar publicados.
  const ocultos = (await col.find({ publicado: true }).toArray()).filter((e) => !publicados.has(String(e._id)));
  for (const e of ocultos) await col.updateOne({ _id: e._id }, { $set: { publicado: false, ocultoAt: now } });
  // Los que terminaron desde la última vez.
  const terminados = await col.find({ fecha: { $lte: new Date(now - DURACION) }, terminado: { $ne: true } }).toArray();
  for (const e of terminados) await col.updateOne({ _id: e._id }, { $set: { terminado: true, terminadoAt: now } });
  return { publicados: raw.length, nuevos, terminados: terminados.map((e) => ({ id: String(e._id), nombre: e.nombre })) };
};

/** Busca un evento conocido por id ("productora/evento") o por nombre aproximado. Prefiere el próximo. */
export const findEvent = async (db, ref, { now = new Date() } = {}) => {
  const r = String(ref || "").trim();
  if (!r) return null;
  const col = db.collection("eventos_conocidos");
  const exact = await col.findOne({ _id: r });
  if (exact) return exact;
  const q = norm(r);
  const todos = await col.find({}).toArray();
  const hits = todos.filter((e) => norm(e.nombre).includes(q) || q.includes(norm(e.nombre)));
  if (!hits.length) return null;
  const futuros = hits.filter((e) => new Date(e.fecha) >= new Date(now - DURACION)).sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
  return futuros[0] || hits.sort((a, b) => new Date(b.fecha) - new Date(a.fecha))[0];
};

export const eventoRef = (e) => e && ({ id: String(e._id), nombre: e.nombre, fecha: new Date(e.fecha) });
export const vence = (e) => new Date(new Date(e.fecha).getTime() + DURACION);

const CLASIFICAR_SYSTEM = `Clasificás lo que el equipo de TixPays (ticketera de eventos) le enseñó a sus bots.
Para cada ítem decidí si vale solo para UN evento puntual de la lista (porque habla de ese evento, su artista, su lugar en esa fecha, sus horarios o precios de esa edición) o si es GENERAL (vale para cualquier evento o para la empresa).
Ante la duda, es GENERAL: solo marcá un evento cuando el ítem claramente habla de él.
Respondé SOLO JSON: {"items": [{"n": número del ítem, "evento": "id del evento" o null}]}`;

/** Clasifica lo aprendido que todavía no se clasificó (general o de un evento). */
export const classifyTraining = async ({ db, now = new Date(), callClaude = callClaudeDefault, limit = 30 } = {}) => {
  const pendientes = [];
  for (const c of COLS) {
    const rows = await db.collection(c.col).find({ activa: true, clasificado: { $ne: true } }).limit(limit).toArray();
    rows.forEach((d) => pendientes.push({ ...c, d }));
  }
  if (!pendientes.length) return { clasificados: 0, deEvento: 0 };
  const eventos = await db.collection("eventos_conocidos").find({ fecha: { $gte: new Date(now - 60 * 24 * HOUR) } }).sort({ fecha: 1 }).toArray();
  let asignados = {};
  if (eventos.length) {
    const lista = eventos.map((e) => `- ${e._id}: ${e.nombre} (${new Date(e.fecha).toISOString().slice(0, 10)}, ${e.lugar})`).join("\n");
    const items = pendientes.slice(0, limit).map((p, i) => `${i + 1}. [${p.tipo}] ${String(p.texto(p.d)).slice(0, 400)}`).join("\n");
    const res = await callClaude({
      model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", max_tokens: 1500, system: CLASIFICAR_SYSTEM,
      messages: [{ role: "user", content: `Eventos:\n${lista}\n\nÍtems:\n${items}` }],
    }, { timeoutMs: 60000 });
    const text = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    for (const it of out.items || []) if (it?.evento) asignados[Number(it.n)] = String(it.evento);
  }
  let deEvento = 0;
  for (const [i, p] of pendientes.slice(0, limit).entries()) {
    const ev = asignados[i + 1] ? eventos.find((e) => String(e._id) === asignados[i + 1]) : null;
    const set = ev ? { clasificado: true, evento: eventoRef(ev), venceAt: vence(ev) } : { clasificado: true, evento: null };
    if (ev) deEvento++;
    await db.collection(p.col).updateOne({ _id: p.d._id }, { $set: set });
  }
  return { clasificados: Math.min(pendientes.length, limit), deEvento };
};

/** Archiva lo aprendido de eventos que ya terminaron. Devuelve lo archivado. */
export const expireTraining = async ({ db, now = new Date() } = {}) => {
  const archivados = [];
  for (const c of COLS) {
    const rows = await db.collection(c.col).find({ activa: true, venceAt: { $lte: now } }).toArray();
    for (const d of rows) {
      await db.collection(c.col).updateOne({ _id: d._id }, { $set: { activa: false, archivado: true, removedAt: now, removedBy: "Gerente (el evento ya pasó)" } });
      archivados.push({ bot: d.bot || "tixy", tipo: c.tipo, evento: d.evento?.nombre || "", texto: String(c.tipo === "conocimiento" ? d.titulo : c.tipo === "correccion" ? d.bien : d.texto).slice(0, 100) });
    }
  }
  return archivados;
};

/** Para guardar algo ya atado a un evento (cuando quien enseña lo dice). */
export const eventoFields = async (db, ref, { now = new Date() } = {}) => {
  if (!ref) return {};
  const ev = await findEvent(db, ref, { now });
  if (!ev) return {};
  return { clasificado: true, evento: eventoRef(ev), venceAt: vence(ev) };
};

