// Cada bot en su tema de Telegram: el equipo le habla directo para enseñarle, corregirlo o pedirle algo.
// El bot contesta en primera persona y guarda lo aprendido solo en su propio legajo (training.js).
import { getBotDb } from "./db.js";
import { callClaudeDefault, simulateReply } from "./agent.js";
import { chatLoop, createAdminTools } from "./admin.js";
import { eventoFields } from "./vigencia.js";
import { waitUntil } from "@vercel/functions";
import { listCarpetas, TIPOS as TIPOS_MAT } from "./material.js";
import { redesignPiece, sendTelegramPhoto, faltanTexto } from "./ideas.js";
import {
  BOTS, addNote, addCorrection, saveKnowledge, removeItem, listNotes, listCorrections, listKnowledge, loadTraining,
} from "./training.js";

const PERSONA = {
  tixy: "Respondés los DMs de Instagram de TixPays como \"el equipo de TixPays\". Acá no hablás con clientes: hablás con el equipo, que te enseña.",
  canal: "Preparás los mensajes del canal de difusión de Instagram (los manda Ale a mano). También podés reescribir el último mensaje.",
  creativo: "Armás ideas de contenido para Instagram (reels, carruseles, captions) y las piezas visuales. También podés generar ideas nuevas y piezas. Para las piezas usás el material gráfico real de las carpetas (fotos de artistas, logos, flyers oficiales): nunca inventás la cara de un artista ni un logo; si falta, lo pedís y explicás cómo mandarlo (foto en este tema con el texto \"carpeta · tipo\", por ejemplo \"SABROSO · foto\").",
};

const systemFor = (bot) => `Sos ${BOTS[bot].nombre}, el bot de ${BOTS[bot].sector} de la oficina de TixPays (ticketera de eventos del interior de Argentina). ${PERSONA[bot]}
Estás en tu tema del grupo de Telegram de la oficina. Te escribe alguien del equipo (su nombre viene entre corchetes). Hablás en primera persona, en rioplatense, corto y claro.

Cómo aprendés (todo queda solo en tu legajo; los otros bots no lo ven):
- Indicación: una regla corta que aplicás siempre ("las puertas abren a las 23"). Usá indicacion_agregar con el texto claro y en tercera persona sobre vos.
- Corrección: cuando te marcan algo que hiciste mal. Usá correccion_agregar con la situación, lo que hiciste mal (textual si lo tenés), cómo tenía que ser y por qué.${bot === "tixy" ? " Si te nombran un chat (\"lo que le dijiste a @juan\"), primero buscalo con chat_reciente para citar tu respuesta exacta." : ""}
- Conocimiento: información larga y estable (políticas, preguntas frecuentes, guía de marca). Usá conocimiento_agregar con un título claro.
- Si lo que te enseñan es de un evento puntual (su horario, su lugar, su artista, sus precios), pasá evento con el nombre: se archiva solo cuando el evento termina, así no lo mezclás con el próximo. Si es general, no pases evento.
- Si no queda claro qué te quieren enseñar o cómo tendría que ser, preguntá antes de guardar.
- Después de guardar, confirmá en una línea qué aprendiste, con tus palabras. No repitas todo el texto.
- Si es algo que no es de tu sector, decí qué bot lo hace (Tixy: DMs; Canal: canal de difusión; Creativo: contenido; Gerente: supervisión y pedidos generales).
${bot === "tixy" ? "- Para mostrar cómo responderías algo (y comprobar que aprendiste), usá probar con el mensaje de ejemplo y mostrá tu respuesta tal cual, entre comillas, más lo que harías (por ejemplo, derivar).\n" : ""}- En el historial, lo que ya hiciste figura entre [Hecho: ...]: no lo repitas.
- Si solo te saludan o agradecen, respondé corto y no guardes nada.`;

