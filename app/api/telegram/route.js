// Webhook de Telegram: solo atiende mensajes del chat de Ale (TELEGRAM_CHAT_ID).
import crypto from "crypto";
import { waitUntil } from "@vercel/functions";
import { handleAdminMessage } from "../../../lib/admin.js";
import { claimEvent } from "../../../lib/db.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const telegramSecret = () =>
  crypto.createHash("sha256").update(`tixy-telegram:${process.env.TELEGRAM_BOT_TOKEN || ""}`).digest("hex").slice(0, 48);

const tg = (method, body) =>
  fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, ...body }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);

const say = (text) => tg("sendMessage", { text: String(text).slice(0, 4000), disable_web_page_preview: true });

export async function POST(req) {
  if (req.headers.get("x-telegram-bot-api-secret-token") !== telegramSecret()) return new Response("forbidden", { status: 403 });
  const update = await req.json().catch(() => ({}));
  const msg = update.message || update.edited_message;
  const chatId = String(msg?.chat?.id || "");
  if (!msg?.text || chatId !== String(process.env.TELEGRAM_CHAT_ID)) return new Response("ok");

  waitUntil((async () => {
    if (!(await claimEvent(`tg_${update.update_id}`).catch(() => true))) return;
    await tg("sendChatAction", { action: "typing" });
    try {
      const answer = await handleAdminMessage(msg.text, { reply: say });
      await say(answer);
    } catch (err) {
      console.error("[Tixy admin]", err.message);
      await say("No pude hacerlo, hubo un error. Probá de nuevo en un rato.");
    }
  })());
  return new Response("ok");
}
