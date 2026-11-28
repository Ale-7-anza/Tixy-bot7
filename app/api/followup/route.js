// Lo llama un cron cada 15 minutos: GET /api/followup?token=<POLL_TOKEN>
import crypto from "crypto";
import { runFollowups } from "../../../lib/followup.js";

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

export async function GET(req) {
  if (!authorized(req)) return Response.json({ error: "No autorizado" }, { status: 401 });
  try {
    const r = await runFollowups();
    return Response.json({ ok: true, ...r, detalle: undefined, previstos: r.detalle?.length || 0 });
  } catch (err) {
    console.error("[Tixy] followup:", err.message);
    return Response.json({ ok: false, error: err.message }, { status: 500 });
  }
}

export const POST = GET;
