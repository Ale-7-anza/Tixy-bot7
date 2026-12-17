// Registro de bots y automatizaciones del panel.
// Para sumar uno nuevo: agregar un objeto a MODULES con su estado y (opcional) sus acciones.
import { isGloballyPaused, setGlobalPause, listNotes } from "../settings.js";
import { apiGet } from "../publicapi.js";
import { upcomingSlots, canalEnabled } from "../canal.js";
import { nextRun } from "./cron.js";

const ago = (d) => (d ? Date.now() - new Date(d).getTime() : null);
const startOfDayArg = () => {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
  return new Date(`${ymd}T00:00:00-03:00`);
};

// Tareas programadas de Claude (corren en los servidores de Anthropic; se ven y editan en claude.ai).
export const CLAUDE_TASKS = [
  { id: "trig_01MYfHCLYFQwKUpHVEDxuxVB", nombre: "Comentarios y control del bot", cron: "34 * * * *", cuando: "Cada hora, a los :34", que: "Respuestas propuestas a comentarios y aviso de DMs sin respuesta de Tixy." },
  { id: "trig_01BRRJep3iwBt2ZRUEJTmKZm", nombre: "Plan semanal de Instagram", cron: "CRON_TZ=America/Argentina/La_Rioja 17 8 * * 1", cuando: "Lunes, 8:17", que: "Resultados, competencia, leads nuevos y plan de la semana." },
  { id: "trig_015ed5deUN4Gw5BmuNEj6g3L", nombre: "Tablero de Instagram", cron: "CRON_TZ=America/Argentina/La_Rioja 43 7 * * *", cuando: "Todos los días, 7:43", que: "Actualiza métricas, posts, audiencia, DMs y comentarios del tablero." },
];

