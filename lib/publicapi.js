// Datos de eventos desde la API pública de TixPays (sin acceso a la base, sin datos personales).
// Las respuestas se guardan 5 minutos para no sumar carga a la plataforma.
import { formatDate, formatMoney, buildEventLink, escapeRegex } from "./format.js";

const BASE = () => (process.env.TIXPAYS_API_URL || "https://salesapi.tixpays.com").replace(/\/+$/, "");
const TTL_MS = () => (Number(process.env.API_CACHE_SECONDS) || 300) * 1000;
const HOUR = 3600 * 1000;

const cache = globalThis.__tixyApiCache || (globalThis.__tixyApiCache = new Map());
export const clearApiCache = () => cache.clear();

export const apiGet = async (path, { fetchImpl = fetch, now = Date.now() } = {}) => {
  const hit = cache.get(path);
  if (hit && now - hit.at < TTL_MS()) return hit.data;
  const res = await fetchImpl(`${BASE()}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10000) });
  if (res.status === 404) {
    cache.set(path, { at: now, data: null });
    return null;
  }
  if (!res.ok) throw new Error(`API TixPays ${res.status}`);
  const json = await res.json();
  const data = json?.payload ?? null;
  cache.set(path, { at: now, data });
  return data;
};

const seg = (s) => encodeURIComponent(String(s || "").trim());
const eventoId = (ev) => `${ev.organization?.slug}/${ev.slug}`;

/** Eventos publicados que no pasaron (incluye los que empezaron hace menos de 6 h). */
export const searchEvents = async ({ texto } = {}, { get = apiGet, now = new Date() } = {}) => {
  const list = (await get("/api/events/public")) || [];
  const rx = texto && String(texto).trim() ? new RegExp(escapeRegex(String(texto).trim()), "i") : null;
  return list
    .filter((e) => new Date(e.date).getTime() >= now.getTime() - 6 * HOUR)
    .filter((e) => !rx || rx.test(e.name) || rx.test(e.location) || rx.test(e.organization?.name || ""))
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .slice(0, 10)
    .map((e) => ({
      evento_id: eventoId(e),
      id_interno: String(e._id || ""),
      nombre: e.name,
      productora: e.organization?.name || "",
      fecha: formatDate(e.date),
      lugar: e.location,
      link: buildEventLink(e, e.organization),
    }));
};

/** Detalle: entradas (precio final = precio + cargo), disponibilidad y consumiciones. evento_id = "productora/evento". */
export const getEventDetails = async ({ evento_id } = {}, { get = apiGet } = {}) => {
  const [org, ev] = String(evento_id || "").split("/");
  if (!org || !ev) return { error: "evento_id inválido: usá el que devuelve buscar_eventos" };
  const base = `${seg(org)}/${seg(ev)}`;
  const [event, ticketTypes, products] = await Promise.all([
    get(`/api/events/public/${base}`),
    get(`/api/events/public/${base}/ticket-types`).catch(() => []),
    get(`/api/products/public/${base}`).catch(() => []),
  ]);
  if (!event) return { error: "Evento no encontrado o no publicado" };

  const entradas = (ticketTypes || [])
    .filter((t) => t.status === undefined || t.status === "active")
    .sort((a, b) => Number(a.price) - Number(b.price))
    .map((t) => {
      const fee = Number(t.serviceFee) || 0;
      return {
        tipo: t.name,
        precio: formatMoney(t.price),
        costo_servicio: fee > 0 ? formatMoney(fee) : "sin costo de servicio",
        precio_final: formatMoney(Number(t.price || 0) + fee),
        estado: t.isAvailable === false ? "AGOTADA" : "disponible",
        maximo_por_compra: t.maxSelectable ?? null,
      };
    });

  return {
    nombre: event.name,
    productora: event.organization?.name || "",
    fecha: formatDate(event.date),
    lugar: event.location,
    mapa: event.mapsUrl || "",
    descripcion: String(event.description || "").slice(0, 600),
    link: buildEventLink(event, event.organization),
    link_consumiciones: `${buildEventLink(event, event.organization)}/consumiciones`,
    entradas,
    agotado: entradas.length > 0 && entradas.every((e) => e.estado === "AGOTADA"),
    consumiciones: (products || []).slice(0, 30).map((p) => ({ nombre: p.name, precio: formatMoney(p.price) })),
  };
};
