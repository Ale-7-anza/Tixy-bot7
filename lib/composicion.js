// Dirección de arte para el compositor (flyer.js): Claude mira el material real y las referencias
// y decide plantilla, colores, textos y el fondo. Después el servidor arma la pieza pegando el material tal cual.
import { callClaudeDefault } from "./agent.js";
import { loadTrainingFor } from "./training.js";
import { PLANTILLAS, FORMATOS, dims, tieneAlfa, componer, prepararFondo } from "./flyer.js";
import { TIPOS, CARPETA_MARCA, slugCarpeta } from "./material.js";

const model = () => process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const bytes = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d?.buffer ?? d));
const str = (v, max) => String(v ?? "").trim().slice(0, max);
const imageBlock = (buffer, mime) => ({ type: "image", source: { type: "base64", media_type: mime, data: Buffer.from(buffer).toString("base64") } });

const SYSTEM = `Sos el director de arte de TixPays (ticketera de eventos del interior de Argentina). Armás flyers para Instagram con un compositor automático:
el fondo lo genera una IA (o es una foto real), y encima se pegan TAL CUAL los recortes reales de los artistas, los logos originales y los textos con tipografía. Vos decidís cómo.

Plantillas:
- "protagonista": un artista recortado grande abajo al centro, título arriba, fecha y lugar abajo.
- "lineup": 2 a 4 artistas recortados (el primero, al centro y más grande).
- "foto": una foto real del artista (sin recortar) ocupa todo el fondo; título arriba y datos abajo. Usala cuando el artista principal no tiene recorte.
- "texto": sin artistas (para productoras, tutoriales o anuncios): título grande y bajada.
Solo podés poner en "artistas" fotos que sean RECORTE (sin fondo). Nunca uses una foto de una persona que no sea la del evento.

Reglas:
- Textos: cortos y exactos, en español, sin inventar datos (usá solo los del evento y la idea). Título de 1 a 3 líneas (el nombre del evento o del artista, o la frase de la idea). fecha como "SÁB 20 DE DICIEMBRE" (sin hora si no la sabés). lugar como "Lugar · Ciudad".
- Colores: acento vibrante que combine con el estilo de las referencias y el flyer oficial (si hay); tono = color oscuro de base para degradés y la franja de abajo. Siempre buen contraste.
- fuente: "anton" (condensada, impacto, ideal para eventos) o "bricolage" (redonda y moderna, ideal para mensajes de TixPays).
- Fondo: si no usás una foto real, escribí el prompt en inglés para generar SOLO el fondo, vertical: ambiente, luces, texturas y colores del estilo de las referencias y del evento. Siempre terminá con "No people, no text, no letters, no logos. Keep the center and the top open for overlays."
- Logos: logos_arriba = el de la productora o el del evento (máximo 2); logos_abajo = otros logos que correspondan (sponsors, lugar; máximo 3). El de TixPays va siempre en la franja de abajo (campo tixpays). placas = logos oscuros que no se leerían sobre fondo oscuro (van sobre una placa clara).
- Si te piden cambios sobre una versión anterior, partí del plan anterior y cambiá solo eso. nuevo_fondo = true solo si los cambios piden otro fondo.

Respondé SOLO JSON:
{"plantilla": "...", "formato": "post", "fuente": "anton" | "bricolage", "acento": "#rrggbb", "tono": "#rrggbb", "texto": "#rrggbb",
 "titulo": ["LÍNEA 1", "LÍNEA 2"], "fecha": "", "lugar": "", "bajada": "", "cta": "Entradas en",
 "fondo": {"foto": id o null, "prompt": "..."}, "nuevo_fondo": true,
 "artistas": [ids], "logos_arriba": [ids], "logos_abajo": [ids], "placas": [ids], "tixpays": id o null,
 "nota": "una línea en español sobre la dirección elegida"}`;

const recorte = (m) => m.tipo === "foto" && (m.sinFondo ?? tieneAlfa(bytes(m.data), m.mime));
const describir = (m) => `${m._id}: "${m.carpetaNombre}" · ${TIPOS[m.tipo]}${m.tipo === "foto" ? (recorte(m) ? " · RECORTE sin fondo" : " · foto con fondo") : ""}${m.nota ? ` (${m.nota})` : ""}`;

/** Claude decide la composición mirando el material elegido y las referencias de estilo. */
export const planComposicion = async ({ idea, evento, material, estilo = [], cambios = "", anterior = null, formato = "post" }, { callClaude = callClaudeDefault } = {}) => {
  const content = [];
  for (const m of material) {
    content.push({ type: "text", text: `Material ${describir(m)}` });
    content.push(imageBlock(bytes(m.data), m.mime));
  }
  estilo.slice(0, 4).forEach((r, i) => {
    content.push({ type: "text", text: `Referencia de estilo ${i + 1}${r.nota ? `: ${r.nota}` : ""}` });
    content.push(imageBlock(bytes(r.data), r.mime));
  });
  content.push({
    type: "text",
    text: [
      `Idea: ${idea.titulo} (${idea.formato}, línea ${idea.linea}${idea.evento ? `, evento ${idea.evento}` : ""}). ${idea.objetivo}`,
      `Textos propuestos: ${JSON.stringify(idea.pieza || {})}`,
      evento ? `Datos del evento: ${JSON.stringify({ nombre: evento.nombre, fecha: evento.fecha, lugar: evento.lugar, productora: evento.productora })}` : "Sin evento puntual.",
      `Formato: ${formato} (${FORMATOS[formato].w}x${FORMATOS[formato].h}).`,
      anterior ? `Plan anterior: ${JSON.stringify(anterior)}` : "",
      cambios ? `Cambios que pide el equipo: ${cambios}` : "",
    ].filter(Boolean).join("\n\n"),
  });
  const res = await callClaude({ model: model(), max_tokens: 1500, system: SYSTEM + (await loadTrainingFor("creativo")), messages: [{ role: "user", content }] }, { timeoutMs: 90000 });
  const text = (res.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  return normalizarPlan(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)), material, formato);
};