export const MODULES = [
  {
    id: "gerente",
    nombre: "Gerente · Supervisión",
    descripcion: "Controla que cada sector haga bien su trabajo: revisa cada 10 minutos, lee las respuestas de Tixy y avisa por Telegram.",
    href: "/panel/gerente",
    async status(db) {
      const [st, abiertos, criticos] = await Promise.all([
        db.collection("state").findOne({ _id: "gerente" }),
        db.collection("gerente_hallazgos").countDocuments({ estado: "abierto" }),
        db.collection("gerente_hallazgos").countDocuments({ estado: "abierto", severidad: "critico" }),
      ]);
      const ping = st?.lastPingAt || st?.lastRunAt;
      const stale = !ping || ago(ping) > 20 * 60e3;
      return {
        estado: stale ? "pendiente" : criticos ? "alerta" : "activo",
        nota: stale ? "Falta el cron de /api/gerente en cron-job.org" : criticos ? `${criticos} problema(s) urgente(s)` : null,
        ultimo: st?.lastRunAt || ping || null,
        metricas: [
          { label: "Pendientes", valor: abiertos },
          { label: "Calidad de Tixy", valor: st?.calidad?.nota ? `${st.calidad.nota}/10` : "—" },
        ],
      };
    },
  },
  {
    id: "tixy-dms",
    nombre: "Tixy · DMs de Instagram",
    descripcion: "Responde los mensajes directos de @tixpays cada minuto y deriva los casos al equipo.",
    href: "/panel/conversaciones",
    acciones: ["pausar", "reactivar"],
    async status(db) {
      const [state, paused, hoy, casos, enPausa] = await Promise.all([
        db.collection("state").findOne({ _id: "poll" }),
        isGloballyPaused(async () => db),
        db.collection("conversations").countDocuments({ lastBotReplyAt: { $gte: startOfDayArg() } }),
        db.collection("alerts").countDocuments({ resolved: { $ne: true } }),
        db.collection("conversations").countDocuments({ humanTakeover: true }),
      ]);
      const enabled = process.env.BOT_ENABLED === "true";
      const stale = ago(state?.lastRunAt) > 5 * 60e3;
      return {
        estado: !enabled ? "apagado" : paused ? "pausado" : stale ? "alerta" : "activo",
        nota: !enabled ? "BOT_ENABLED está en false en Vercel" : stale ? "No revisa DMs hace más de 5 minutos: mirá el cron" : null,
        ultimo: state?.lastRunAt || null,
        metricas: [
          { label: "Chats respondidos hoy", valor: hoy },
          { label: "Casos abiertos", valor: casos, alerta: casos > 0 },
          { label: "Chats en pausa", valor: enPausa },
        ],
      };
    },
    async action(db, accion) {
      await setGlobalPause(accion === "pausar", async () => db);
    },
  },
  {
    id: "canal",
    nombre: "Canal de difusión",
    descripcion: "Prepara los mensajes del canal (lun, mar, jue y el día antes de cada evento) y los manda por Telegram.",
    href: "/panel/canal",
    async status(db) {
      const events = (await apiGet("/api/events/public").catch(() => [])) || [];
      const proximo = upcomingSlots(new Date(), events, 7)[0] || null;
      const [ultimo] = await db.collection("canal").find({ texto: { $exists: true } }).sort({ at: -1 }).limit(1).toArray();
      return {
        estado: canalEnabled() ? "activo" : "apagado",
        ultimo: ultimo?.at || null,
        metricas: [
          { label: "Próximo", valor: proximo ? `${proximo.tipo.replace("_", " ")} · ${new Date(proximo.at).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "Sin eventos" },
          { label: "Enviados", valor: await db.collection("canal").countDocuments({ texto: { $exists: true } }) },
        ],
      };
    },
  },
  {
    id: "creativo",
    nombre: "Creativo · Ideas de contenido",
    descripcion: "Ideas para reels, carruseles e historias con guion y caption, y una pieza generada con Higgsfield a partir de sus referencias. Se le piden desde el panel o por Telegram.",
    href: "/panel/ideas",
    async status(db) {
      const [ultimo, total, enCurso] = await Promise.all([
        db.collection("ideas").find({ estado: "lista" }).sort({ createdAt: -1 }).limit(1).toArray(),
        db.collection("ideas").countDocuments({ estado: "lista" }),
        db.collection("ideas").countDocuments({ estado: { $in: ["datos", "ideas", "pieza"] }, updatedAt: { $gte: new Date(Date.now() - 6 * 60e3) } }),
      ]);
      return {
        estado: process.env.ANTHROPIC_API_KEY ? "activo" : "apagado",
        nota: enCurso ? "Preparando ideas ahora" : process.env.HIGGSFIELD_API_KEY_ID ? null : "Falta conectar Higgsfield para las imágenes",
        ultimo: ultimo[0]?.terminadaAt || ultimo[0]?.createdAt || null,
        metricas: [
          { label: "Pedidos resueltos", valor: total },
          { label: "Piezas generadas", valor: await db.collection("ideas_piezas").countDocuments({}) },
          { label: "Referencias", valor: await db.collection("ideas_referencias").countDocuments({}) },
        ],
      };
    },
  },
  {
    id: "seguimiento",
    nombre: "Tixy · Seguimiento de compras",
    descripcion: "Recordatorios por WhatsApp a quien dejó la compra sin terminar. Corre en un servidor aparte.",
    href: "/panel/seguimiento",
    async status(db) {
      const [state, enviados, bajas] = await Promise.all([
        db.collection("state").findOne({ _id: "followup" }),
        db.collection("followups").countDocuments({}),
        db.collection("optouts").countDocuments({}),
      ]);
      const mode = state?.mode;
      return {
        estado: !state ? "pendiente" : mode === "on" ? (ago(state.lastRunAt) > 40 * 60e3 ? "alerta" : "activo") : mode === "preview" ? "prueba" : "apagado",
        nota: !state ? "Todavía no está instalado en el servidor" : null,
        ultimo: state?.lastRunAt || null,
        metricas: [
          { label: "Personas contactadas", valor: enviados },
          { label: "Bajas", valor: bajas },
        ],
      };
    },
  },
  {
    id: "telegram",
    nombre: "Tixy · Modo jefe (Telegram)",
    descripcion: "Le escribís al bot de avisos y ejecuta: responde clientes, pausa, edita el canal, suma indicaciones.",
    href: "/panel/indicaciones",
    async status(db) {
      const [chat, notas] = await Promise.all([db.collection("admin").findOne({ _id: "chat" }), listNotes(async () => db)]);
      return {
        estado: process.env.TELEGRAM_BOT_TOKEN ? "activo" : "apagado",
        ultimo: null,
        metricas: [
          { label: "Indicaciones vigentes", valor: notas.length },
          { label: "Órdenes recibidas", valor: Math.floor((chat?.messages?.length || 0) / 2) },
        ],
      };
    },
  },
  {
    id: "tareas-claude",
    nombre: "Tareas de Claude",
    descripcion: "Comentarios, plan semanal y tablero. Corren solas en los servidores de Anthropic.",
    href: "/panel/tareas",
    async status() {
      const next = CLAUDE_TASKS.map((t) => ({ ...t, proxima: nextRun(t.cron) })).sort((a, b) => a.proxima - b.proxima)[0];
      return {
        estado: "activo",
        ultimo: null,
        metricas: [
          { label: "Tareas", valor: CLAUDE_TASKS.length },
          { label: "Próxima", valor: next ? `${next.nombre} · ${next.proxima.toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "—" },
        ],
      };
    },
  },
];

export const moduleStatuses = async (db) =>
  Promise.all(
    MODULES.map(async (m) => {
      try {
        return { id: m.id, nombre: m.nombre, descripcion: m.descripcion, href: m.href, acciones: m.acciones || [], ...(await m.status(db)) };
      } catch (err) {
        return { id: m.id, nombre: m.nombre, descripcion: m.descripcion, href: m.href, acciones: [], estado: "error", nota: String(err.message).slice(0, 160), metricas: [] };
      }
    })
  );
