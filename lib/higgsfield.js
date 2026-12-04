// Cliente mínimo de la API de Higgsfield: sube referencias y genera imágenes.
// Docs: https://docs.higgsfield.ai (cola asíncrona: POST al modelo, GET al estado).
const BASE = () => (process.env.HIGGSFIELD_API_BASE || "https://api.higgsfield.ai").replace(/\/$/, "");
// Seedream 5.0 Pro: acepta varias referencias (edit) y escribe bien los textos. Sin referencias usa text-to-image.
// Catálogo disponible: GET https://api.higgsfield.ai/models
const MODEL_EDIT = () => process.env.HIGGSFIELD_MODEL_EDIT || "bytedance/seedream/v5.0/pro/edit";
const MODEL_T2I = () => process.env.HIGGSFIELD_MODEL_T2I || "bytedance/seedream/v5.0/pro/text-to-image";

export const higgsfieldEnabled = () => Boolean(process.env.HIGGSFIELD_API_KEY_ID && process.env.HIGGSFIELD_API_KEY_SECRET);

const auth = () => ({ Authorization: `Key ${process.env.HIGGSFIELD_API_KEY_ID}:${process.env.HIGGSFIELD_API_KEY_SECRET}` });

const hfFetch = async (path, { method = "GET", body, fetchImpl = fetch } = {}) => {
  const res = await fetchImpl(path.startsWith("http") ? path : `${BASE()}${path}`, {
    method,
    headers: { ...auth(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const detail = data?.detail || data?.error || data?.message || data?.raw || "";
    if (detail === "not_enough_credits") throw new Error("Higgsfield no tiene saldo: cargá crédito en console.higgsfield.ai");
    throw new Error(`Higgsfield ${res.status}${detail ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 200)}` : ""}`);
  }
  return data;
};

/** Sube una imagen a Higgsfield y devuelve su URL pública (temporal). */
export const uploadImage = async (buffer, contentType = "image/jpeg", { fetchImpl = fetch } = {}) => {
  const slot = await hfFetch("/files/generate-upload-url", { method: "POST", body: { content_type: contentType }, fetchImpl });
  const put = await fetchImpl(slot.upload_url, {
    method: "PUT",
    headers: { "Content-Type": contentType, ...(slot.upload_headers || {}) },
    body: buffer,
    signal: AbortSignal.timeout(30000),
  });
  if (!put.ok) throw new Error(`Higgsfield subida ${put.status}`);
  return slot.public_url;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const extractImageUrl = (data) =>
  data?.images?.[0]?.url || data?.output?.images?.[0]?.url || data?.result?.images?.[0]?.url ||
  data?.image?.url || data?.output?.[0]?.url || data?.urls?.[0] || null;

/**
 * Genera una imagen con referencias. Devuelve { buffer, mime, url }.
 * Seedream no tiene 4:5: usamos 3:4 (1080x1440), que Instagram recorta apenas a 4:5.
 */
export const generateImage = async ({ prompt, references = [], aspect = "3:4", resolution = "2k" }, { fetchImpl = fetch, pollMs = 3000, maxWaitMs = 170000, wait = sleep } = {}) => {
  const refs = references.slice(0, 10);
  const queued = await hfFetch(`/${refs.length ? MODEL_EDIT() : MODEL_T2I()}`, {
    method: "POST",
    body: { prompt, aspect_ratio: aspect, resolution, ...(refs.length ? { image_urls: refs } : {}) },
    fetchImpl,
  });
  const statusUrl = queued.status_url || `/requests/${queued.request_id}/status`;
  const started = Date.now();
  let data = queued;
  while (!["completed", "failed", "nsfw", "cancelled"].includes(data?.status)) {
    if (Date.now() - started > maxWaitMs) throw new Error("Higgsfield tardó demasiado");
    await wait(pollMs);
    data = await hfFetch(statusUrl, { fetchImpl });
  }
  if (data.status !== "completed") throw new Error(data.status === "nsfw" ? "Higgsfield rechazó la imagen por su filtro de contenido" : `Higgsfield: ${data.status}`);
  const url = extractImageUrl(data);
  if (!url) throw new Error("Higgsfield no devolvió la imagen");
  const img = await fetchImpl(url, { signal: AbortSignal.timeout(60000) });
  if (!img.ok) throw new Error(`No se pudo bajar la imagen (${img.status})`);
  const mime = (img.headers.get("content-type") || "image/png").split(";")[0];
  return { buffer: Buffer.from(await img.arrayBuffer()), mime, url };
};
