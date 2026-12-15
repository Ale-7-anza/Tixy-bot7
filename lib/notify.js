// Avisos al equipo cuando Tixy deriva una conversación.
// Telegram es el canal confiable (sin ventana de 24 h). WhatsApp al dueño queda como respaldo:
// solo llega si el dueño le escribió al número del bot en las últimas 24 h (regla de Meta).
import { sendWhatsAppText } from "./meta.js";
import { destino } from "./telegram.js";

const TIMEOUT_MS = 10000;

export const formatAlert = ({ channel, userId, profileName, motivo, urgencia, ultimoMensaje, casoId }) =>
  [
    `${urgencia === "alta" ? "🚨" : "🔔"} Tixy derivó una conversación (${urgencia || "normal"})${casoId ? ` · caso ${String(casoId).slice(-5)}` : ""}`,
    `Canal: ${channel === "instagram" ? "Instagram DM" : "WhatsApp"}`,
    `Usuario: ${profileName ? `@${profileName}` : userId}`,
    `Motivo: ${motivo}`,
    ultimoMensaje ? `Último mensaje: "${String(ultimoMensaje).slice(0, 300)}"` : null,
    "Tixy quedó en pausa en ese chat. Respondé acá (ej: \"respondele: ...\") y se lo mando por Instagram.",
  ].filter(Boolean).join("\n");

// bot: a qué tema de la oficina va (gerente, tixy, canal, creativo, seguimiento).
export const sendTelegram = async (text, { bot = "gerente", token = process.env.TELEGRAM_BOT_TOKEN, chatId, fetchImpl = fetch } = {}) => {
  const dest = chatId ? { chat_id: chatId } : await destino(bot);
  if (!token || !dest.chat_id) return false;
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...dest, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Telegram ${res.status}`);
  return true;
};

// Devuelve la lista de canales por los que salió el aviso.
export const notifyOwner = async (alert, { telegram = (t) => sendTelegram(t, { bot: "tixy" }), whatsapp = sendWhatsAppText } = {}) => {
  const text = formatAlert(alert);
  const sent = [];
  try {
    if (await telegram(text)) sent.push("telegram");
  } catch (err) {
    console.warn("[Tixy] aviso por Telegram falló:", err.message);
  }
  const owner = (process.env.OWNER_WHATSAPP || "").replace(/\D/g, "");
  if (owner) {
    try {
      await whatsapp(owner, text);
      sent.push("whatsapp");
    } catch (err) {
      console.warn("[Tixy] aviso por WhatsApp falló:", err.message);
    }
  }
  return sent;
};