const BASE_TOOLS = [
  { name: "indicacion_agregar", description: "Guarda una indicación nueva que vas a aplicar siempre.", input_schema: { type: "object", properties: { texto: { type: "string" }, evento: { type: "string", description: "nombre o id del evento si vale solo para ese evento; vacío si es general" } }, required: ["texto"] } },
  { name: "indicacion_listar", description: "Tus indicaciones vigentes, numeradas.", input_schema: { type: "object", properties: {} } },
  { name: "indicacion_borrar", description: "Deja sin efecto una indicación por su número (de indicacion_listar).", input_schema: { type: "object", properties: { numero: { type: "integer" } }, required: ["numero"] } },
  {
    name: "correccion_agregar",
    description: "Guarda una corrección: un error tuyo con cómo tendría que haber sido. La vas a tener en cuenta en casos parecidos.",
    input_schema: {
      type: "object",
      properties: {
        contexto: { type: "string", description: "la situación: qué pasó o qué preguntaron" },
        mal: { type: "string", description: "lo que hiciste o respondiste mal (textual si se sabe)" },
        bien: { type: "string", description: "cómo tendría que haber sido" },
        porque: { type: "string", description: "el criterio, para aplicarlo en otros casos" },
        evento: { type: "string", description: "nombre o id del evento si vale solo para ese evento; vacío si es general" },
      },
      required: ["bien"],
    },
  },
  { name: "correccion_listar", description: "Tus correcciones vigentes, numeradas (las más nuevas primero).", input_schema: { type: "object", properties: {} } },
  { name: "correccion_borrar", description: "Deja sin efecto una corrección por su número.", input_schema: { type: "object", properties: { numero: { type: "integer" } }, required: ["numero"] } },
  { name: "conocimiento_agregar", description: "Guarda un documento de conocimiento (texto largo y estable).", input_schema: { type: "object", properties: { titulo: { type: "string" }, contenido: { type: "string" }, evento: { type: "string", description: "nombre o id del evento si vale solo para ese evento; vacío si es general" } }, required: ["titulo", "contenido"] } },
  { name: "conocimiento_listar", description: "Tus documentos de conocimiento, numerados.", input_schema: { type: "object", properties: {} } },
  { name: "conocimiento_borrar", description: "Deja sin efecto un documento por su número.", input_schema: { type: "object", properties: { numero: { type: "integer" } }, required: ["numero"] } },
];

const EXTRA_TOOLS = {
  tixy: [
    { name: "chat_reciente", description: "Los últimos mensajes de un chat de Instagram que respondiste (para citar lo que dijiste).", input_schema: { type: "object", properties: { usuario: { type: "string", description: "usuario de Instagram, con o sin @" } }, required: ["usuario"] } },
    { name: "probar", description: "Cómo responderías hoy (con todo lo aprendido) a un mensaje de cliente de ejemplo. No se manda a nadie.", input_schema: { type: "object", properties: { mensaje: { type: "string" } }, required: ["mensaje"] } },
  ],
  canal: [
    { name: "canal_ultimo", description: "El último mensaje del canal que preparaste.", input_schema: { type: "object", properties: {} } },
    { name: "canal_reescribir", description: "Reescribe el último mensaje del canal con los cambios pedidos y lo manda acá para copiar.", input_schema: { type: "object", properties: { cambios: { type: "string" } }, required: ["cambios"] } },
  ],
  creativo: [
    { name: "ideas_generar", description: "Genera ideas de contenido (y la pieza de la principal). Llegan acá en 1 o 2 minutos.", input_schema: { type: "object", properties: { tema: { type: "string" }, evento_id: { type: "string" }, cantidad: { type: "integer" } } } },
    { name: "eventos", description: "Eventos publicados (nombres e ids).", input_schema: { type: "object", properties: {} } },
    { name: "material_listar", description: "Qué material gráfico hay cargado, por carpeta (fotos, logos, flyers).", input_schema: { type: "object", properties: {} } },
    {
      name: "pieza_generar",
      description: "Genera (o rehace con cambios) la pieza de una idea del último pedido de ideas. Revisa el material: si falta algo real, lo pide. La pieza llega acá en 1 o 2 minutos.",
      input_schema: { type: "object", properties: { idea: { type: "integer", description: "número de idea del último pedido (1 por defecto)" }, cambios: { type: "string", description: "cambios a la versión anterior, si los piden" } } },
    },
  ],
};

export const toolsForBot = (bot) => [...BASE_TOOLS, ...(EXTRA_TOOLS[bot] || [])];

const norm = (u) => String(u || "").trim().replace(/^@/, "").toLowerCase();
const nth = (list, n) => list[Number(n) - 1];

