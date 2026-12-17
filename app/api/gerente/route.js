// El Gerente corre solo: un cron (cron-job.org, cada 5 min) llama GET /api/gerente?token=<POLL_TOKEN>.
// Va separado de /api/poll a propósito: si Tixy se cae, el Gerente lo detecta y avisa.
import crypto from "crypto";
import { runGerente } from "../../../lib/gerente.js";
import { getBotDb } from "../../../lib/db.js";
import { waitUntil } from "@vercel/functions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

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
  if (process.env.GERENTE_ENABLED === "false") return json({ ok: true, apagado: true });
  // Responde al toque (cron-job.org corta a los 30 s y desactiva el trabajo si falla seguido)
  // y la revisión sigue en segundo plano.
  const db = await getBotDb();
  await db.collection("state").updateOne({ _id: "gerente" }, { $set: { lastPingAt: new Date() } }, { upsert: true });
  waitUntil(
    runGerente({ getDb: async () => db })
      .then((out) => db.collection("state").updateOne({ _id: "gerente" }, { $set: { lastRunAt: new Date(), lastResult: out } }))
      .catch(async (err) => {
        console.error("[Gerente]", err.message);
        await db.collection("state").updateOne({ _id: "gerente" }, { $set: { lastError: { at: new Date(), message: String(err.message).slice(0, 300) } } }).catch(() => {});
      })
  );
  return json({ ok: true, revisando: true });
}

export const POST = GET;
