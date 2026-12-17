// Creativo de TixPays: ideas de contenido a pedido (panel o Telegram).
// Claude (API) lee eventos y métricas, busca tendencias, escribe las ideas y hace la dirección de arte
// de la pieza mirando las referencias del equipo. La imagen la genera Higgsfield (Seedream 5.0 Pro).
import { ObjectId, Binary } from "mongodb";
import { getBotDb } from "./db.js";
import { callClaudeDefault } from "./agent.js";
import { searchEvents, getEventDetails } from "./publicapi.js";
import { executeComposio, composioEnabled } from "./composio.js";
import { higgsfieldEnabled, uploadImage, generateImage } from "./higgsfield.js";
import { loadTrainingFor } from "./training.js";
import { listMaterial, planMaterial, MaterialFaltante, CARPETA_MARCA, slugCarpeta } from "./material.js";
import { planComposicion, armarPieza } from "./composicion.js";
import { destino } from "./telegram.js";

export const BRAND = { navy: "#030c49", lime: "#b4d819", paper: "#f5f9d6" };
export const MAX_REFS = 12;

const model = () => process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";

export const PASOS = {
  datos: "Mirando eventos y métricas",
  ideas: "Escribiendo las ideas",
  pieza: "Generando la pieza",
  lista: "Listo",
  error: "No se pudo terminar",
};

const IDEAS_SYSTEM = `Sos el creativo de contenido de TixPays (@tixpays en Instagram): plataforma de entradas, consumiciones y control de acceso para eventos del interior de Argentina, con base en La Rioja.
Escribís en español rioplatense, cercano y canchero, con voseo. Nada que suene a IA: sin "¡Descubrí!", sin "experiencia inolvidable", sin rayas largas (—), sin listas de adjetivos.

La cuenta tiene dos objetivos con el mismo peso:
- Público: que compren entradas y consumiciones por TixPays.
- Productoras: que organizadores del interior (no Buenos Aires) usen TixPays para sus eventos.
Referencias de la cuenta: los posts de eventos promedian unas 6.200 cuentas alcanzadas, los tutoriales unas 1.500 y los de productoras unas 1.100. Los mejores horarios son lunes, martes y jueves de 17 a 20 h.

Reglas:
- Precios siempre como "$X + costo de servicio". Nunca inventes datos de eventos: usá solo los que te paso.
- No repitas ideas ya mandadas (te paso la lista).
- Cada idea con un único llamado a la acción.
- Podés usar la búsqueda web 1 o 2 veces para ver qué formatos de reels están funcionando en eventos, boliches o ticketeras en Argentina. No es obligatorio.

Respondé SOLO con un JSON válido, sin texto antes ni después, con esta forma:
{
  "resumen": "una o dos líneas: qué viste en las métricas o tendencias que guía estas ideas",
  "ideas": [
    {
      "titulo": "máximo 6 palabras",
      "formato": "Reel" | "Carrusel" | "Historia" | "Post",
      "linea": "Público" | "Productoras",
      "evento": "nombre del evento o vacío",
      "objetivo": "una línea",
      "cuando": "día y hora sugeridos, ej: Martes 18:30",
      "ganchos": ["gancho de los primeros 2 segundos", "otra opción"],
      "guion": [{"toma": "qué se ve", "texto": "texto en pantalla o locución"}],
      "slides": ["texto de cada slide"],
      "caption": "caption lista para pegar, con el llamado a la acción",
      "hashtags": ["#...", "#..."],
      "porque": "por qué debería funcionar, en una línea",
      "pieza": {"titular": "máx 5 palabras", "bajada": "máx 12 palabras", "dato": "fecha · lugar o precio, o vacío", "cta": "máx 4 palabras"}
    }
  ]
}
"guion" solo para Reel e Historia (máximo 30 segundos, 4 a 7 tomas); "slides" solo para Carrusel (5 a 8); el que no corresponda va como lista vacía. Entre 3 y 5 hashtags.`;



