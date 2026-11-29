// Chequeo de conexiones sin responder a nadie: GET /api/health?token=<POLL_TOKEN>
// Con &avisar=1 además manda un mensaje de prueba por Telegram.
import crypto from "crypto";
import { getBotDb } from "../../../lib/db.js";
import { apiGet } from "../../../lib/publicapi.js";
import { listRecentConversations } from "../../../lib/composio.js";
import { sendTelegram } from "../../../lib/notify.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const authorized = (req) => {
  const expected = (process.env.POLL_TOKEN || process.env.ADMIN_TOKEN || "").trim();
  if (expected.length < 16) return false;
  const given = new URL(req.url).searchParams.get("token") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const check = async (fn) => {
  try {
    return { ok: true, ...(await fn()) };
  } catch (err) {
    return { ok: false, error: String(err.message || err).replace(/mongodb(\+srv)?:\/\/[^\s]+/g, "mongodb://***").slice(0, 300) };
  }
};

export async function GET(req) {
  if (!authorized(req)) return Response.json({ error: "No autorizado" }, { status: 401 });
  const avisar = new URL(req.url).searchParams.get("avisar") === "1";
  const ownId = String(process.env.IG_USER_ID || "");

  const [tixpays, bot, instagram, claude, telegram] = await Promise.all([
    check(async () => {
      const list = (await apiGet("/api/events/public")) || [];
      return { fuente: "API pública", eventos_publicados: list.length, proximo: list[0]?.name || null };
    }),
    check(async () => {
      const db = await getBotDb();
      await db.collection("state").updateOne({ _id: "health" }, { $set: { at: new Date() } }, { upsert: true });
      return { base: db.databaseName, escritura: "ok" };
    }),
    check(async () => {
      const convs = await listRecentConversations(5, 1);
      const people = convs.flatMap((c) => c.participants?.data || []);
      const own = people.find((p) => String(p.id) === ownId);
      // La cuenta conectada es la que aparece en todos los chats.
      const counts = {};
      for (const p of people) counts[p.username || p.id] = (counts[p.username || p.id] || 0) + 1;
      const conectada = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || "(sin chats)";
      const first = convs[0] || {};
      return {
        cuenta_conectada: own?.username || conectada, es_tixpays: Boolean(own), chats_leidos: convs.length,
        formato: { campos: Object.keys(first), participants: JSON.stringify(first.participants ?? null).slice(0, 300) },
      };
    }),
    check(async () => {
      const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {
        headers: { "x-api-key": process.env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`Anthropic ${res.status}`);
      return { modelo: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5" };
    }),
    check(async () => {
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (!token || !process.env.TELEGRAM_CHAT_ID) throw new Error("Faltan TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID");
      const me = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(10000) }).then((r) => r.json());
      if (!me.ok) throw new Error("Token de Telegram inválido");
      if (avisar) await sendTelegram("✅ Prueba de Tixy: los avisos de TixPays llegan acá.");
      return { bot: `@${me.result.username}`, mensaje_de_prueba: avisar ? "enviado" : "no (agregá &avisar=1)" };
    }),
  ]);

  const todo_ok = [tixpays, bot, instagram, claude, telegram].every((c) => c.ok) && instagram.es_tixpays;
  return Response.json(
    { todo_ok, bot_encendido: process.env.BOT_ENABLED === "true", tixpays, base_del_bot: bot, instagram, claude, telegram },
    { headers: { "cache-control": "no-store" } }
  );
}
