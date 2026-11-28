// Panel mínimo para el equipo y para la tarea horaria de Claude.
// GET  /api/admin/alerts?token=...            → derivaciones abiertas y conversaciones en pausa
// POST /api/admin/alerts  {action, ...}       → "resolver" {id} | "reactivar" {channel, userId}
// Autenticación: header "Authorization: Bearer <ADMIN_TOKEN>" o ?token=<ADMIN_TOKEN>.
import crypto from "crypto";
import { ObjectId } from "mongodb";
import { getBotDb } from "../../../../lib/db.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const authorized = (req) => {
  const expected = (process.env.ADMIN_TOKEN || "").trim();
  if (expected.length < 16) return false;
  const header = req.headers.get("authorization") || "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : new URL(req.url).searchParams.get("token") || "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export async function GET(req) {
  if (!authorized(req)) return json({ error: "No autorizado" }, 401);
  const db = await getBotDb();
  const [alertas, pausadas, recientes] = await Promise.all([
    db.collection("alerts").find({ resolved: { $ne: true } }).sort({ createdAt: -1 }).limit(50).toArray(),
    db.collection("conversations").find({ humanTakeover: true }).sort({ takeoverAt: -1 }).limit(50)
      .project({ channel: 1, userId: 1, profileName: 1, takeoverAt: 1, takeoverReason: 1, messages: { $slice: -4 } }).toArray(),
    db.collection("conversations").find({ lastBotReplyAt: { $gte: new Date(Date.now() - 24 * 3600 * 1000) } })
      .sort({ lastBotReplyAt: -1 }).limit(50)
      .project({ channel: 1, userId: 1, profileName: 1, lastBotReplyAt: 1, messages: { $slice: -2 } }).toArray(),
  ]);
  return json({
    generado: new Date().toISOString(),
    alertas_abiertas: alertas.map(({ _id, ...a }) => ({ id: String(_id), ...a })),
    conversaciones_en_pausa: pausadas.map(({ _id, ...c }) => c),
    respondidas_por_el_bot_24h: recientes.map(({ _id, ...c }) => c),
  });
}

export async function POST(req) {
  if (!authorized(req)) return json({ error: "No autorizado" }, 401);
  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: "JSON inválido" }, 400);
  }
  const db = await getBotDb();
  if (body.action === "resolver" && ObjectId.isValid(body.id)) {
    const r = await db.collection("alerts").updateOne({ _id: new ObjectId(body.id) }, { $set: { resolved: true, resolvedAt: new Date() } });
    return json({ ok: r.matchedCount === 1 });
  }
  if (body.action === "reactivar" && body.channel && body.userId) {
    const r = await db.collection("conversations").updateOne(
      { channel: String(body.channel), userId: String(body.userId) },
      { $set: { humanTakeover: false, resumedAt: new Date() } }
    );
    return json({ ok: r.matchedCount === 1 });
  }
  // Promo por evento para los recordatorios: {action:"promo", evento_id, cupon} / {action:"sin_promo", evento_id}
  if (body.action === "promo" && body.evento_id && body.cupon) {
    await db.collection("promos").updateOne(
      { _id: String(body.evento_id) },
      { $set: { cupon: String(body.cupon).slice(0, 40), activo: true, updatedAt: new Date() } },
      { upsert: true }
    );
    return json({ ok: true });
  }
  if (body.action === "sin_promo" && body.evento_id) {
    await db.collection("promos").updateOne({ _id: String(body.evento_id) }, { $set: { activo: false, updatedAt: new Date() } });
    return json({ ok: true });
  }
  return json({ error: "Acción no válida" }, 400);
}