// ---------- Contexto ----------
const igMetrics = async () => {
  if (!composioEnabled()) return null;
  try {
    const data = await executeComposio("INSTAGRAM_GET_IG_USER_MEDIA", {
      ig_user_id: process.env.IG_USER_ID || "me",
      limit: 15,
      fields: "caption,media_type,media_product_type,timestamp,like_count,comments_count",
    });
    return (data.data || []).map((m) => ({
      fecha: String(m.timestamp || "").slice(0, 10),
      formato: m.media_product_type === "REELS" ? "Reel" : m.media_type === "CAROUSEL_ALBUM" ? "Carrusel" : "Foto",
      likes: m.like_count ?? null,
      comentarios: m.comments_count ?? null,
      texto: String(m.caption || "").replace(/\s+/g, " ").slice(0, 90),
    }));
  } catch (err) {
    console.warn("[Ideas] métricas de Instagram:", err.message);
    return null;
  }
};

export const gatherContext = async ({ eventoId, db, now = new Date() } = {}) => {
  const [eventos, metricas, previas] = await Promise.all([
    searchEvents({}).catch(() => []),
    igMetrics(),
    db.collection("ideas").find({ estado: "lista" }).sort({ createdAt: -1 }).limit(8).toArray(),
  ]);
  const lista = Array.isArray(eventos) ? eventos : [];
  const foco = eventoId ? lista.find((e) => e.evento_id === eventoId || e.id_interno === eventoId) : null;
  const detalle = foco ? await getEventDetails({ evento_id: foco.evento_id }).catch(() => null) : null;
  return {
    hoy: now.toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", weekday: "long", day: "numeric", month: "long" }),
    eventos: lista.slice(0, 12),
    foco: foco ? { ...foco, detalle } : null,
    metricas,
    yaMandadas: previas.flatMap((p) => (p.resultado?.ideas || []).map((i) => `${i.formato}: ${i.titulo}${i.evento ? ` (${i.evento})` : ""}`)).slice(0, 30),
  };
};

// ---------- Ideas ----------
export const parseJson = (text) => {
  const t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("La respuesta no trae JSON");
  return JSON.parse(t.slice(start, end + 1));
};

const list = (v, max) => (Array.isArray(v) ? v : []).slice(0, max);
const str = (v, max = 600) => String(v ?? "").trim().slice(0, max);

export const normalizeIdeas = (raw) => {
  const ideas = list(raw?.ideas, 5).map((i) => ({
    titulo: str(i.titulo, 80),
    formato: ["Reel", "Carrusel", "Historia", "Post"].includes(i.formato) ? i.formato : "Post",
    linea: i.linea === "Productoras" ? "Productoras" : "Público",
    evento: str(i.evento, 80),
    objetivo: str(i.objetivo, 200),
    cuando: str(i.cuando, 60),
    ganchos: list(i.ganchos, 3).map((g) => str(g, 200)).filter(Boolean),
    guion: list(i.guion, 10).map((g) => ({ toma: str(g?.toma, 200), texto: str(g?.texto, 300) })).filter((g) => g.toma || g.texto),
    slides: list(i.slides, 10).map((s) => str(s, 300)).filter(Boolean),
    caption: str(i.caption, 2200),
    hashtags: list(i.hashtags, 6).map((h) => str(h, 40)).filter(Boolean).map((h) => (h.startsWith("#") ? h : `#${h}`)),
    porque: str(i.porque, 300),
    pieza: { titular: str(i.pieza?.titular, 60), bajada: str(i.pieza?.bajada, 120), dato: str(i.pieza?.dato, 80), cta: str(i.pieza?.cta, 40) },
  })).filter((i) => i.titulo && i.caption);
  if (!ideas.length) throw new Error("No vinieron ideas válidas");
  return { resumen: str(raw?.resumen, 400), ideas };
};

export const writeIdeas = async ({ tema, cantidad = 3, ctx, training = null }, { callClaude = callClaudeDefault } = {}) => {
  const extra = training ?? (await loadTrainingFor("creativo"));
  const pedido = [
    `Hoy es ${ctx.hoy}.`,
    `Armá ${cantidad} ideas de contenido${tema ? ` sobre esto que pide el equipo: "${tema}"` : ", priorizando el evento más próximo o el más nuevo, y equilibrando público y productoras"}.`,
    ctx.foco ? `Evento elegido:\n${JSON.stringify(ctx.foco)}` : "",
    `Eventos publicados:\n${JSON.stringify(ctx.eventos)}`,
    ctx.metricas ? `Últimos posts de @tixpays (likes y comentarios):\n${JSON.stringify(ctx.metricas)}` : "No hay métricas disponibles ahora.",
    ctx.yaMandadas.length ? `Ideas ya mandadas (no repetir):\n- ${ctx.yaMandadas.join("\n- ")}` : "",
  ].filter(Boolean).join("\n\n");

  const messages = [{ role: "user", content: pedido }];
  for (let round = 0; round < 4; round++) {
    const res = await callClaude({
      model: model(),
      max_tokens: 6000,
      system: IDEAS_SYSTEM + extra,
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }],
      messages,
    }, { timeoutMs: 150000 });
    if (res.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: res.content });
      continue;
    }
    const text = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    return normalizeIdeas(parseJson(text));
  }
  throw new Error("Claude no terminó de escribir las ideas");
};

