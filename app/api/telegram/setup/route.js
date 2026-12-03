// Conecta el bot de Telegram con Tixy (una sola vez): GET /api/telegram/setup?token=<POLL_TOKEN>
import crypto from "crypto";
import { telegramSecret } from "../route.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const authorized = (req) => {
  const expected = (process.env.POLL_TOKEN || process.env.ADMIN_TOKEN || "").trim();
  const given = new URL(req.url).searchParams.get("token") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return expected.length >= 16 && a.length === b.length && crypto.timingSafeEqual(a, b);
};

export async function GET(req) {
  if (!authorized(req)) return Response.json({ error: "No autorizado" }, { status: 401 });
  const url = `${new URL(req.url).origin}/api/telegram`;
  const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url, secret_token: telegramSecret(), allowed_updates: ["message", "edited_message"], drop_pending_updates: true }),
  }).then((r) => r.json()).catch((e) => ({ ok: false, description: e.message }));
  if (res.ok) {
    await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: "✅ Listo, ya me podés manejar desde acá. Probá: \"estado\"" }),
    }).catch(() => {});
  }
  return Response.json({ ok: Boolean(res.ok), detalle: res.description || "" });
}
