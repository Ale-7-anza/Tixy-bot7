// Creativo de TixPays: ideas de contenido a pedido (panel o Telegram).
// Todo lo hace Claude por la API: lee eventos y métricas, busca tendencias, escribe las ideas
// y diseña la pieza como SVG, que acá se convierte en PNG de 1080x1350.
import path from "path";
import { ObjectId, Binary } from "mongodb";
import { getBotDb } from "./db.js";
import { callClaudeDefault } from "./agent.js";
import { searchEvents, getEventDetails } from "./publicapi.js";
import { executeComposio, composioEnabled } from "./composio.js";

export const W = 1080;
export const H = 1350;
export const BRAND = { navy: "#030c49", lime: "#b4d819", paper: "#f5f9d6", ink: "#0b1660", coral: "#ff7a59" };

const model = () => process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const FONT_DIR = path.join(process.cwd(), "assets", "fonts");
const FONT_FILES = ["Bricolage-400.ttf", "Bricolage-700.ttf", "Bricolage-800.ttf"].map((f) => path.join(FONT_DIR, f));

export const PASOS = {
  datos: "Mirando eventos y métricas",
  ideas: "Escribiendo las ideas",
  pieza: "Diseñando la pieza",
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

const PIEZA_SYSTEM = `Sos diseñador gráfico de TixPays. Diseñás piezas para Instagram como un archivo SVG de ${W}x${H} que después se convierte en PNG.
Identidad: azul noche ${BRAND.navy}, verde lima ${BRAND.lime}, crema ${BRAND.paper}; acento opcional coral ${BRAND.coral}. Tipografía: font-family="Bricolage Grotesque" con font-weight 400, 700 u 800 (es la única disponible). La marca es la palabra "TixPays" escrita con esa tipografía.
La pieza tiene que ser de calidad de agencia: composición con jerarquía clara, tipografía grande y con personalidad, formas geométricas o motivos de entrada (talón troquelado, perforaciones, código QR estilizado, luces de escenario hechas con gradientes). Un solo elemento protagonista.

Reglas técnicas, todas obligatorias:
- Empezá con <svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"> y respondé SOLO con el SVG, sin texto ni bloques de código.
- Prohibido: <image>, <foreignObject>, <script>, <style> con @import, href a URLs, emojis y filtros pesados (podés usar gradientes, opacidad, máscaras y clipPath).
- SVG no ajusta el texto solo: cortá las líneas vos con <tspan x=".." dy="..">. Calculá que cada carácter ocupa unos 0,58 × font-size de ancho y que ninguna línea pase de ${W - 160}px. Márgenes de al menos 80px.
- Nada de fotos de personas ni logos de terceros.
- Usá exactamente los textos que te paso (podés partirlos en líneas). No agregues datos que no estén.`;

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

export const writeIdeas = async ({ tema, cantidad = 3, ctx }, { callClaude = callClaudeDefault } = {}) => {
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
      system: IDEAS_SYSTEM,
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

// ---------- Pieza ----------
export const sanitizeSvg = (raw) => {
  let svg = String(raw || "").trim().replace(/^```(?:svg|xml)?\s*/i, "").replace(/```\s*$/, "");
  const start = svg.indexOf("<svg");
  const end = svg.lastIndexOf("</svg>");
  if (start < 0 || end < start) throw new Error("La pieza no vino como SVG");
  svg = svg.slice(start, end + 6)
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<image\b[^>]*\/?>(?:<\/image>)?/gi, "")
    .replace(/@import[^;]+;/gi, "")
    .replace(/\s(?:xlink:)?href\s*=\s*"(?!#)[^"]*"/gi, "")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "");
  return svg;
};

export const renderPng = async (svg) => {
  const { Resvg } = await import("@resvg/resvg-js");
  const r = new Resvg(svg, {
    fitTo: { mode: "width", value: W },
    background: BRAND.navy,
    font: { fontFiles: FONT_FILES, loadSystemFonts: false, defaultFontFamily: "Bricolage Grotesque" },
  });
  return Buffer.from(r.render().asPng());
};

export const designPiece = async ({ idea, cambios, anterior }, { callClaude = callClaudeDefault } = {}) => {
  const textos = [
    `Titular: ${idea.pieza?.titular || idea.titulo}`,
    idea.pieza?.bajada ? `Bajada: ${idea.pieza.bajada}` : "",
    idea.pieza?.dato ? `Dato: ${idea.pieza.dato}` : "",
    idea.pieza?.cta ? `Llamado a la acción: ${idea.pieza.cta}` : "",
    "Firma: TixPays (chica, abajo) y tixpays.com",
  ].filter(Boolean).join("\n");
  const pedido = [
    `Pieza para un ${idea.formato.toLowerCase()} de la línea "${idea.linea}"${idea.evento ? ` sobre ${idea.evento}` : ""}. Idea: ${idea.titulo}. ${idea.objetivo}`,
    `Textos:\n${textos}`,
    cambios ? `Cambios que pide el equipo respecto de la versión anterior: ${cambios}` : "",
    anterior && cambios ? `SVG anterior (como referencia):\n${anterior.slice(0, 12000)}` : "",
  ].filter(Boolean).join("\n\n");
  const res = await callClaude({ model: model(), max_tokens: 12000, system: PIEZA_SYSTEM, messages: [{ role: "user", content: pedido }] }, { timeoutMs: 150000 });
  const svg = sanitizeSvg((res.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""));
  const png = await renderPng(svg);
  return { svg, png };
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

export const savePiece = async (db, jobId, idx, { svg, png }) => {
  await db.collection("ideas_piezas").updateOne(
    { _id: piezaId(jobId, idx) },
    { $set: { svg, png: new Binary(png), updatedAt: new Date() } },
    { upsert: true }
  );
  await db.collection("ideas").updateOne({ _id: new ObjectId(jobId) }, { $addToSet: { piezas: idx }, $set: { updatedAt: new Date() } });
};

export const getPiece = async (db, jobId, idx) => {
  const p = await db.collection("ideas_piezas").findOne({ _id: piezaId(jobId, idx) });
  return p ? { svg: p.svg, png: Buffer.from(p.png.buffer || p.png) } : null;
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
    try {
      pieza = await designPiece({ idea: resultado.ideas[0] }, { callClaude });
      await savePiece(db, jobId, 0, pieza);
    } catch (err) {
      console.warn("[Ideas] pieza:", err.message);
      await db.collection("ideas").updateOne({ _id }, { $set: { errorPieza: str(err.message, 200) } });
    }
    await setStep(db, _id, "lista", { terminadaAt: new Date() });
    if (deliver) await deliver({ jobId, resultado, png: pieza?.png || null }).catch((e) => console.warn("[Ideas] entrega:", e.message));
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
  const anterior = cambios ? (await getPiece(db, jobId, idx))?.svg : null;
  const pieza = await designPiece({ idea, cambios: str(cambios, 400), anterior }, { callClaude });
  await savePiece(db, jobId, idx, pieza);
  return pieza;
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

export const sendTelegramPhoto = async (png, caption, { token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID } = {}) => {
  if (!token || !chatId) return false;
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", String(caption || "").slice(0, 1000));
  form.append("photo", new Blob([png], { type: "image/png" }), "pieza.png");
  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: "POST", body: form, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Telegram foto ${res.status}`);
  return true;
};

export const telegramDelivery = (send) => async ({ resultado, png, error }) => {
  if (error) return send("No pude terminar las ideas esta vez. Probá de nuevo en un rato o pedilas desde el panel.");
  await send(`💡 Ideas de contenido${resultado.resumen ? `\n${resultado.resumen}` : ""}`);
  for (const [i, idea] of resultado.ideas.entries()) await send(formatIdeaText(idea, i + 1));
  if (png) await sendTelegramPhoto(png, `Pieza para la idea 1: ${resultado.ideas[0].titulo}`);
  await send("Decime cuál producimos y la ajusto. También las tenés en el panel, en Ideas.");
};
