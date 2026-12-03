// Lo llama un cron cada minuto: GET /api/poll?token=<POLL_TOKEN>
import crypto from "crypto";
import { runPoll } from "../../../lib/poll.js";
import { runCanal } from "../../../lib/canal.js";
import { isGloballyPaused } from "../../../lib/settings.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const authorized = (req) => {
  const expected = (process.env.POLL_TOKEN || process.env.ADMIN_TOKEN || "").trim();
  if (expected.length < 16) return false;
  const header = req.headers.get("authorization") || "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : new URL(req.url).searchParams.get("token") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function GET(req) {
  if (!authorized(req)) return json({ error: "No autorizado" }, 401);
  if (process.env.BOT_ENABLED !== "true") return json({ ok: true, apagado: true });
  try {
    const dms = (await isGloballyPaused().catch(() => false)) ? { pausado: true } : await runPoll();
    const canal = await runCanal().catch((err) => ({ canal_error: err.message }));
    return json({ ok: true, ...dms, ...canal });
  } catch (err) {
    console.error("[Tixy] poll:", err.message);
    return json({ ok: false, error: err.message }, 500);
  }
}

export const POST = GET;
