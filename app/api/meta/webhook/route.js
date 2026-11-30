// Webhook de Meta para WhatsApp e Instagram.
// URL para Meta: https://<dominio-del-proyecto>/api/meta/webhook
import { waitUntil } from "@vercel/functions";
import { isValidSignature, extractEvents, sendReply, sendInstagramPrivateReply } from "../../../../lib/meta.js";
import { claimEvent, getBotDb, rememberSent, wasSentByBot } from "../../../../lib/db.js";
import { isOptOut, saveOptOut } from "../../../../lib/followup.js";
import { handleIncoming, pauseConversation, takeoverActive, isBotEcho, FALLBACK_REPLY } from "../../../../lib/agent.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const UNSUPPORTED_REPLY = "Por acá no podemos escuchar audios ni ver fotos, ¿nos lo escribís así te ayudamos más rápido? 🙏";
const DEFAULT_COMMENT_REPLY =
  "¡Hola! 👋 Soy Tixy, de TixPays. Contame: ¿querés info de un evento o estás organizando uno? Te ayudo por acá.";

// Verificación: Meta llama con GET una sola vez al configurar el webhook.
export async function GET(req) {
  const p = new URL(req.url).searchParams;
  const expected = (process.env.META_VERIFY_TOKEN || "").trim();
  if (p.get("hub.mode") === "subscribe" && expected && p.get("hub.verify_token") === expected) {
    return new Response(p.get("hub.challenge") ?? "", { status: 200, headers: { "content-type": "text/plain" } });
  }
  return new Response("Forbidden", { status: 403 });
}

// Eventos: se responde 200 al instante y se procesa en segundo plano.
export async function POST(req) {
  const raw = Buffer.from(await req.arrayBuffer());
  if (!isValidSignature(raw, req.headers.get("x-hub-signature-256"))) {
    return new Response("Invalid signature", { status: 401 });
  }
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  if (process.env.BOT_ENABLED === "true") {
    waitUntil(processEvents(body).catch((err) => console.error("[Tixy]", err)));
  }
  return new Response("EVENT_RECEIVED", { status: 200 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Si alguien del equipo responde a mano desde Instagram, el bot se calla en esa conversación.
async function handleEcho(ev) {
  const db = await getBotDb();
  const key = { channel: ev.channel, userId: ev.userId };
  const isBot = async () =>
    (await wasSentByBot(ev.mid)) ||
    isBotEcho(ev.text, await db.collection("conversations").findOne(key), [UNSUPPORTED_REPLY, FALLBACK_REPLY]);
  if (await isBot()) return;
  await sleep(3000); // el eco puede llegar antes de que guardemos lo que mandó el bot
  if (await isBot()) return;
  await pauseConversation(db, key, "Respuesta manual del equipo");
}

async function processEvents(body) {
  for (const ev of extractEvents(body)) {
    try {
      if (!(await claimEvent(ev.mid))) continue; // reintento de Meta

      if (ev.kind === "echo") {
        await handleEcho(ev);
        continue;
      }
      if (ev.kind === "comment") {
        // Apagado por defecto: los comentarios públicos pasan por aprobación.
        if (process.env.IG_COMMENT_AUTOREPLY === "true" && process.env.IG_ACCESS_TOKEN) {
          await sendInstagramPrivateReply(ev.commentId, process.env.IG_COMMENT_REPLY || DEFAULT_COMMENT_REPLY);
        }
        continue;
      }
      if (ev.unsupported) {
        const convo = await (await getBotDb()).collection("conversations").findOne({ channel: ev.channel, userId: ev.userId });
        if (takeoverActive(convo)) continue;
        await rememberSent(await sendReply(ev, UNSUPPORTED_REPLY));
        continue;
      }

      if (ev.channel === "whatsapp" && isOptOut(ev.text)) {
        await saveOptOut(ev.userId);
        await sendReply(ev, "Listo, no te vamos a mandar más recordatorios por acá 👍 Si necesitás algo, escribinos cuando quieras.");
        continue;
      }

      let reply;
      try {
        reply = await handleIncoming(ev);
      } catch (err) {
        console.error(`[Tixy] error generando respuesta (${ev.channel}):`, err.message);
        reply = FALLBACK_REPLY;
      }
      if (reply) await rememberSent(await sendReply(ev, reply));
    } catch (err) {
      console.error(`[Tixy] error procesando ${ev.channel}:${ev.mid}:`, err.message);
    }
  }
}