// ---------- Referencias ----------
export const listReferences = (db, { withData = false } = {}) =>
  db.collection("ideas_referencias")
    .find({}, withData ? {} : { projection: { data: 0 } })
    .sort({ logo: -1, createdAt: -1 })
    .limit(MAX_REFS)
    .toArray();

// Binary de Mongo o Buffer, siempre como Buffer (ojo: Buffer.buffer es el pool entero).
export const bytes = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d?.buffer ?? d));

const imageBlock = (buffer, mime) => ({ type: "image", source: { type: "base64", media_type: mime, data: Buffer.from(buffer).toString("base64") } });

// ---------- Pieza ----------
export const textosPieza = (idea) => [
  `Titular: "${idea.pieza?.titular || idea.titulo}"`,
  idea.pieza?.bajada ? `Bajada: "${idea.pieza.bajada}"` : "",
  idea.pieza?.dato ? `Dato: "${idea.pieza.dato}"` : "",
  idea.pieza?.cta ? `Llamado a la acción: "${idea.pieza.cta}"` : "",
].filter(Boolean).join("\n");


/**
 * Pieza al estilo del Editor: el fondo lo genera Higgsfield (sin personas, textos ni logos) y encima
 * se pegan tal cual los recortes reales, los logos originales y los textos.
 * material: el material gráfico cargado (con datos). Si falta algo real, tira MaterialFaltante y no genera.
 * refs: referencias de estilo. anterior: { plan, fondo } de la versión previa (para "otra versión").
 */
export const designPiece = async ({ idea, cambios, anterior, refs = [], material = [], evento = null }, { callClaude = callClaudeDefault, hf = { uploadImage, generateImage, enabled: higgsfieldEnabled } } = {}) => {
  const plan = await planMaterial({ idea, evento, material }, { callClaude });
  if (plan.faltan.length) throw new MaterialFaltante(plan.faltan);
  const marca = material.filter((m) => m.tipo === "logo" && slugCarpeta(m.carpetaNombre) === slugCarpeta(CARPETA_MARCA)).slice(0, 1);
  const elegidos = material.filter((m) => plan.usar.includes(String(m._id)) || marca.includes(m));
  const estilo = refs.filter((r) => !r.logo);
  const comp = await planComposicion({ idea, evento, material: elegidos, estilo, cambios, anterior: anterior?.plan || null }, { callClaude });
  const necesitaFondo = !comp.fondo.foto && !(anterior?.fondo && !comp.nuevo_fondo);
  if (necesitaFondo && !hf.enabled()) throw new Error("Falta conectar Higgsfield para generar el fondo");
  const generarFondo = async (prompt) => {
    const urls = [];
    for (const r of estilo.slice(0, 4)) urls.push(await hf.uploadImage(bytes(r.data), r.mime));
    const pedido = urls.length ? `${prompt} Use the references only for mood, colors and lighting style; do not copy any people, text or logos from them.` : prompt;
    const img = await hf.generateImage({ prompt: pedido, references: urls });
    return { buffer: img.buffer, mime: img.mime };
  };
  const out = await armarPieza(comp, { material: elegidos, generarFondo, fondoAnterior: anterior?.fondo || null });
  return { png: out.png, mime: out.mime, prompt: comp.fondo.prompt, nota: [plan.nota, comp.nota].filter(Boolean).join(" · "), plan: comp, fondo: out.fondo };
};

const normNombre = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** Datos del evento de una idea, buscándolo por nombre en la cartelera. */
export const eventoDeIdea = (idea, eventos = []) => {
  const n = normNombre(idea.evento);
  if (!n) return null;
  return eventos.find((e) => normNombre(e.nombre).includes(n) || n.includes(normNombre(e.nombre))) || null;
};

