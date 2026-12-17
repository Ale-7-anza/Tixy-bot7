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
import { listMaterial, planMaterial, materialAsRefs, MaterialFaltante } from "./material.js";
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

const DIRECCION_SYSTEM = `Sos el director de arte de TixPays (ticketera de eventos del interior de Argentina, Instagram @tixpays).
Te paso las referencias visuales que eligió el equipo (numeradas) y una idea de contenido. Tu trabajo es escribir el prompt para un generador de imágenes (Seedream 5.0 Pro) (Seedream 5.0 Pro) que recibe el prompt y las referencias que elijas.

Objetivo: una pieza vertical para el feed de Instagram (3:4; dejá aire arriba y abajo porque se recorta apenas a 4:5) que parezca hecha por una agencia o por la productora del evento: fotográfica o de diseño editorial según lo que muestren las referencias, con luz, textura y composición reales. Nada que parezca clip-art ni plantilla genérica.

Cómo escribir el prompt (en inglés, salvo los textos de la pieza):
- Describí sujeto, escena, composición, encuadre, luz, paleta, textura y estilo, tomando lo que se repite en las referencias. Nombrá qué tomar de cada una ("use reference 1 for the color grading and typography style", "reference 2 is the TixPays logo: place it small at the bottom").
- Si el equipo marcó un logo, incluilo siempre como referencia y pedí que se respete tal cual.
- Textos dentro de la imagen: como máximo 3 bloques cortos, en español, entre comillas y con la jerarquía clara (titular grande, dato, llamado a la acción). Escribilos exactamente como te los paso, con tildes.
- MATERIAL REAL (fotos de artistas, logos, flyers oficiales que vienen marcados así): va tal cual. Pedí que la persona de esa referencia aparezca idéntica (misma cara, pelo, ropa; se puede recortar, reencuadrar y cambiar la luz) y que los logos se reproduzcan exactamente, sin redibujarlos ni cambiarles letras. Nombrá cada uno por su número.
- Si hay un flyer oficial del evento, la pieza tiene que respetar su línea gráfica (colores, tipografía, estilo).
- Personas que no vienen como material real: solo genéricas y sin cara reconocible (público de espaldas, siluetas, manos con el celu). Nunca inventes a un artista ni pongas una cara que parezca la de alguien real. Sin logos de otras marcas.
- Si hay cambios pedidos sobre una versión anterior, la anterior viene como la última imagen: pedí que se mantenga todo salvo esos cambios.

Respondé SOLO con JSON válido:
{"prompt": "...", "referencias": [números de las referencias a usar, máximo 5, en orden de importancia], "nota": "una línea en español explicando la dirección elegida"}`;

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

/** Claude mira las referencias y escribe la dirección de arte. */
export const artDirection = async ({ idea, refs, cambios, anterior, training = null }, { callClaude = callClaudeDefault } = {}) => {
  const extra = training ?? (await loadTrainingFor("creativo"));
  const content = [];
  refs.forEach((r, i) => {
    const tag = r.real ? ` (MATERIAL REAL: ${r.nombre}; usar tal cual)` : r.logo ? " (LOGO de TixPays)" : " (referencia de estilo)";
    content.push({ type: "text", text: `Referencia ${i + 1}${tag}${r.nota ? `: ${r.nota}` : ""}` });
    content.push(imageBlock(bytes(r.data), r.mime));
  });
  if (anterior && cambios) {
    content.push({ type: "text", text: "Versión anterior de la pieza:" });
    content.push(imageBlock(anterior.png, anterior.mime));
  }
  content.push({
    type: "text",
    text: [
      refs.length ? "" : "No hay referencias cargadas: definí vos un estilo de agencia acorde a eventos nocturnos del interior, con los colores de TixPays (azul noche #030c49 y verde lima #b4d819).",
      `Idea: ${idea.titulo} (${idea.formato}, línea ${idea.linea}${idea.evento ? `, evento ${idea.evento}` : ""}). ${idea.objetivo}`,
      `Textos de la pieza:\n${textosPieza(idea)}`,
      cambios ? `Cambios que pide el equipo: ${cambios}` : "",
    ].filter(Boolean).join("\n\n"),
  });
  const res = await callClaude({ model: model(), max_tokens: 2000, system: DIRECCION_SYSTEM + extra, messages: [{ role: "user", content }] }, { timeoutMs: 90000 });
  const out = parseJson((res.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""));
  const elegidas = list(out.referencias, 5).map((n) => Number(n) - 1).filter((i) => Number.isInteger(i) && refs[i]);
  // El material real va siempre (primero), y el logo de TixPays también.
  const reales = refs.map((r, i) => (r.real ? i : -1)).filter((i) => i >= 0);
  const logo = refs.findIndex((r) => r.logo);
  for (const i of [...reales].reverse()) if (!elegidas.includes(i)) elegidas.unshift(i);
  if (logo >= 0 && !elegidas.includes(logo)) elegidas.push(logo);
  if (!str(out.prompt)) throw new Error("La dirección de arte vino vacía");
  return { prompt: str(out.prompt, 4000), refs: [...new Set(elegidas)].slice(0, 10), nota: str(out.nota, 300) };
};

/**
 * material: el material gráfico cargado (con datos). Si se pasa, primero se revisa qué hace falta:
 * si falta algo real (foto de un artista, un logo), no se genera y se tira MaterialFaltante.
 */
export const designPiece = async ({ idea, cambios, anterior, refs = [], material = null, evento = null }, { callClaude = callClaudeDefault, hf = { uploadImage, generateImage, enabled: higgsfieldEnabled } } = {}) => {
  if (!hf.enabled()) throw new Error("Falta conectar Higgsfield para generar las imágenes");
  let plan = null;
  if (material) {
    plan = await planMaterial({ idea, evento, material }, { callClaude });
    if (plan.faltan.length) throw new MaterialFaltante(plan.faltan);
    // Si hay material real de TixPays, el logo de las referencias de estilo sobra.
    const reales = materialAsRefs(material, plan.usar);
    refs = [...reales, ...refs.filter((r) => !(r.logo && reales.some((x) => x.logo)))];
  }
  const dir = await artDirection({ idea, refs, cambios, anterior }, { callClaude });
  const urls = [];
  if (anterior && cambios) urls.push(await hf.uploadImage(anterior.png, anterior.mime));
  for (const i of dir.refs) urls.push(await hf.uploadImage(bytes(refs[i].data), refs[i].mime));
  const img = await hf.generateImage({ prompt: dir.prompt, references: urls });
  return { png: img.buffer, mime: img.mime, prompt: dir.prompt, nota: [plan?.nota, dir.nota].filter(Boolean).join(" · ") };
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

export const savePiece = async (db, jobId, idx, { png, mime = "image/png", prompt = "", nota = "" }) => {
  await db.collection("ideas_piezas").updateOne(
    { _id: piezaId(jobId, idx) },
    { $set: { png: new Binary(png), mime, prompt, nota, updatedAt: new Date() } },
    { upsert: true }
  );
  await db.collection("ideas").updateOne({ _id: new ObjectId(jobId) }, { $addToSet: { piezas: idx }, $set: { updatedAt: new Date() } });
};

export const getPiece = async (db, jobId, idx) => {
  const p = await db.collection("ideas_piezas").findOne({ _id: piezaId(jobId, idx) });
  return p ? { png: bytes(p.png), mime: p.mime || "image/png", prompt: p.prompt, nota: p.nota } : null;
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