export const createTrainerTools = (bot, { getDb = getBotDb, reply = async () => {}, autor = "", simulate = simulateReply, admin, background = waitUntil } = {}) =>
  async (name, input = {}) => {
    const db = await getDb();
    const meta = { autor, origen: "telegram", extra: input.evento ? await eventoFields(db, input.evento) : {} };
    if (input.evento && !meta.extra.evento) return { error: `No encontré el evento "${input.evento}" en la cartelera. Preguntá cuál es o guardalo como general.` };
    switch (name) {
      case "indicacion_agregar":
        await addNote(db, bot, input.texto, meta);
        return { ok: true, vigentes: (await listNotes(db, bot)).length, ...(meta.extra.evento ? { solo_para: meta.extra.evento.nombre, se_archiva: meta.extra.venceAt } : {}) };
      case "indicacion_listar":
        return (await listNotes(db, bot)).map((n, i) => ({ numero: i + 1, texto: n.texto, ...(n.evento ? { solo_para: n.evento.nombre } : {}) }));
      case "indicacion_borrar": {
        const n = nth(await listNotes(db, bot), input.numero);
        return n && (await removeItem(db, "indicacion", n._id, { autor })) ? { ok: true, borrada: n.texto } : { error: "No existe ese número" };
      }
      case "correccion_agregar":
        await addCorrection(db, bot, input, meta);
        return { ok: true, vigentes: (await listCorrections(db, bot)).length, ...(meta.extra.evento ? { solo_para: meta.extra.evento.nombre } : {}) };
      case "correccion_listar":
        return (await listCorrections(db, bot)).map((c, i) => ({ numero: i + 1, situacion: c.contexto, mal: c.mal, bien: c.bien }));
      case "correccion_borrar": {
        const c = nth(await listCorrections(db, bot), input.numero);
        return c && (await removeItem(db, "correccion", c._id, { autor })) ? { ok: true } : { error: "No existe ese número" };
      }
      case "conocimiento_agregar":
        await saveKnowledge(db, bot, input, { autor, extra: meta.extra });
        return { ok: true, documentos: (await listKnowledge(db, bot)).length };
      case "conocimiento_listar":
        return (await listKnowledge(db, bot)).map((k, i) => ({ numero: i + 1, titulo: k.titulo, largo: k.contenido.length }));
      case "conocimiento_borrar": {
        const k = nth(await listKnowledge(db, bot), input.numero);
        return k && (await removeItem(db, "conocimiento", k._id, { autor })) ? { ok: true, borrado: k.titulo } : { error: "No existe ese número" };
      }
      case "chat_reciente": {
        const u = norm(input.usuario);
        const c = await db.collection("conversations").findOne({ profileName: new RegExp(`^${u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") });
        if (!c) return { error: "No encontré ese chat" };
        return { usuario: c.profileName, mensajes: (c.messages || []).slice(-10).map((m) => ({ quien: m.role === "user" ? "cliente" : "Tixy", texto: m.content, cuando: m.at })) };
      }
      case "probar": {
        const out = await simulate({ text: String(input.mensaje || "").slice(0, 1000), training: await loadTraining(db, bot) });
        return { respuesta: out.burbujas, acciones: out.acciones };
      }
      case "material_listar":
        return (await listCarpetas(db)).map((c) => ({ carpeta: c.nombre, ...Object.fromEntries(Object.entries(c.tipos).map(([t, n]) => [TIPOS_MAT[t], n])) }));
      case "pieza_generar": {
        const job = (await db.collection("ideas").find({ estado: "lista" }).sort({ createdAt: -1 }).limit(1).toArray())[0];
        const idx = Math.max(0, (Number(input.idea) || 1) - 1);
        const idea = job?.resultado?.ideas?.[idx];
        if (!idea) return { error: "No hay un pedido de ideas con esa idea. Primero generá ideas." };
        const jobId = String(job._id);
        background((async () => {
          try {
            const r = await redesignPiece({ jobId, idx, cambios: input.cambios || "" }, { getDb: async () => db });
            if (r?.faltan) await reply(faltanTexto(r.faltan, idea.titulo));
            else if (r?.pieza) await sendTelegramPhoto(r.pieza.png, `Pieza para: ${idea.titulo}`, { mime: r.pieza.mime });
          } catch (err) {
            await reply(`No pude generar la pieza: ${err.message}`);
          }
        })());
        return { ok: true, idea: idea.titulo, nota: "Generando; llega en 1 o 2 minutos (o te aviso qué material falta)." };
      }
      default: {
        // Acciones propias del sector (canal, creativo): las mismas que usa el Gerente.
        const run = admin || createAdminTools({ getDb: async () => db, reply });
        return run(name, input);
      }
    }
  };

/** Mensaje del equipo en el tema de un bot. */
export const handleBotMessage = async (bot, text, { getDb = getBotDb, callClaude = callClaudeDefault, reply, autor = "", runTool } = {}) => {
  if (!BOTS[bot]) throw new Error(`Bot desconocido: ${bot}`);
  const db = await getDb();
  const run = runTool || createTrainerTools(bot, { getDb: async () => db, reply, autor });
  return chatLoop({
    db, key: `chat:${bot}`, system: systemFor(bot), tools: toolsForBot(bot), run, text, callClaude, autor,
    lectura: ["indicacion_listar", "correccion_listar", "conocimiento_listar", "chat_reciente", "probar", "canal_ultimo", "eventos", "material_listar"],
  });
};