/** Genera la pieza de una idea con todo lo que hace falta (referencias + material) y la guarda, o anota qué falta. */
export const piezaParaIdea = async ({ db, jobId, idx, idea, cambios = "", anterior = null, eventos = null }, { callClaude = callClaudeDefault, hf } = {}) => {
  const _id = new ObjectId(jobId);
  const [refs, material, evs] = await Promise.all([
    listReferences(db, { withData: true }),
    listMaterial(db, { withData: true }),
    eventos ? Promise.resolve(eventos) : searchEvents({}).catch(() => []),
  ]);
  try {
    const pieza = await designPiece({ idea, cambios, anterior, refs, material, evento: eventoDeIdea(idea, evs) }, { callClaude, ...(hf ? { hf } : {}) });
    await savePiece(db, jobId, idx, pieza);
    await db.collection("ideas").updateOne({ _id }, { $unset: { [`faltaMaterial.${idx}`]: "" } });
    return { pieza };
  } catch (err) {
    if (err instanceof MaterialFaltante) {
      await db.collection("ideas").updateOne({ _id }, { $set: { [`faltaMaterial.${idx}`]: err.faltan } });
      return { faltan: err.faltan };
    }
    throw err;
  }
};

// ---------- Trabajos ----------
const piezaId = (jobId, idx) => `${jobId}:${idx}`;

export const startIdeas = async ({ tema = "", eventoId = "", cantidad = 3, origen = "panel", autor = "" } = {}, { getDb = getBotDb } = {}) => {
  const db = await getDb();
  const running = await db.collection("ideas").countDocuments({ estado: { $in: ["datos", "ideas", "pieza"] }, createdAt: { $gte: new Date(Date.now() - 6 * 60e3) } });
  if (running >= 2) throw new Error("Ya hay ideas en preparación. Esperá a que terminen.");
  const doc = {
    tema: str(tema, 400), eventoId: str(eventoId, 120), cantidad: Math.min(Math.max(Number(cantidad) || 3, 1), 5),
    origen, autor: str(autor, 40), estado: "datos", createdAt: new Date(), updatedAt: new Date(),
  };
  const { insertedId } = await db.collection("ideas").insertOne(doc);
  return String(insertedId);
};

const setStep = (db, _id, estado, extra = {}) =>
  db.collection("ideas").updateOne({ _id }, { $set: { estado, updatedAt: new Date(), ...extra } });

export const savePiece = async (db, jobId, idx, { png, mime = "image/png", prompt = "", nota = "", plan = null, fondo = null }) => {
  await db.collection("ideas_piezas").updateOne(
    { _id: piezaId(jobId, idx) },
    { $set: {
      png: new Binary(png), mime, prompt, nota, plan, updatedAt: new Date(),
      ...(fondo ? { fondo: { data: new Binary(fondo.buffer), mime: fondo.mime, w: fondo.w, h: fondo.h } } : {}),
    } },
    { upsert: true }
  );
  await db.collection("ideas").updateOne({ _id: new ObjectId(jobId) }, { $addToSet: { piezas: idx }, $set: { updatedAt: new Date() } });
};

export const getPiece = async (db, jobId, idx) => {
  const p = await db.collection("ideas_piezas").findOne({ _id: piezaId(jobId, idx) });
  return p ? {
    png: bytes(p.png), mime: p.mime || "image/png", prompt: p.prompt, nota: p.nota, plan: p.plan || null,
    fondo: p.fondo ? { buffer: bytes(p.fondo.data), mime: p.fondo.mime, w: p.fondo.w, h: p.fondo.h } : null,
  } : null;
};

/** Corre un trabajo de punta a punta. deliver recibe el resultado (para Telegram). */
export const runIdeasJob = async (jobId, { getDb = getBotDb, callClaude = callClaudeDefault, deliver } = {}) => {
  const db = await getDb();
  const _id = new ObjectId(jobId);
  const job = await db.collection("ideas").findOne({ _id });
  if (!job) return null;
  try {
    const ctx = await gatherContext({ eventoId: job.eventoId, db });
    await setStep(db, _id, "ideas");
    const resultado = await writeIdeas({ tema: job.tema, cantidad: job.cantidad, ctx }, { callClaude });
    await setStep(db, _id, "pieza", { resultado });
    let pieza = null;
    let faltan = null;
    try {
      const r = await piezaParaIdea({ db, jobId, idx: 0, idea: resultado.ideas[0], eventos: ctx.eventos }, { callClaude });
      pieza = r.pieza || null;
      faltan = r.faltan || null;
    } catch (err) {
      console.warn("[Ideas] pieza:", err.message);
      await db.collection("ideas").updateOne({ _id }, { $set: { errorPieza: str(err.message, 200) } });
    }
    await setStep(db, _id, "lista", { terminadaAt: new Date() });
    if (deliver) await deliver({ jobId, resultado, png: pieza?.png || null, mime: pieza?.mime, faltan }).catch((e) => console.warn("[Ideas] entrega:", e.message));
    return resultado;
  } catch (err) {
    console.error("[Ideas]", err.message);
    await setStep(db, _id, "error", { error: str(err.message, 300) });
    if (deliver) await deliver({ jobId, error: err.message }).catch(() => {});
    return null;
  }
};

