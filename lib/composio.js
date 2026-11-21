// Llamadas a herramientas de Composio (usa la cuenta de Instagram ya conectada allá,
// cuya app de Meta está verificada: sirve mientras TixPays no tenga su verificación de negocio).
const BASE = "https://backend.composio.dev/api/v3/tools/execute";
const TIMEOUT_MS = 20000;

export const composioEnabled = () => Boolean(process.env.COMPOSIO_API_KEY);

export const executeComposio = async (slug, args, { fetchImpl = fetch } = {}) => {
  const res = await fetchImpl(`${BASE}/${slug}`, {
    method: "POST",
    headers: { "x-api-key": process.env.COMPOSIO_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      ...(process.env.COMPOSIO_CONNECTED_ACCOUNT_ID ? { connected_account_id: process.env.COMPOSIO_CONNECTED_ACCOUNT_ID } : {}),
      ...(process.env.COMPOSIO_USER_ID ? { user_id: process.env.COMPOSIO_USER_ID } : {}),
      arguments: args,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.successful === false) {
    throw new Error(`Composio ${slug} ${res.status}: ${String(json.error?.message || json.error || json.message || "").slice(0, 300)}`);
  }
  return json.data || {};
};

// Conversaciones recientes con sus últimos mensajes, en una sola llamada (más nuevas primero).
export const listRecentConversations = async (limit = 15, perConversation = 6) => {
  const data = await executeComposio("INSTAGRAM_LIST_ALL_CONVERSATIONS", {
    limit,
    fields: `id,updated_time,participants,messages.limit(${perConversation}){id,from,message,created_time,attachments}`,
  });
  return data.data || [];
};
