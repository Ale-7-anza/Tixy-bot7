// Webhook de Telegram.
//  - Chat privado de Ale (TELEGRAM_CHAT_ID): habla con el Gerente.
//  - Grupo de la oficina (con temas): cada tema es un bot. El Gerente atiende su tema y cada bot el suyo,
//    donde el equipo le enseña, lo corrige o le pide cosas. Se instala escribiendo /instalar en el grupo.
import crypto from "crypto";
import { waitUntil } from "@vercel/functions";
import { handleAdminMessage } from "../../../lib/admin.js";
import { handleBotMessage } from "../../../lib/trainer.js";
import { BOTS } from "../../../lib/training.js";
import { claimEvent } from "../../../lib/db.js";
import { tgCall, getOficina, setupOficina, botDelTema, clearOficinaCache, TEMAS } from "../../../lib/telegram.js";
import { imagenDelMensaje, guardarImagenTelegram } from "../../../lib/telegram-media.js";
import { getBotDb } from "../../../lib/db.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const telegramSecret = () =>
  crypto.createHash("sha256").update(`tixy-telegram:${process.env.TELEGRAM_BOT_TOKEN || ""}`).digest("hex").slice(0, 48);

const BIENVENIDA = {
  gerente: "🧑‍💼 Acá te escribo yo, el Gerente: pendientes, parte diario y revisiones. Pedime lo que necesites y se lo paso al sector que corresponde.",
  tixy: "💬 Soy Tixy. Acá me enseñan: decime reglas (\"las puertas abren a las 23\"), corregime (\"lo que le dijiste a @juan estuvo mal, tenías que...\"), pasame información, o pedime que pruebe cómo respondería algo. Los casos que derivo también llegan acá.",
  canal: "📣 Soy el Canal. Acá te mando los mensajes para el canal de difusión. Pedime cambios (\"más corto\", \"otro llamado a la acción\") o enseñame cómo te gustan.",
  creativo: "💡 Soy el Creativo. Pedime ideas (\"un reel para SABROSO\") y enseñame tu estilo: qué te gusta, qué no, cómo cierran los posts.",
  seguimiento: "📲 Soy el Seguimiento. Todavía estoy apagado; cuando me prendan, acá vas a ver los recordatorios de compra que mando.",
};

export async function POST(req) {
  if (req.headers.get("x-telegram-bot-api-secret-token") !== telegramSecret()) return new Response("forbidden", { status: 403 });
  const update = await req.json().catch(() => ({}));
  const msg = update.message || update.edited_message;
  if (!msg || msg.from?.is_bot) return new Response("ok");
  const imagen = imagenDelMensaje(msg);
  if (!msg.text && !imagen) return new Response("ok");

  const chatId = String(msg.chat?.id || "");
  const ale = String(process.env.TELEGRAM_CHAT_ID || "");
  const privado = msg.chat?.type === "private";
  const thread = msg.message_thread_id;
  const autor = msg.from?.first_name || msg.from?.username || "";
  const say = (text) => tgCall("sendMessage", {
    chat_id: chatId, ...(thread && msg.is_topic_message ? { message_thread_id: thread } : {}),
    text: String(text).slice(0, 4000), disable_web_page_preview: true,
  }).catch((e) => console.warn("[Telegram]", e.message));

  // Instalar la oficina: solo Ale, desde el grupo.
  if (!privado && msg.text && /^\/(instalar|oficina)\b/.test(msg.text.trim())) {
    if (String(msg.from?.id) !== ale) return new Response("ok");
    waitUntil((async () => {
      try {
        const topics = await setupOficina(chatId);
        for (const t of TEMAS) {
          await tgCall("sendMessage", { chat_id: chatId, message_thread_id: topics[t.bot], text: BIENVENIDA[t.bot] }).catch(() => {});
        }
        await say(`✅ Oficina instalada: ${TEMAS.length} temas, uno por bot. Desde ahora cada bot escribe y escucha en el suyo.`);
      } catch (err) {
        await say(`No pude crear los temas: ${err.message}. Revisá que el grupo tenga "Temas" activados y que el bot sea administrador con permiso para gestionar temas.`);
      }
    })());
    return new Response("ok");
  }

  let bot = null;
  if (privado) {
    if (chatId !== ale) return new Response("ok");
    bot = "gerente";
  } else {
    const oficina = await getOficina();
    if (!oficina || oficina.groupId !== chatId) {
      clearOficinaCache();
      return new Response("ok");
    }
    bot = botDelTema(oficina, thread);
    if (!bot) return new Response("ok"); // tema General u otro: no es de ningún bot
  }

  // Imágenes: material gráfico para el Creativo (en su tema, o en el chat privado de Ale).
  if (imagen) {
    waitUntil((async () => {
      if (!(await claimEvent(`tg_${update.update_id}`).catch(() => true))) return;
      if (bot !== "creativo" && !privado) {
        if (!msg.media_group_id || msg.caption) await say("Las imágenes para las piezas mandáselas al Creativo, en su tema 🙌");
        return;
      }
      try {
        const r = await guardarImagenTelegram(await getBotDb(), msg, { autor });
        if (r) await say(r);
      } catch (err) {
        console.error("[Telegram imagen]", err.message);
        await say(`No pude guardar la imagen: ${err.message}`);
      }
    })());
    return new Response("ok");
  }

  waitUntil((async () => {
    if (!(await claimEvent(`tg_${update.update_id}`).catch(() => true))) return;
    await tgCall("sendChatAction", { chat_id: chatId, ...(thread ? { message_thread_id: thread } : {}), action: "typing" }).catch(() => {});
    try {
      let answer;
      if (bot === "gerente") answer = await handleAdminMessage(msg.text, { reply: say, autor: privado ? "" : autor });
      else if (BOTS[bot]) answer = await handleBotMessage(bot, msg.text, { reply: say, autor });
      else answer = BIENVENIDA[bot] || "Este tema no tiene un bot activo todavía.";
      await say(answer);
    } catch (err) {
      console.error(`[Telegram ${bot}]`, err.message);
      await say("No pude hacerlo, hubo un error. Probá de nuevo en un rato.");
    }
  })());
  return new Response("ok");
}