/** Pieza para otra idea del mismo trabajo, o una versión nueva con cambios. */
export const redesignPiece = async ({ jobId, idx = 0, cambios = "" }, { getDb = getBotDb, callClaude = callClaudeDefault } = {}) => {
  const db = await getDb();
  const job = await db.collection("ideas").findOne({ _id: new ObjectId(jobId) });
  const idea = job?.resultado?.ideas?.[idx];
  if (!idea) throw new Error("No existe esa idea");
  const anterior = cambios ? await getPiece(db, jobId, idx) : null;
  return piezaParaIdea({ db, jobId, idx, idea, cambios: str(cambios, 400), anterior }, { callClaude });
};

// ---------- Telegram ----------
export const formatIdeaText = (idea, n) => {
  const partes = [
    `${n}. ${idea.titulo}`,
    `${idea.formato} · ${idea.linea}${idea.evento ? ` · ${idea.evento}` : ""}${idea.cuando ? ` · ${idea.cuando}` : ""}`,
    idea.objetivo ? `Objetivo: ${idea.objetivo}` : "",
    idea.ganchos.length ? `Ganchos:\n${idea.ganchos.map((g) => `• ${g}`).join("\n")}` : "",
    idea.guion.length ? `Guion:\n${idea.guion.map((g, i) => `${i + 1}) ${g.toma}${g.texto ? `: "${g.texto}"` : ""}`).join("\n")}` : "",
    idea.slides.length ? `Slides:\n${idea.slides.map((s, i) => `${i + 1}) ${s}`).join("\n")}` : "",
    `Caption:\n${idea.caption}${idea.hashtags.length ? `\n\n${idea.hashtags.join(" ")}` : ""}`,
    idea.porque ? `Por qué: ${idea.porque}` : "",
  ];
  return partes.filter(Boolean).join("\n\n");
};

export const sendTelegramPhoto = async (png, caption, { mime = "image/png", token = process.env.TELEGRAM_BOT_TOKEN, bot = "creativo" } = {}) => {
  const dest = await destino(bot);
  if (!token || !dest.chat_id) return false;
  const form = new FormData();
  form.append("chat_id", String(dest.chat_id));
  if (dest.message_thread_id) form.append("message_thread_id", String(dest.message_thread_id));
  form.append("caption", String(caption || "").slice(0, 1000));
  form.append("photo", new Blob([png], { type: mime }), `pieza.${mime.split("/")[1] || "png"}`);
  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: "POST", body: form, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Telegram foto ${res.status}`);
  return true;
};

export const faltanTexto = (faltan, titulo) =>
  `🧩 Para la pieza de "${titulo}" me falta material real y no lo voy a inventar:\n${faltan.map((f) => `• ${f}`).join("\n")}\n\nMandámelo acá como foto (o archivo) con la carpeta en el texto, por ejemplo "SABROSO · foto" o "La Fábrica · logo", o subilo en Panel → Ideas → Material gráfico. Después pedime "generá la pieza".`;

export const telegramDelivery = (send) => async ({ resultado, png, mime, error, faltan }) => {
  if (error) return send("No pude terminar las ideas esta vez. Probá de nuevo en un rato o pedilas desde el panel.");
  await send(`💡 Ideas de contenido${resultado.resumen ? `\n${resultado.resumen}` : ""}`);
  for (const [i, idea] of resultado.ideas.entries()) await send(formatIdeaText(idea, i + 1));
  if (png) await sendTelegramPhoto(png, `Pieza para la idea 1: ${resultado.ideas[0].titulo}`, { mime });
  if (faltan?.length) await send(faltanTexto(faltan, resultado.ideas[0].titulo));
  await send("Decime cuál producimos y la ajusto. También las tenés en el panel, en Ideas.");
};