/** Deja el plan dentro de lo posible: ids que existen, artistas solo con recorte, plantilla coherente. */
export const normalizarPlan = (raw, material, formato = "post") => {
  const porId = new Map(material.map((m) => [String(m._id), m]));
  const ids = (v, filtro = () => true, max = 4) => (Array.isArray(v) ? v : []).map(String).filter((id) => porId.has(id) && filtro(porId.get(id))).slice(0, max);
  const esRecorte = recorte;
  const marca = material.find((m) => m.tipo === "logo" && slugCarpeta(m.carpetaNombre) === slugCarpeta(CARPETA_MARCA));
  let plantilla = PLANTILLAS.includes(raw.plantilla) ? raw.plantilla : "texto";
  const artistas = ids(raw.artistas, esRecorte, 4);
  let foto = raw.fondo?.foto && porId.has(String(raw.fondo.foto)) && porId.get(String(raw.fondo.foto)).tipo === "foto" ? String(raw.fondo.foto) : null;
  if ((plantilla === "protagonista" || plantilla === "lineup") && !artistas.length) {
    // pidió artistas recortados pero no hay: si hay una foto, va de fondo
    const conFondo = material.find((m) => m.tipo === "foto");
    plantilla = conFondo ? "foto" : "texto";
    foto = foto || (conFondo ? String(conFondo._id) : null);
  }
  if (plantilla === "lineup" && artistas.length === 1) plantilla = "protagonista";
  if (plantilla === "protagonista" && artistas.length > 1) plantilla = "lineup";
  if (plantilla === "foto" && !foto) plantilla = artistas.length ? "protagonista" : "texto";
  const tix = raw.tixpays && porId.has(String(raw.tixpays)) ? String(raw.tixpays) : marca ? String(marca._id) : null;
  const logo = (m) => m.tipo === "logo" && String(m._id) !== tix;
  const titulo = (Array.isArray(raw.titulo) ? raw.titulo : [raw.titulo]).map((l) => str(l, 40)).filter(Boolean).slice(0, 3);
  return {
    plantilla, formato: FORMATOS[raw.formato] ? raw.formato : formato,
    fuente: raw.fuente === "bricolage" ? "bricolage" : "anton",
    acento: str(raw.acento, 7), tono: str(raw.tono, 7), texto: str(raw.texto, 7),
    titulo: titulo.length ? titulo : ["TIXPAYS"], fecha: str(raw.fecha, 40), lugar: str(raw.lugar, 60),
    bajada: str(raw.bajada, 120), cta: str(raw.cta, 24) || "Entradas en",
    fondo: { foto: plantilla === "foto" ? foto : null, prompt: str(raw.fondo?.prompt, 1500) },
    nuevo_fondo: raw.nuevo_fondo !== false,
    artistas: plantilla === "protagonista" || plantilla === "lineup" ? artistas : [],
    logos_arriba: ids(raw.logos_arriba, logo, 2),
    logos_abajo: ids(raw.logos_abajo, logo, 3),
    placas: ids(raw.placas, () => true, 6),
    tixpays: tix,
    nota: str(raw.nota, 200),
  };
};

/** Arma la pieza a partir del plan: genera el fondo si hace falta y compone. */
export const armarPieza = async (plan, { material, generarFondo, fondoAnterior = null }) => {
  const porId = new Map(material.map((m) => [String(m._id), m]));
  const asset = (id) => {
    const m = porId.get(String(id));
    if (!m) return null;
    const buffer = bytes(m.data);
    return { buffer, mime: m.mime, ...dims(buffer), placa: plan.placas.includes(String(id)) };
  };
  let fondo;
  if (plan.fondo.foto) fondo = await prepararFondo(asset(plan.fondo.foto).buffer, plan.formato);
  else if (fondoAnterior && !plan.nuevo_fondo) fondo = fondoAnterior;
  else {
    const g = await generarFondo(plan.fondo.prompt || "Night event stage with colored lights and haze, photographic. No people, no text, no letters, no logos.");
    fondo = await prepararFondo(g.buffer, plan.formato);
  }
  const jpg = await componer(plan, {
    fondo,
    artistas: plan.artistas.map(asset).filter(Boolean),
    logosArriba: plan.logos_arriba.map(asset).filter(Boolean),
    logosAbajo: plan.logos_abajo.map(asset).filter(Boolean),
    tixpays: plan.tixpays ? asset(plan.tixpays) : null,
  });
  return { png: jpg, mime: "image/jpeg", fondo };
};
