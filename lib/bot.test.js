import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { ObjectId } from "mongodb";
import { isValidSignature, extractEvents } from "./meta.js";
import { phoneRegex, formatMoney, formatDate, buildEventLink, splitText, splitBubbles, sendBubbles } from "./format.js";
import { calcularNivel, handleIncoming, createToolRunner, toolsFor, takeoverActive, isBotEcho, FALLBACK_REPLY } from "./agent.js";
import { searchEvents, getEventDetails, apiGet, clearApiCache } from "./publicapi.js";
import { notifyOwner, formatAlert } from "./notify.js";
import { buildSystemPrompt } from "./prompt.js";

// ---------- DB falsa (solo lectura para TixPays, registra escrituras del bot) ----------
const matches = (doc, filter) =>
  Object.entries(filter).every(([k, cond]) => {
    if (k === "$or") return cond.some((f) => matches(doc, f));
    const v = doc[k];
    if (cond instanceof RegExp) return cond.test(String(v ?? ""));
    if (cond && typeof cond === "object" && !(cond instanceof ObjectId) && !(cond instanceof Date)) {
      return Object.entries(cond).every(([op, x]) => {
        if (op === "$in") return x.some((y) => String(y) === String(v));
        if (op === "$gte") return v >= x;
        return true;
      });
    }
    return String(v) === String(cond);
  });

const fakeDb = (data) => {
  const writes = [];
  return {
    writes,
    collection: (name) => ({
      find: (filter = {}) => {
        let rows = (data[name] || []).filter((d) => matches(d, filter));
        const cursor = {
          sort: () => cursor,
          limit: (n) => { rows = rows.slice(0, n); return cursor; },
          toArray: async () => rows,
        };
        return cursor;
      },
      findOne: async (filter = {}) => (data[name] || []).find((d) => matches(d, filter)) || null,
      updateOne: async (...args) => { writes.push([name, ...args]); },
      insertOne: async (...args) => { writes.push([name, "insert", ...args]); },
    }),
  };
};

const ORG = { _id: new ObjectId(), name: "Sur Producciones", slug: "sur" };
const EV = { _id: new ObjectId(), name: "Noche Electrónica", slug: "noche", status: "published", date: new Date("2026-11-07T02:00:00Z"), location: "Club Central", organization: ORG._id };
const USER = { _id: new ObjectId(), first_name: "Sofi", phone: "+54 3827 43-8139" };

const DATA = {
  organizations: [ORG],
  events: [EV, { ...EV, _id: new ObjectId(), name: "Borrador", status: "draft" }],
  ticket_types: [
    { _id: new ObjectId(), event: EV._id, status: "active", name: "General", price: 15000, serviceFee: 1500, quota: 100, sold: 100 },
    { _id: new ObjectId(), event: EV._id, status: "active", name: "VIP", price: 30000, serviceFee: 0, quota: 50, sold: 40 },
  ],
  products: [{ _id: new ObjectId(), event: EV._id, listed: true, name: "Combo Fernet", price: 9000 }],
  users: [USER],
  payment_intents: [{
    _id: new ObjectId(), buyer: USER._id, event: EV._id, status: "approved", createdAt: new Date("2026-10-20T15:00:00Z"),
    items: [{ name: "General", quantity: 2 }], totalAmount: 33000, consumptionsAmount: 0, passes: [new ObjectId(), new ObjectId()],
    buyerEmail: "sofia@gmail.com",
  }],
  consumption_orders: [],
};
const NOW = new Date("2026-10-29T12:00:00Z");

// ---------- Tests ----------
test("firma de Meta: válida con cualquiera de los secrets, inválida si no", () => {
  const body = Buffer.from('{"object":"instagram"}');
  const sig = (s) => "sha256=" + crypto.createHmac("sha256", s).update(body).digest("hex");
  assert.equal(isValidSignature(body, sig("a"), ["a", "b"]), true);
  assert.equal(isValidSignature(body, sig("b"), ["a", "b"]), true);
  assert.equal(isValidSignature(body, sig("c"), ["a", "b"]), false);
  assert.equal(isValidSignature(body, undefined, ["a"]), false);
  assert.equal(isValidSignature(body, sig("a"), []), false);
});

test("extractEvents: WhatsApp e Instagram (ecos aparte, comentarios con palabra clave)", () => {
  const wa = extractEvents({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "PN" }, contacts: [{ profile: { name: "Sofi" } }], messages: [
      { id: "w1", from: "5493827438139", type: "text", text: { body: "hola" } },
      { id: "w2", from: "5493827438139", type: "audio" },
    ] } }] }],
  }, []);
  assert.deepEqual(wa.map((e) => [e.mid, e.text, e.unsupported]), [["w1", "hola", false], ["w2", null, true]]);

  const ig = extractEvents({
    object: "instagram",
    entry: [{ id: "OWN", messaging: [
      { sender: { id: "U1" }, message: { mid: "m1", text: "info" } },
      { sender: { id: "OWN" }, recipient: { id: "U1" }, message: { mid: "m2", text: "eco", is_echo: true } },
    ], changes: [
      { field: "comments", value: { id: "c1", text: "quiero entradas", from: { id: "U3" } } },
      { field: "comments", value: { id: "c2", text: "lindo", from: { id: "U4" } } },
    ] }],
  }, ["ENTRADA"]);
  assert.deepEqual(ig.map((e) => [e.kind, e.mid, e.userId]), [["message", "m1", "U1"], ["echo", "m2", "U1"], ["comment", "comment_c1", undefined]]);
});

test("formato: teléfono, plata, fecha, link, cortes", () => {
  const rx = phoneRegex("5493827438139");
  assert.ok(rx.test("+54 3827 43-8139"));
  assert.ok(rx.test("3827438139"));
  assert.ok(!rx.test("+54 3827 43-8130"));
  assert.equal(phoneRegex("123"), null);
  assert.equal(formatMoney(15000), "$15.000");
  assert.match(formatDate("2026-11-07T02:00:00Z"), /6\/11.*23:00/);
  process.env.FRONT_URL = "https://tixpays.com/";
  assert.equal(buildEventLink(EV, ORG), "https://tixpays.com/eventos/sur/noche");
  const parts = splitText("a ".repeat(100), 30);
  assert.ok(parts.every((p) => p.length <= 30));
});

test("calcularNivel", () => {
  assert.equal(calcularNivel({ asistentes: 2000 }), "A");
  assert.equal(calcularNivel({ tipoEvento: "festival" }), "A");
  assert.equal(calcularNivel({ asistentes: 500, recurrente: true }), "B");
  assert.equal(calcularNivel({ asistentes: 500 }), "C");
  assert.equal(calcularNivel({}), null);
});

test("handleIncoming: usa herramientas y guarda la conversación en la base del bot", async () => {
  const botDb = fakeDb({});
  const calls = [];
  const callClaude = async (body) => {
    calls.push(body);
    if (calls.length === 1) return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "buscar_eventos", input: {} }] };
    return { stop_reason: "end_turn", content: [{ type: "text", text: "Tenemos Noche Electrónica el viernes 🎉" }] };
  };
  const runTool = async (name) => ({ eventos: [{ nombre: "Noche Electrónica" }], tool: name });
  const reply = await handleIncoming(
    { channel: "whatsapp", userId: "5493827438139", text: "¿qué eventos hay?" },
    { callClaude, getDb: async () => botDb, runTool }
  );
  assert.equal(reply, "Tenemos Noche Electrónica el viernes 🎉");
  assert.equal(JSON.parse(calls[1].messages.at(-1).content[0].content).tool, "buscar_eventos");
  const saved = botDb.writes.at(-1);
  assert.equal(saved[0], "conversations");
  assert.deepEqual(saved[2].$push.messages.$each.map((m) => m.role), ["user", "assistant"]);
});

test("handleIncoming: derivada no responde; sin texto usa respaldo", async () => {
  const derived = fakeDb({ conversations: [{ channel: "instagram", userId: "U1", humanTakeover: true }] });
  assert.equal(await handleIncoming({ channel: "instagram", userId: "U1", text: "hola" }, { getDb: async () => derived, callClaude: async () => { throw new Error("no"); } }), null);
  const empty = fakeDb({});
  assert.equal(await handleIncoming({ channel: "instagram", userId: "U2", text: "hola" }, { getDb: async () => empty, callClaude: async () => ({ stop_reason: "end_turn", content: [] }) }), FALLBACK_REPLY);
});

test("pausa por derivación: vence después de HUMAN_TAKEOVER_HOURS", () => {
  delete process.env.HUMAN_TAKEOVER_HOURS;
  const now = Date.now();
  assert.equal(takeoverActive({ humanTakeover: true, takeoverAt: new Date(now - 3600e3) }, now), true);
  assert.equal(takeoverActive({ humanTakeover: true, takeoverAt: new Date(now - 13 * 3600e3) }, now), false);
  assert.equal(takeoverActive({ humanTakeover: false }, now), false);
  process.env.HUMAN_TAKEOVER_HOURS = "24";
  assert.equal(takeoverActive({ humanTakeover: true, takeoverAt: new Date(now - 13 * 3600e3) }, now), true);
  delete process.env.HUMAN_TAKEOVER_HOURS;
});

test("handleIncoming: con la pausa vencida el bot retoma", async () => {
  const db = fakeDb({ conversations: [{ channel: "instagram", userId: "U9", humanTakeover: true, takeoverAt: new Date(Date.now() - 48 * 3600e3) }] });
  const reply = await handleIncoming({ channel: "instagram", userId: "U9", text: "hola" }, {
    getDb: async () => db, callClaude: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: "¡Hola!" }] }),
  });
  assert.equal(reply, "¡Hola!");
  assert.ok(db.writes.some(([c, , u]) => c === "conversations" && u.$set?.humanTakeover === false));
});

test("isBotEcho: reconoce lo que respondió el bot y no lo que escribe una persona", () => {
  const convo = { messages: [{ role: "user", content: "hola" }, { role: "assistant", content: "¡Hola! 🙌 Entrás a www.tixpays.com y elegís el evento." }] };
  assert.equal(isBotEcho("Entrás a www.tixpays.com y elegís el evento.", convo), true);
  assert.equal(isBotEcho("Hola, soy Ale, ya te reviso la compra", convo), false);
  assert.equal(isBotEcho(FALLBACK_REPLY, {}, [FALLBACK_REPLY]), true);
  assert.equal(isBotEcho("", convo), false);
});

test("escalar_a_humano: pausa, guarda alerta y avisa al equipo", async () => {
  const db = fakeDb({});
  const avisos = [];
  const run = createToolRunner({ getDb: async () => db, notify: async (a) => { avisos.push(a); return ["telegram"]; } });
  const r = await run("escalar_a_humano", { motivo: "Entrada ya utilizada", urgencia: "alta" }, { channel: "instagram", userId: "U5", text: "me dice ya utilizada" });
  assert.equal(r.ok, true);
  assert.ok(db.writes.some(([c, , u]) => c === "conversations" && u.$set.humanTakeover === true));
  const alerta = db.writes.find(([c, op]) => c === "alerts" && op === "insert")[2];
  assert.equal(alerta.resolved, false);
  assert.equal(alerta.urgencia, "alta");
  assert.equal(avisos[0].motivo, "Entrada ya utilizada");
});

test("notifyOwner: Telegram primero, WhatsApp de respaldo, sin romper si fallan", async () => {
  process.env.OWNER_WHATSAPP = "+54 9 3827 43-8139";
  const wa = [];
  const sent = await notifyOwner({ channel: "instagram", userId: "U5", motivo: "x" }, {
    telegram: async () => { throw new Error("caído"); },
    whatsapp: async (to, text) => { wa.push([to, text]); },
  });
  assert.deepEqual(sent, ["whatsapp"]);
  assert.equal(wa[0][0], "5493827438139");
  delete process.env.OWNER_WHATSAPP;
  assert.match(formatAlert({ channel: "instagram", userId: "U5", motivo: "Lead", urgencia: "alta" }), /🚨.*Instagram DM.*Lead/s);
});

test("prompt: reglas aprobadas y modo organizador", () => {
  delete process.env.ORGANIZER_MODE;
  const p = buildSystemPrompt("instagram");
  assert.ok(!p.includes("[COMPLETAR]"));
  assert.match(p, /comprar con cuenta o sin cuenta/);
  assert.match(p, /Valen solo para ese evento/);
  assert.match(p, /NUNCA mandes a nadie a hablar con el organizador/);
  assert.match(p, /pasarlo al equipo comercial/);
  assert.match(p, /\+ costo de servicio/);
  assert.match(p, /no mientas/);
  assert.match(p, /Tranqui, no te preocupes/);
  const ejemplos = p.slice(p.indexOf("EJEMPLOS DE ESTILO"));
  assert.doesNotMatch(ejemplos, /qué macana|Uh,/);
  process.env.ORGANIZER_MODE = "vender";
  assert.match(buildSystemPrompt("instagram"), /consultor B2B/);
  delete process.env.ORGANIZER_MODE;
});

// ---------- Modo revisión (Composio) ----------
import { classifyConversation, runPoll, listChangedConversations, messageKind, UNSUPPORTED_REPLY } from "./poll.js";

const OWN = "17841428396383255";
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "+0000");
const conv = (userId, msgs) => ({
  id: `c_${userId}`,
  participants: { data: [{ id: OWN, username: "tixpays" }, { id: userId, username: `u${userId}` }] },
  // Un mensaje vacío simula un audio o una foto.
  messages: { data: msgs.map(([id, from, message, at]) => ({ id, from: { id: from }, message, created_time: iso(at), ...(message === "" ? { attachments: { data: [{ id: "a" }] } } : {}) })) },
});

test("classifyConversation: junta mensajes pendientes, detecta respuesta propia y descarta viejos", () => {
  const now = Date.parse("2026-11-21T12:00:00Z");
  const since = now - 3600e3;
  const pend = classifyConversation(conv("U1", [
    ["m3", "U1", "para el sábado", now - 60e3],
    ["m2", "U1", "hola, cómo compro?", now - 120e3],
    ["m1", OWN, "¡Hola!", now - 300e3],
  ]), { ownId: OWN, since, now });
  assert.deepEqual([pend.action, pend.newestMid, pend.text], ["reply", "m3", "hola, cómo compro?\npara el sábado"]);

  const own = classifyConversation(conv("U2", [["m5", OWN, "te reviso", now - 60e3], ["m4", "U2", "?", now - 90e3]]), { ownId: OWN, since, now });
  assert.equal(own.action, "own");

  const old = classifyConversation(conv("U3", [["m6", "U3", "hola", since - 1]]), { ownId: OWN, since, now });
  assert.equal(old.action, "skip");

  const sticker = classifyConversation(conv("U4", [["m7", "U4", "", now - 10e3]]), { ownId: OWN, since, now });
  assert.equal(sticker.unsupported, true);
});

test("classifyConversation: la bienvenida automática a seguidores nuevos no es charla ni respuesta del equipo", () => {
  const now = Date.parse("2026-12-26T15:00:00Z");
  const since = now - 3600e3;
  const bienvenida = (id, at) => ({
    id, from: { id: OWN, username: "tixpays" }, message: "", created_time: iso(at),
    attachments: { data: [{ generic_template: { title: "¡Ey! 👋😎 ¿Todo bien?", cta: [{ title: "Si dale! quiero eso😎", type: "postback" }] } }] },
  });
  const base = (msgs) => ({ id: "c", participants: { data: [{ id: OWN, username: "tixpays" }, { id: "F1", username: "seguidor" }] }, messages: { data: msgs } });
  assert.equal(messageKind(bienvenida("w", now)), "auto");
  const solo = classifyConversation(base([bienvenida("w1", now - 60e3)]), { ownId: OWN, since, now });
  assert.equal(solo.action, "skip");
  assert.equal(solo.auto, "w1");
  // tocar el botón no dispara a Tixy
  const boton = classifyConversation(base([
    { id: "u1", from: { id: "F1" }, message: "Si dale! quiero eso😎", created_time: iso(now - 30e3) },
    bienvenida("w2", now - 60e3),
  ]), { ownId: OWN, since, now });
  assert.equal(boton.action, "skip");
  // una pregunta de verdad después de la bienvenida sí
  const pregunta = classifyConversation(base([
    { id: "u2", from: { id: "F1" }, message: "cuándo es el próximo evento?", created_time: iso(now - 30e3) },
    bienvenida("w3", now - 60e3),
  ]), { ownId: OWN, since, now });
  assert.deepEqual([pregunta.action, pregunta.text], ["reply", "cuándo es el próximo evento?"]);
});

const pollDb = (initial = {}) => {
  const docs = { state: [], conversations: [], ...initial };
  const db = fakeDb(docs);
  const col = db.collection;
  db.collection = (name) => ({
    ...col(name),
    updateOne: async (filter, update, opts) => {
      db.writes.push([name, filter, update, opts]);
      const rows = docs[name] || (docs[name] = []);
      let doc = rows.find((d) => matches(d, filter));
      if (!doc && opts?.upsert) { doc = { ...filter, ...(update.$setOnInsert || {}) }; rows.push(doc); }
      if (doc && update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          const path = k.split(".");
          let target = doc;
          for (const p of path.slice(0, -1)) target = target[p] || (target[p] = {});
          target[path.at(-1)] = v;
        }
      }
    },
  });
  return db;
};

test("runPoll: responde lo pendiente, una sola vez, y pausa si respondió una persona", async () => {
  process.env.IG_USER_ID = OWN;
  const now = Date.now();
  const db = pollDb({ state: [{ _id: "poll", startedAt: new Date(now - 3600e3) }] });
  const claimed = new Set();
  const sent = [];
  const deps = {
    getDb: async () => db,
    list: async () => [
      conv("U1", [["a2", "U1", "¿cómo compro?", now - 30e3]]),
      conv("U2", [["b2", OWN, "Hola, soy Ale, ya lo veo", now - 20e3], ["b1", "U2", "me cobraron dos veces", now - 60e3]]),
      conv("U3", [["c1", "U3", "", now - 10e3]]),
    ],
    send: async (to, text) => { sent.push([to, text]); return [`sent_${to}`]; },
    bubblePauseMs: 0,
    handle: async (ctx) => `respuesta a: ${ctx.text}`,
    claim: async (mid) => (claimed.has(mid) ? false : (claimed.add(mid), true)),
    remember: async () => {},
    sentByBot: async () => false,
    now,
  };
  const r1 = await runPoll(deps);
  assert.deepEqual([r1.respondidas, r1.pausadas], [2, 1]);
  assert.deepEqual(sent, [["U1", "respuesta a: ¿cómo compro?"], ["U3", UNSUPPORTED_REPLY]]);
  assert.equal(db.writes.find(([n, f, u]) => n === "conversations" && f.userId === "U2")[2].$set.humanTakeover, true);

  const r2 = await runPoll(deps); // la siguiente corrida no repite nada
  assert.deepEqual([r2.respondidas, r2.pausadas], [0, 0]);
  delete process.env.IG_USER_ID;
});

// ---------- API pública ----------
const PUB = [
  { _id: "e1", name: "SABROSO - Gira", slug: "sabroso", location: "Chamical", date: "2026-12-13T02:59:00.000Z", organization: { name: "La Fabrica Disco", slug: "la-fabrica-disco" } },
  { _id: "e0", name: "Viejo", slug: "viejo", location: "X", date: "2026-10-01T02:00:00.000Z", organization: { name: "Org", slug: "org" } },
];
const fakeGet = (routes) => async (path) => (path in routes ? routes[path] : null);

test("API pública: busca eventos futuros con link y arma el detalle con precio final", async () => {
  process.env.FRONT_URL = "https://tixpays.com";
  const routes = {
    "/api/events/public": PUB,
    "/api/events/public/la-fabrica-disco/sabroso": { ...PUB[0], mapsUrl: "https://maps" },
    "/api/events/public/la-fabrica-disco/sabroso/ticket-types": [
      { name: "VIP", price: 30000, serviceFee: 0, isAvailable: false, status: "active" },
      { name: "Preventa", price: 15000, serviceFee: 2250, isAvailable: true, maxSelectable: 10, status: "active" },
    ],
    "/api/products/public/la-fabrica-disco/sabroso": [],
  };
  const list = await searchEvents({}, { get: fakeGet(routes), now: new Date("2026-11-29T12:00:00Z") });
  assert.deepEqual(list.map((e) => [e.evento_id, e.link]), [["la-fabrica-disco/sabroso", "https://tixpays.com/eventos/la-fabrica-disco/sabroso"]]);
  assert.match(list[0].fecha, /sáb 12\/12 23:59/);
  const d = await getEventDetails({ evento_id: "la-fabrica-disco/sabroso" }, { get: fakeGet(routes) });
  assert.deepEqual(d.entradas.map((e) => [e.tipo, e.precio_final, e.estado]), [["Preventa", "$17.250", "disponible"], ["VIP", "$30.000", "AGOTADA"]]);
  assert.deepEqual([d.entradas[0].precio, d.entradas[0].costo_servicio], ["$15.000", "$2.250"]);
  assert.equal(d.agotado, false);
  assert.equal((await getEventDetails({ evento_id: "x/y" }, { get: fakeGet(routes) })).error, "Evento no encontrado o no publicado");
  assert.match((await getEventDetails({ evento_id: "malo" }, { get: fakeGet(routes) })).error, /inválido/);
});

test("API pública: guarda las respuestas 5 minutos", async () => {
  clearApiCache();
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, status: 200, json: async () => ({ payload: PUB }) }; };
  const t0 = Date.now();
  await apiGet("/api/events/public", { fetchImpl, now: t0 });
  await apiGet("/api/events/public", { fetchImpl, now: t0 + 60e3 });
  assert.equal(calls, 1);
  await apiGet("/api/events/public", { fetchImpl, now: t0 + 6 * 60e3 });
  assert.equal(calls, 2);
  clearApiCache();
});

test("Tixy conversación no tiene herramientas de compras ni datos personales", () => {
  const names = toolsFor("whatsapp").map((t) => t.name);
  assert.deepEqual(names.sort(), ["buscar_eventos", "detalle_evento", "escalar_a_humano", "registrar_lead"]);
  assert.match(buildSystemPrompt("whatsapp"), /No tenés acceso a compras/);
});

// ---------- Tixy seguimiento (carritos abandonados) ----------
import { toWhatsAppNumber, dueStage, inQuietHours, findCandidates, runFollowups, isOptOut } from "./followup.js";

test("toWhatsAppNumber: normaliza celulares argentinos", () => {
  assert.equal(toWhatsAppNumber("+54 3827 43-8139"), "5493827438139");
  assert.equal(toWhatsAppNumber("+54 9 3827 43-8139"), "5493827438139");
  assert.equal(toWhatsAppNumber("03827 15 438139"), "5493827438139");
  assert.equal(toWhatsAppNumber("1234"), null);
});

test("dueStage y horario de silencio", () => {
  const H = 3600e3;
  assert.equal(dueStage(30 * 60e3, {}, 2, H), null);
  assert.equal(dueStage(2 * H, {}, 2, H), "h1");
  assert.equal(dueStage(25 * H, { h1: 1 }, 2, H), "h24");
  assert.equal(dueStage(25 * H, { h1: 1 }, 1, H), null);
  assert.equal(inQuietHours(new Date("2026-11-29T06:00:00Z"), "0-8"), true); // 3 h ARG
  assert.equal(inQuietHours(new Date("2026-11-29T15:00:00Z"), "0-8"), false); // 12 h ARG
});

test("findCandidates: carritos sin convertir, sin compra del mismo mail, evento en venta, sin equipo", async () => {
  process.env.FOLLOWUP_EXCLUDE = "@tixpays.com";
  const now = new Date("2026-11-29T15:00:00Z");
  const h = (n) => new Date(now.getTime() - n * 3600e3);
  const db = fakeDb({ abandoned_carts: [
    { event: "e1", email: "cami@gmail.com", phone: "+54 3827 11-1111", name: "Cami Pérez", quantity: 2, status: "abandoned", createdAt: h(2) },
    { event: "e1", email: "juan@gmail.com", phone: "3827222222", name: "Juan", status: "abandoned", createdAt: h(3) },
    { event: "e1", email: "juan@gmail.com", phone: "3827222222", name: "Juan", status: "converted", createdAt: h(5) },
    { event: "e0", email: "ana@gmail.com", phone: "3827333333", name: "Ana", status: "abandoned", createdAt: h(2) },
    { event: "e1", email: "ale@tixpays.com", phone: "3827444444", name: "Ale", status: "abandoned", createdAt: h(2) },
    { event: "e1", email: "reciente@gmail.com", phone: "3827555555", name: "Rec", status: "abandoned", createdAt: h(0.2) },
  ] });
  const c = await findCandidates({ getDb: async () => db, now, events: async () => PUB });
  assert.deepEqual(c.map((x) => [x.nombre, x.phone, x.evento, x.cantidad]), [["Cami", "5493827111111", "SABROSO - Gira", 2]]);
  delete process.env.FOLLOWUP_EXCLUDE;
});

test("runFollowups: preview no envía; on envía una vez, respeta bajas, promos y deja la nota solo de ese número", async () => {
  const now = new Date("2026-11-29T15:00:00Z");
  const cand = [
    { key: "a:e1", phone: "5491", nombre: "Cami", eventoId: "e1", evento: "Fiesta", cantidad: 2, link: "L1", createdAt: new Date(now - 2 * 3600e3) },
    { key: "b:e1", phone: "5492", nombre: "Juan", eventoId: "e1", evento: "Fiesta", link: "L1", createdAt: new Date(now - 2 * 3600e3) },
  ];
  const db = pollDb({ optouts: [{ _id: "5492" }], promos: [{ _id: "e1", activo: true, cupon: "TIXY10" }], followups: [] });
  const sent = [];
  const avisos = [];
  const deps = { now, candidates: async () => cand, getDb: async () => db, sendTemplate: async (...a) => sent.push(a), notify: async (t) => avisos.push(t) };

  const prev = await runFollowups({ ...deps, mode: "preview" });
  assert.equal(sent.length, 0);
  assert.match(avisos[0], /Cami · Fiesta · 2 entr\. · cupón TIXY10/);
  assert.equal(prev.salteados, 1);

  const on = await runFollowups({ ...deps, mode: "on" });
  assert.equal(on.enviados, 1);
  assert.deepEqual(sent[0], ["5491", "tixpays_recordatorio_cupon", ["Cami", "Fiesta", "L1", "TIXY10"]]);
  const nota = db.writes.find(([n, f]) => n === "conversations" && f.userId === "5491");
  assert.match(nota[2].$push.messages.$each[1].content, /2 entradas/);
  assert.equal((await runFollowups({ ...deps, mode: "on" })).enviados, 0);
  assert.equal((await runFollowups({ ...deps, mode: "off" })).modo, "off");
  assert.equal((await runFollowups({ ...deps, mode: "on", now: new Date("2026-11-29T06:00:00Z") })).silencio, true);
});

test("isOptOut", () => {
  assert.ok(isOptOut("BAJA"));
  assert.ok(isOptOut("no me manden más"));
  assert.ok(!isOptOut("hola, cómo compro?"));
});

test("listChangedConversations: solo trae mensajes de las conversaciones que cambiaron", async () => {
  const db = pollDb({ convcache: [{ _id: "c1", updated_time: "2026-11-29T14:00:00+0000" }] });
  const fetched = [];
  const index = async () => [
    { id: "c1", updated_time: "2026-11-29T14:00:00+0000" },
    { id: "c2", updated_time: "2026-11-29T14:05:00+0000" },
    { id: "c3", updated_time: "2026-11-20T10:00:00+0000" },
  ];
  const fetchConv = async (id) => { fetched.push(id); return { id, messages: { data: [] }, participants: { data: [] } }; };
  const out = await listChangedConversations({ db, since: Date.parse("2026-11-29T00:00:00Z"), index, fetchConv });
  assert.deepEqual(fetched, ["c2"]);
  assert.equal(out[0].updated_time, "2026-11-29T14:05:00+0000");
});

test("splitBubbles / sendBubbles: varios mensajes cortos en orden", async () => {
  assert.deepEqual(splitBubbles("La preventa está a $15.000 + costo de servicio\n---\n¿Te paso el link?"), ["La preventa está a $15.000 + costo de servicio", "¿Te paso el link?"]);
  assert.deepEqual(splitBubbles("¡Hola! Sí, decime"), ["¡Hola! Sí, decime"]);
  assert.deepEqual(splitBubbles("a\n---\nb\n---\nc\n---\nd"), ["a", "b", "c\nd"]);
  const sent = [];
  const mids = await sendBubbles(async (to, t) => { sent.push(t); return [`m${sent.length}`]; }, "U1", "uno\n---\ndos", { pauseMs: 0 });
  assert.deepEqual(sent, ["uno", "dos"]);
  assert.deepEqual(mids, ["m1", "m2"]);
});

test("handleIncoming guarda la respuesta sin separadores (para reconocer los ecos)", async () => {
  const db = fakeDb({});
  await handleIncoming({ channel: "instagram", userId: "U7", text: "precio?" }, {
    getDb: async () => db, callClaude: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: "A $15.000 + costo de servicio\n---\n¿Te paso el link?" }] }),
  });
  const saved = db.writes.at(-1)[2].$push.messages.$each[1].content;
  assert.equal(saved, "A $15.000 + costo de servicio\n¿Te paso el link?");
  assert.ok(isBotEcho("¿Te paso el link?", { messages: [{ role: "assistant", content: saved }] }));
});

test("classifyConversation: reconoce los mensajes propios aunque la API traiga otro id (usuario, enviados, texto)", () => {
  const now = Date.parse("2026-11-29T15:35:00Z");
  const since = now - 3600e3;
  const conv = (msgs) => ({
    participants: { data: [{ id: "OTRO_ID_TIXPAYS", username: "tixpays" }, { id: "925", username: "alediaz7_" }] },
    messages: { data: msgs.map(([id, from, message, at]) => ({ id, from, message, created_time: new Date(at).toISOString().replace(".000Z", "+0000") })) },
  });
  const byUser = classifyConversation(conv([
    ["m3", { id: "OTRO_ID_TIXPAYS", username: "tixpays" }, "Que lo disfrutes 🎺", now - 60e3],
    ["m2", { id: "925", username: "alediaz7_" }, "ya está", now - 120e3],
  ]), { ownId: "17841428396383255", since, now });
  assert.equal(byUser.action, "own");
  assert.equal(byUser.userId, "925");

  const byMid = classifyConversation(conv([
    ["m5", { id: "X" }, "Hola", now - 60e3],
    ["m4", { id: "925", username: "alediaz7_" }, "hola", now - 120e3],
  ]), { ownId: "17841428396383255", since, now, ownUsername: "nadie", botMids: new Set(["m5"]) });
  assert.equal(byMid.action, "own");

  const byText = classifyConversation(conv([
    ["m7", { id: "X" }, "¿Te paso el link?", now - 60e3],
    ["m6", { id: "925", username: "alediaz7_" }, "precio?", now - 120e3],
  ]), { ownId: "1", since, now, ownUsername: "nadie", botConvo: { messages: [{ role: "assistant", content: "Está a $15.000\n¿Te paso el link?" }] } });
  assert.equal(byText.action, "own");

  const pending = classifyConversation(conv([
    ["m9", { id: "925", username: "alediaz7_" }, "y para cuándo es?", now - 30e3],
    ["m8", { id: "OTRO_ID_TIXPAYS", username: "tixpays" }, "Está a $15.000", now - 90e3],
  ]), { ownId: "17841428396383255", since, now });
  assert.deepEqual([pending.action, pending.text], ["reply", "y para cuándo es?"]);
});

test("runPoll: freno de seguridad si el bot ya respondió muchas veces en 10 minutos", async () => {
  process.env.IG_USER_ID = OWN;
  const now = Date.now();
  const recent = Array.from({ length: 4 }, () => ({ role: "assistant", content: "x", at: new Date(now - 60e3) }));
  const db = pollDb({ state: [{ _id: "poll", startedAt: new Date(now - 3600e3) }], conversations: [{ channel: "instagram", userId: "U1", messages: recent }] });
  const sent = [];
  const avisos = [];
  const r = await runPoll({
    getDb: async () => db, now, bubblePauseMs: 0,
    list: async () => [conv("U1", [["z1", "U1", "hola?", now - 20e3]])],
    send: async (to, t) => { sent.push(t); return []; },
    handle: async () => "respuesta", claim: async () => true, remember: async () => {}, sentByBot: async () => false,
    notifyLoop: async (t) => avisos.push(t),
  });
  assert.equal(sent.length, 0);
  assert.equal(r.pausadas, 1);
  assert.match(avisos[0], /frenó/);
  delete process.env.IG_USER_ID;
});

test("menciones en historias: no se responden ni pausan el bot", () => {
  const now = Date.parse("2026-11-30T13:40:00Z");
  const since = now - 3600e3;
  const mk = (msgs) => ({
    participants: { data: [{ id: "17841428396383255", username: "tixpays" }, { id: "77", username: "sabrosoweb" }] },
    messages: { data: msgs.map(([id, fromId, extra, at]) => ({ id, from: { id: fromId, username: fromId === "77" ? "sabrosoweb" : "tixpays" }, message: "", created_time: new Date(at).toISOString().replace(".000Z", "+0000"), ...extra })) },
  });
  const ctx = { ownId: "17841428396383255", since, now };
  assert.equal(messageKind({ message: "", story: { mention: { link: "" } } }), "mention");
  assert.equal(messageKind({ message: "qué buena!", story: { reply_to: { link: "x" } } }), "story_reply");
  assert.equal(messageKind({ message: "", attachments: { data: [{ id: "a" }] } }), "media");
  assert.equal(messageKind({ message: "", is_unsupported: true }), "ignore");

  // Nos mencionaron: no se responde
  assert.equal(classifyConversation(mk([["m1", "77", { story: { mention: { link: "" } } }, now - 60e3]]), ctx).action, "mention");
  // Mencionamos nosotros a alguien en una historia: no es una respuesta del equipo
  assert.equal(classifyConversation(mk([["m2", "17841428396383255", { story: { mention: { id: "1", link: "x" } } }, now - 60e3]]), ctx).action, "skip");
  // Responde una historia con texto: se contesta, con contexto
  const r = classifyConversation(mk([["m3", "77", { message: "a qué hora abren?", story: { reply_to: { link: "x" } } }, now - 60e3]]), ctx);
  assert.equal(r.action, "reply");
  assert.match(r.text, /Respondió a una historia de TixPays\) a qué hora abren\?/);
  // Audio o foto sin texto: pide que lo escriban
  const a = classifyConversation(mk([["m4", "77", { attachments: { data: [{ id: "x" }] } }, now - 60e3]]), ctx);
  assert.deepEqual([a.action, a.unsupported], ["reply", true]);
  // Mención + mensaje de texto después: se responde el texto
  const both = classifyConversation(mk([
    ["m6", "77", { message: "hola, cuánto sale la entrada?" }, now - 30e3],
    ["m5", "77", { story: { mention: { link: "" } } }, now - 60e3],
  ]), ctx);
  assert.deepEqual([both.action, both.text], ["reply", "hola, cuánto sale la entrada?"]);
});

// ---------- Canal de difusión ----------
import { dueSlots, runCanal, buildCanalMessage, argParts } from "./canal.js";

const EV_SAB = { _id: "e1", name: "SABROSO", slug: "sabroso", location: "Chamical", date: "2026-12-13T02:59:00.000Z", logo: "https://img/logo.png", organization: { name: "La Fabrica", slug: "la-fabrica-disco" } };

test("canal: agenda de lunes, martes, jueves y el día anterior al evento", () => {
  delete process.env.CANAL_SCHEDULE;
  const at = (iso) => dueSlots(new Date(iso), [EV_SAB]).map((s) => s.tipo);
  assert.deepEqual(at("2026-11-30T21:20:00Z"), ["novedad"]);        // lun 18:20 ARG
  assert.deepEqual(at("2026-12-01T21:15:00Z"), ["consumiciones"]);  // mar 18:15
  assert.deepEqual(at("2026-12-03T21:40:00Z"), ["precio"]);         // jue 18:40
  assert.deepEqual(at("2026-12-03T22:00:00Z"), []);                 // jue 19:00, fuera de la ventana
  assert.deepEqual(at("2026-12-11T21:15:00Z"), ["ultimo_llamado"]); // vie 11/12: el evento es el sáb 12/12 23:59
  assert.deepEqual(dueSlots(new Date("2026-11-30T21:20:00Z"), []), []); // sin eventos, nada
  assert.equal(argParts(new Date("2026-12-13T02:59:00Z")).ymd, "2026-12-12");
});

test("canal: genera el mensaje con llamado a la acción y lo manda una sola vez", async () => {
  process.env.CANAL_ENABLED = "true";
  const db = pollDb({ canal: [] });
  const store = new Set();
  db.collection = ((orig) => (name) => {
    const c = orig(name);
    if (name !== "canal") return c;
    return {
      ...c,
      updateOne: async (f, u, o) => { const isNew = !store.has(f._id); store.add(f._id); return { upsertedCount: o?.upsert && isNew ? 1 : 0 }; },
      deleteOne: async (f) => { store.delete(f._id); },
      find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
    };
  })(db.collection);

  const delivered = [];
  const deps = {
    now: new Date("2026-11-30T21:20:00Z"), getDb: async () => db, events: async () => [EV_SAB],
    build: (slot, opts) => buildCanalMessage(slot, {
      ...opts,
      details: async () => ({ entradas: [{ tipo: "Preventa", precio: "$15.000", estado: "disponible" }], consumiciones: [] }),
      callClaude: async (body) => {
        assert.match(body.messages[0].content, /Tipo de mensaje: novedad/);
        assert.match(body.messages[0].content, /eventos\/la-fabrica-disco\/sabroso/);
        return { content: [{ type: "text", text: '{"texto":"🎺 Llega SABROSO a Chamical! Sacá tu entrada 👉 https://tixpays.com/eventos/la-fabrica-disco/sabroso","encuesta":null}' }] };
      },
    }),
    deliver: async (slot, msg) => delivered.push([slot.tipo, msg]),
  };
  const r1 = await runCanal(deps);
  assert.deepEqual(r1.canal, ["2026-11-30-novedad"]);
  assert.match(delivered[0][1].texto, /Sacá tu entrada/);
  assert.equal(delivered[0][1].imagen, "https://img/logo.png");
  const r2 = await runCanal(deps);
  assert.deepEqual(r2.canal, []);
  assert.equal(delivered.length, 1);
  delete process.env.CANAL_ENABLED;
});

// ---------- Modo jefe por Telegram ----------
import { createAdminTools, handleAdminMessage } from "./admin.js";
import { notesBlock } from "./settings.js";

// Base en memoria con lo mínimo para las herramientas de administración.
const memDb = (init = {}) => {
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
  const data = JSON.parse(JSON.stringify(init), (k, v) =>
    k === "_id" && typeof v === "string" && /^[a-f0-9]{24}$/.test(v) ? new ObjectId(v) : typeof v === "string" && ISO.test(v) ? new Date(v) : v);
  const cmp = (v) => (v instanceof Date ? v.getTime() : v instanceof ObjectId ? String(v) : v);
  const get = (doc, k) => k.split(".").reduce((o, p) => (o == null ? undefined : o[p]), doc);
  const ok = (doc, f) => Object.entries(f).every(([k, c]) => {
    if (k === "$or") return c.some((x) => ok(doc, x));
    const v = get(doc, k);
    if (c instanceof RegExp) return c.test(String(v ?? ""));
    if (c && typeof c === "object" && !(c instanceof ObjectId) && !(c instanceof Date)) {
      return Object.entries(c).every(([op, x]) => {
        if (op === "$ne") return String(v) !== String(x);
        if (op === "$in") return x.some((y) => String(y) === String(v));
        if (op === "$nin") return !x.some((y) => String(y) === String(v));
        if (op === "$exists") return (v !== undefined) === x;
        if (op === "$size") return Array.isArray(v) && v.length === x;
        if (op === "$regex") return new RegExp(x).test(String(v ?? ""));
        if (v === undefined || v === null) return false;
        if (op === "$gte") return cmp(v) >= cmp(x);
        if (op === "$gt") return cmp(v) > cmp(x);
        if (op === "$lte") return cmp(v) <= cmp(x);
        if (op === "$lt") return cmp(v) < cmp(x);
        return true;
      });
    }
    return String(v) === String(c);
  });
  const apply = (doc, u, inserting = false) => {
    Object.assign(doc, u.$set || {});
    if (inserting) Object.assign(doc, u.$setOnInsert || {});
    for (const k of Object.keys(u.$unset || {})) delete doc[k];
    for (const [k, n] of Object.entries(u.$inc || {})) doc[k] = (doc[k] || 0) + n;
    for (const [k, v] of Object.entries(u.$addToSet || {})) if (!(doc[k] ||= []).includes(v)) doc[k].push(v);
    for (const [k, v] of Object.entries(u.$pull || {})) doc[k] = (doc[k] || []).filter((x) => x !== v);
    for (const [k, v] of Object.entries(u.$push || {})) doc[k] = [...(doc[k] || []), ...(v.$each || [v])].slice(v.$slice ?? -1e9);
  };
  return {
    data,
    collection: (name) => {
      const rows = (data[name] ||= []);
      return {
        find: (f = {}) => {
          let r = rows.filter((d) => ok(d, f));
          const cur = {
            sort: (s) => { const [k, dir] = Object.entries(s)[0] || []; if (k) r.sort((a, b) => (cmp(a[k]) > cmp(b[k]) ? dir : cmp(a[k]) < cmp(b[k]) ? -dir : 0)); return cur; },
            limit: (n) => { r = r.slice(0, n); return cur; }, project: () => cur, toArray: async () => r,
          };
          return cur;
        },
        findOne: async (f = {}) => rows.find((d) => ok(d, f)) || null,
        countDocuments: async (f = {}) => rows.filter((d) => ok(d, f)).length,
        insertOne: async (doc) => { const d = { _id: new ObjectId(), ...doc }; rows.push(d); return { insertedId: d._id }; },
        insertMany: async (docs) => { docs.forEach((doc) => rows.push({ _id: new ObjectId(), ...doc })); },
        deleteOne: async (f) => { const i = rows.findIndex((x) => ok(x, f)); if (i >= 0) rows.splice(i, 1); return { deletedCount: i >= 0 ? 1 : 0 }; },
        deleteMany: async (f = {}) => { const keep = rows.filter((x) => !ok(x, f)); const n = rows.length - keep.length; rows.splice(0, rows.length, ...keep); return { deletedCount: n }; },
        updateOne: async (f, u, o) => {
          let d = rows.find((x) => ok(x, f));
          if (d) { apply(d, u); return { modifiedCount: 1, upsertedCount: 0 }; }
          if (!o?.upsert) return { modifiedCount: 0, upsertedCount: 0 };
          if (f._id !== undefined && typeof f._id !== "object" && rows.some((x) => String(x._id) === String(f._id))) {
            throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
          }
          d = { ...Object.fromEntries(Object.entries(f).filter(([k, v]) => !k.startsWith("$") && (typeof v !== "object" || v instanceof ObjectId))) };
          rows.push(d);
          apply(d, u, true);
          return { modifiedCount: 0, upsertedCount: 1 };
        },
        updateMany: async (f, u) => { const m = rows.filter((x) => ok(x, f)); m.forEach((d) => apply(d, u)); return { modifiedCount: m.length }; },
      };
    },
  };
};

test("modo jefe: indicaciones que Tixy aplica en los DMs", async () => {
  const db = memDb();
  const run = createAdminTools({ getDb: async () => db });
  await run("nota_agregar", { texto: "Las puertas abren a las 23" });
  await run("nota_agregar", { texto: "No mencionar cuotas" });
  assert.deepEqual((await run("nota_listar")).map((n) => n.texto), ["Las puertas abren a las 23", "No mencionar cuotas"]);
  await run("nota_borrar", { numero: 2 });
  const vigentes = await run("nota_listar");
  assert.equal(vigentes.length, 1);
  assert.match(notesBlock(db.data.notas.filter((n) => n.activa)), /INDICACIONES DEL EQUIPO[\s\S]*puertas abren a las 23/);
});

test("modo jefe: responder a un cliente de un caso, pausar ese chat y resolver", async () => {
  const caso = new ObjectId();
  const db = memDb({
    alerts: [{ _id: caso.toHexString(), channel: "instagram", userId: "925", profileName: "alediaz7_", motivo: "Entrada ya utilizada", resolved: false, createdAt: new Date() }],
    conversations: [{ channel: "instagram", userId: "925", profileName: "alediaz7_", messages: [] }],
  });
  const sent = [];
  const run = createAdminTools({ getDb: async () => db, send: async (to, t) => { sent.push([to, t]); return []; } });
  const casos = await run("casos_abiertos");
  assert.equal(casos[0].usuario, "@alediaz7_");
  const r = await run("responder_cliente", { destino: casos[0].caso, texto: "Ya está resuelto, te reenviamos la entrada al mail 🙌" });
  assert.equal(r.ok, true);
  assert.deepEqual(sent[0], ["925", "Ya está resuelto, te reenviamos la entrada al mail 🙌"]);
  const convo = db.data.conversations[0];
  assert.equal(convo.humanTakeover, true);
  assert.match(convo.messages.at(-1).content, /\(Equipo\) Ya está resuelto/);
  assert.equal((await run("caso_resolver", { caso: "@alediaz7_" })).ok, true);
  assert.equal((await run("casos_abiertos")).length, 0);
});

test("modo jefe: pausa general y por chat, y estado", async () => {
  const db = memDb({ conversations: [{ channel: "instagram", userId: "77", profileName: "gabrielddiaz__", messages: [] }] });
  const run = createAdminTools({ getDb: async () => db });
  await run("bot_pausar", {});
  assert.equal((await run("estado")).bot_pausado, true);
  await run("bot_reactivar", {});
  await run("bot_pausar", { usuario: "@gabrielddiaz__" });
  const st = await run("estado");
  assert.equal(st.bot_pausado, false);
  assert.deepEqual(st.chats_en_pausa, ["gabrielddiaz__"]);
});

test("modo jefe: reescribe el último mensaje del canal y lo manda para copiar", async () => {
  const db = memDb({ canal: [{ _id: "2026-11-30-novedad", tipo: "novedad", evento: "SABROSO", texto: "Texto viejo largo", at: new Date() }] });
  globalThis.__tixyApiCache?.set("/api/events/public", { at: Date.now(), data: [EV_SAB] });
  const replies = [];
  let extra = "";
  const run = createAdminTools({
    getDb: async () => db, reply: async (t) => replies.push(t),
    build: async (slot, opts) => { extra = opts.extra; return { texto: "Texto nuevo corto 👉 link", encuesta: null }; },
  });
  const r = await run("canal_reescribir", { cambios: "más corto" });
  assert.equal(r.ok, true);
  assert.match(extra, /Versión anterior:\nTexto viejo largo[\s\S]*más corto/);
  assert.deepEqual(replies, ["Texto nuevo corto 👉 link"]);
  assert.equal(db.data.canal[0].texto, "Texto nuevo corto 👉 link");
  globalThis.__tixyApiCache?.clear();
});

test("modo jefe: entiende la orden, usa la herramienta y contesta", async () => {
  const db = memDb();
  const calls = [];
  const answer = await handleAdminMessage("decile al bot que las puertas abren a las 23", {
    getDb: async () => db,
    runTool: async (name, input) => { calls.push([name, input]); return { ok: true }; },
    callClaude: async (body) => body.messages.length === 1
      ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "nota_agregar", input: { texto: "Las puertas abren a las 23" } }] }
      : { stop_reason: "end_turn", content: [{ type: "text", text: "Listo, desde ahora Tixy avisa que las puertas abren a las 23." }] },
  });
  assert.deepEqual(calls, [["nota_agregar", { texto: "Las puertas abren a las 23" }]]);
  assert.match(answer, /puertas abren a las 23/);
  assert.equal(db.data.admin[0].messages.length, 2);
});

test("modo jefe: no reenvía el mismo mensaje y deja registro de lo hecho", async () => {
  const db = memDb({ conversations: [{ channel: "instagram", userId: "77", profileName: "gabrielddiaz__", messages: [] }] });
  const sent = [];
  const run = createAdminTools({ getDb: async () => db, send: async (to, t) => { sent.push(t); return []; } });
  await run("responder_cliente", { destino: "@gabrielddiaz__", texto: "Ya te reenviamos las entradas" });
  const again = await run("responder_cliente", { destino: "@gabrielddiaz__", texto: "Ya te reenviamos las entradas" });
  assert.equal(again.ya_enviado, true);
  assert.equal(sent.length, 1);
  await run("responder_cliente", { destino: "@gabrielddiaz__", texto: "Ya te reenviamos las entradas", reenviar: true });
  assert.equal(sent.length, 2);

  const db2 = memDb();
  await handleAdminMessage("respondele a gaby que ya le reenviamos", {
    getDb: async () => db2,
    runTool: async () => ({ ok: true }),
    callClaude: async (body) => body.messages.at(-1).role === "user" && typeof body.messages.at(-1).content === "string"
      ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "responder_cliente", input: { destino: "@gabrielddiaz__", texto: "Ya te reenviamos" } }] }
      : { stop_reason: "end_turn", content: [{ type: "text", text: "Listo, se lo mandé." }] },
  });
  assert.match(db2.data.admin[0].messages[1].content, /\[Hecho: responder_cliente a @gabrielddiaz__: "Ya te reenviamos" → ok\]/);
});

// ---------- Panel ----------
import { hashPassword, verifyPassword, createSessionToken, readSessionToken, requireUser } from "./panel/auth.js";
import { nextRun } from "./panel/cron.js";
import { upcomingSlots } from "./canal.js";

test("panel: contraseñas y sesiones firmadas que vencen", async () => {
  const h = hashPassword("secreto123");
  assert.ok(verifyPassword("secreto123", h));
  assert.ok(!verifyPassword("otra", h));
  const id = new ObjectId();
  const tok = createSessionToken({ _id: id, nombre: "Ale", rol: "admin" }, 0);
  assert.equal(readSessionToken(tok, 1000).u, String(id));
  assert.equal(readSessionToken(tok, 15 * 24 * 3600e3), null);          // vencida
  assert.equal(readSessionToken(tok.replace(/.$/, (c) => (c === "A" ? "B" : "A")), 1000), null); // alterada

  const db = memDb({ panel_users: [{ _id: id.toHexString(), usuario: "ale", nombre: "Ale", rol: "operador", activo: true }] });
  const req = (t) => new Request("https://x/api/panel/me", { headers: { cookie: `tixy_panel=${t}` } });
  const live = createSessionToken({ _id: id, nombre: "Ale", rol: "operador" });
  assert.equal((await requireUser(req(live), { getDb: async () => db })).user.nombre, "Ale");
  assert.equal((await requireUser(req("basura"), { getDb: async () => db })).error.status, 401);
  assert.equal((await requireUser(req(live), { role: "admin", getDb: async () => db })).error.status, 403);
});

test("panel: próxima ejecución de las tareas y horarios del canal", () => {
  const from = new Date("2026-12-03T14:00:00Z"); // jue 11:00 ARG
  assert.equal(nextRun("34 * * * *", from).toISOString(), "2026-12-03T14:34:00.000Z");
  assert.equal(nextRun("CRON_TZ=America/Argentina/La_Rioja 59 9 * * 2,5", from).toISOString(), "2026-12-04T12:59:00.000Z");
  assert.equal(nextRun("CRON_TZ=America/Argentina/La_Rioja 17 8 * * 1", from).toISOString(), "2026-12-07T11:17:00.000Z");
  const slots = upcomingSlots(new Date("2026-12-03T14:07:00Z"), [EV_SAB], 9);
  assert.deepEqual(slots.map((s) => [s.tipo, s.at]), [
    ["precio", "2026-12-03T21:15:00.000Z"],
    ["novedad", "2026-12-07T21:15:00.000Z"],
    ["consumiciones", "2026-12-08T21:15:00.000Z"],
    ["precio", "2026-12-10T21:15:00.000Z"],
    ["ultimo_llamado", "2026-12-11T21:15:00.000Z"],
  ]);
});

// ---------- Creativo (ideas) ----------
import { parseJson, normalizeIdeas, writeIdeas, formatIdeaText, designPiece } from "./ideas.js";
import { generateImage, uploadImage } from "./higgsfield.js";

const IDEA_RAW = {
  resumen: "Los reels de eventos rinden 4 veces más",
  ideas: [{
    titulo: "Llega SABROSO", formato: "Reel", linea: "Público", evento: "SABROSO", objetivo: "Vender preventa", cuando: "Martes 18:30",
    ganchos: ["¿Ya tenés tu entrada?", "Quedan pocas"], guion: [{ toma: "Plano del escenario", texto: "Sábado 12/12" }], slides: [],
    caption: "Sacá tu entrada por TixPays", hashtags: ["Chamical", "#LaRioja"], porque: "Los eventos rinden más",
    pieza: { titular: "SABROSO", bajada: "La gira de los 25 años", dato: "Sáb 12/12 · La Peda Club", cta: "Sacá tu entrada" },
  }, { titulo: "", caption: "sin título, se descarta" }],
};

test("creativo: limpia el JSON de Claude y normaliza las ideas", () => {
  const parsed = parseJson("Acá van:\n```json\n" + JSON.stringify(IDEA_RAW) + "\n```");
  const out = normalizeIdeas(parsed);
  assert.equal(out.ideas.length, 1);
  assert.deepEqual(out.ideas[0].hashtags, ["#Chamical", "#LaRioja"]);
  assert.equal(out.ideas[0].formato, "Reel");
  assert.throws(() => normalizeIdeas({ ideas: [] }), /No vinieron ideas/);
  const txt = formatIdeaText(out.ideas[0], 1);
  assert.match(txt, /1\. Llega SABROSO/);
  assert.match(txt, /1\) Plano del escenario: "Sábado 12\/12"/);
  assert.ok(!txt.includes("—"));
});

test("higgsfield: sube, encola, espera y baja la imagen", async () => {
  process.env.HIGGSFIELD_API_KEY_ID = "id"; process.env.HIGGSFIELD_API_KEY_SECRET = "sec";
  const calls = []; let polls = 0;
  const res = (body, { status = 200, type = "application/json" } = {}) => new Response(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers: { "content-type": type } });
  const fetchImpl = async (url, opts = {}) => {
    calls.push([opts.method || "GET", url, opts.headers?.Authorization, opts.body && !Buffer.isBuffer(opts.body) ? JSON.parse(opts.body) : null]);
    if (url.endsWith("/files/generate-upload-url")) return res({ upload_url: "https://s3/put", public_url: "https://cdn/ref.jpg", upload_headers: { "x-amz-tagging": "retention=temporary" } });
    if (url === "https://s3/put") return res("");
    if (url.endsWith("/seedream/v5.0/pro/edit")) return res({ status: "queued", request_id: "r1", status_url: "https://api.higgsfield.ai/requests/r1/status" });
    if (url.endsWith("/requests/r1/status")) return res(++polls < 2 ? { status: "in_progress" } : { status: "completed", images: [{ url: "https://cdn/out.png" }] });
    if (url === "https://cdn/out.png") return res(Buffer.from("PNGDATA"), { type: "image/png" });
    throw new Error("url inesperada " + url);
  };
  const ref = await uploadImage(Buffer.from("x"), "image/jpeg", { fetchImpl });
  assert.equal(ref, "https://cdn/ref.jpg");
  assert.equal(calls[1][2], undefined); // la URL firmada no recibe nuestras credenciales
  const out = await generateImage({ prompt: "poster", references: [ref] }, { fetchImpl, wait: async () => {} });
  assert.equal(String(out.buffer), "PNGDATA");
  const sub = calls.find((c) => c[1].endsWith("/seedream/v5.0/pro/edit"));
  assert.equal(sub[2], "Key id:sec");
  assert.deepEqual(sub[3], { prompt: "poster", aspect_ratio: "3:4", resolution: "2k", image_urls: ["https://cdn/ref.jpg"] });
  delete process.env.HIGGSFIELD_API_KEY_ID; delete process.env.HIGGSFIELD_API_KEY_SECRET;
});

test("creativo: pide ideas con búsqueda web y sigue si la respuesta viene pausada", async () => {
  const calls = [];
  const fake = async (body) => {
    calls.push(body);
    if (calls.length === 1) return { stop_reason: "pause_turn", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }] };
    return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(IDEA_RAW) }] };
  };
  const ctx = { hoy: "jueves 3 de diciembre", eventos: [], foco: null, metricas: null, yaMandadas: ["Reel: Viejo"] };
  const out = await writeIdeas({ tema: "reel para SABROSO", cantidad: 2, ctx }, { callClaude: fake });
  assert.equal(out.ideas[0].titulo, "Llega SABROSO");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tools[0].type, "web_search_20250305");
  assert.match(calls[0].messages[0].content, /reel para SABROSO/);
  assert.match(calls[0].messages[0].content, /Reel: Viejo/);
  assert.equal(calls[1].messages.length, 2);
});

test("telegram: 'ideas para SABROSO' arranca el Creativo en segundo plano", async () => {
  const db = memDb();
  const started = []; const bg = [];
  const run = createAdminTools({
    getDb: async () => db,
    background: (p) => bg.push(p),
    ideas: { startIdeas: async (args) => { started.push(args); return "job1"; }, runIdeasJob: async (id) => `corrió ${id}` },
  });
  const out = await run("ideas_generar", { tema: "reel para SABROSO" });
  assert.ok(out.ok);
  assert.equal(started[0].tema, "reel para SABROSO");
  assert.equal(started[0].origen, "telegram");
  assert.equal(await bg[0], "corrió job1");
});

// ---------- Gerente ----------
import { quickChecks, syncFindings, scoreSectores, runGerente, qualityReview, formatNuevos, resolveFinding } from "./gerente.js";

test("gerente: detecta Tixy parado, casos viejos y pedidos trabados", async () => {
  const now = new Date("2026-12-15T15:00:00Z");
  process.env.BOT_ENABLED = "true";
  const db = memDb({
    state: [{ _id: "poll", lastRunAt: new Date(now - 9 * 60e3) }],
    alerts: [
      { _id: new ObjectId(), profileName: "juan", motivo: "QR no llegó", createdAt: new Date(now - 13 * 3600e3) },
      { _id: new ObjectId(), profileName: "ana", motivo: "Pago", createdAt: new Date(now - 30 * 60e3) },
    ],
    ideas: [{ _id: "j1", tema: "reel", estado: "ideas", updatedAt: new Date(now - 10 * 60e3) }],
  });
  const out = await quickChecks({ db, now });
  const tit = out.map((h) => `${h.sector}/${h.severidad}/${h.titulo}`);
  assert.ok(tit.includes("sistema/critico/Tixy dejó de revisar los DMs"));
  assert.ok(tit.some((t) => t.startsWith("tixy/critico/Caso sin atender: @juan")));
  assert.ok(!tit.some((t) => t.includes("@ana"))); // menos de 2 h: todavía no
  assert.ok(tit.some((t) => t.startsWith("creativo/atencion/")));
  delete process.env.BOT_ENABLED;
});

test("gerente: avisa una sola vez, cierra solo lo que se solucionó y respeta lo descartado", async () => {
  const db = memDb();
  const now = new Date("2026-12-15T15:00:00Z");
  const a = { sector: "sistema", severidad: "critico", clave: "sistema:poll-parado", titulo: "Tixy parado", detalle: "x", auto: true };
  const b = { sector: "tixy", severidad: "atencion", clave: "tixy:caso-1", titulo: "Caso", detalle: "y", auto: true };
  assert.equal((await syncFindings(db, [a, b], { now, alcance: ["sistema:", "tixy:caso-"] })).length, 2);
  assert.equal((await syncFindings(db, [a, b], { now, alcance: ["sistema:", "tixy:caso-"] })).length, 0); // ya avisados
  await syncFindings(db, [b], { now, alcance: ["sistema:", "tixy:caso-"] });
  assert.equal((await db.collection("gerente_hallazgos").findOne({ _id: "sistema:poll-parado" })).estado, "resuelto");
  // escalar de atención a urgente vuelve a avisar
  assert.equal((await syncFindings(db, [{ ...b, severidad: "critico" }, a], { now })).filter((h) => h.escalado).length, 1);
  const corto = (await db.collection("gerente_hallazgos").findOne({ _id: "tixy:caso-1" })).corto;
  await resolveFinding(db, corto, { estado: "descartado", now });
  assert.equal((await syncFindings(db, [b], { now })).length, 0);
  const abiertos = await db.collection("gerente_hallazgos").find({ estado: "abierto" }).toArray();
  const score = scoreSectores(abiertos);
  assert.equal(score.sistema.puntaje, 65);
  assert.equal(score.tixy.puntaje, 100);
  assert.match(formatNuevos([a]), /🔴 Urgente[\s\S]*Tixy parado/);
});

test("gerente: el control de calidad lee las respuestas de Tixy y propone indicaciones", async () => {
  const now = new Date("2026-12-15T15:00:00Z");
  const at = new Date(now - 20 * 60e3);
  const db = memDb({
    conversations: [{ channel: "instagram", userId: "1", profileName: "juan", lastBotReplyAt: at, messages: [
      { role: "user", content: "cuánto sale?", at }, { role: "assistant", content: "Sale $15.000", at },
    ] }],
  });
  let prompt;
  const fake = async (body) => { prompt = body; return { content: [{ type: "text", text: '{"nota":6,"resumen":"Falta el costo de servicio","problemas":[{"sector":"tixy","gravedad":"atencion","chat":"juan","problema":"Dio el precio sin + costo de servicio","sugerencia":"Tixy siempre da el precio como $X + costo de servicio"}]}' }] }; };
  const q = await qualityReview({ db, now, callClaude: fake });
  assert.match(prompt.messages[0].content, /Tixy: Sale \$15\.000/);
  assert.equal(q.nota, 6);
  assert.equal(q.problemas[0].auto, false);
  assert.match(q.problemas[0].sugerencia, /costo de servicio/);
  assert.deepEqual(await qualityReview({ db: memDb(), now, callClaude: fake }), { revisado: false });
});

test("gerente: cada revisión corre a su ritmo y el parte diario sale una vez", async () => {
  const db = memDb();
  const calls = []; const avisos = [];
  const deps = {
    getDb: async () => db, notify: async (t) => avisos.push(t),
    quick: async () => { calls.push("rapida"); return []; },
    dms: async () => { calls.push("dms"); return []; },
    quality: async () => { calls.push("calidad"); return { revisado: false }; },
    report: async () => "PARTE",
    events: async () => ({ publicados: 0, nuevos: [], terminados: [] }),
    classify: async () => ({ clasificados: 0, deEvento: 0 }),
    expire: async () => [],
  };
  await runGerente({ ...deps, now: new Date("2026-12-15T13:00:00Z") }); // 10:00 ARG
  await runGerente({ ...deps, now: new Date("2026-12-15T13:05:00Z") });
  await runGerente({ ...deps, now: new Date("2026-12-15T13:11:00Z") });
  assert.deepEqual(calls, ["rapida", "dms", "calidad", "rapida"]);
  assert.deepEqual(avisos, ["PARTE"]);
  await runGerente({ ...deps, now: new Date("2026-12-15T13:12:00Z"), force: ["dms"] });
  assert.equal(calls.at(-1), "dms");
});

test("telegram: el Gerente aplica una sugerencia como indicación para Tixy", async () => {
  const db = memDb({ gerente_hallazgos: [{ _id: "tixy:calidad-x", corto: "ab12c", sector: "tixy", estado: "abierto", auto: false, titulo: "t", sugerencia: "Tixy siempre suma + costo de servicio" }] });
  const run = createAdminTools({ getDb: async () => db });
  const out = await run("hallazgo_aplicar", { codigo: "[ab12c]" });
  assert.ok(out.ok);
  assert.equal((await db.collection("notas").find({}).toArray())[0].texto, "Tixy siempre suma + costo de servicio");
  assert.equal((await db.collection("gerente_hallazgos").findOne({ _id: "tixy:calidad-x" })).estado, "resuelto");
  const st = await run("oficina_estado", {});
  assert.equal(st.pendientes.length, 0);
  assert.equal(st.sectores.length, 5);
});

// ---------- Entrenamiento por bot ----------
import { loadTraining, addNote, addCorrection, saveKnowledge, removeItem } from "./training.js";
import { createTrainerTools } from "./trainer.js";
import { simulateReply } from "./agent.js";
import { botDelTema, setupOficina } from "./telegram.js";

test("entrenamiento: cada bot ve solo lo suyo (y las notas viejas son de Tixy)", async () => {
  const db = memDb({ notas: [{ texto: "Nota vieja de Tixy", activa: true, createdAt: new Date("2026-11-01T00:00:00Z") }] });
  await addNote(db, "tixy", "Las puertas abren a las 23");
  await addNote(db, "canal", "Máximo 2 emojis");
  await addCorrection(db, "tixy", { contexto: "Preguntaron el precio", mal: "Sale $15.000", bien: "Sale $15.000 + costo de servicio", porque: "Siempre se aclara el cargo" });
  await saveKnowledge(db, "creativo", { titulo: "Guía de marca", contenido: "Azul noche y lima" });
  const tixy = await loadTraining(db, "tixy");
  assert.match(tixy, /Nota vieja de Tixy/);
  assert.match(tixy, /puertas abren a las 23/);
  assert.match(tixy, /Así NO: Sale \$15\.000\n {3}Así SÍ: Sale \$15\.000 \+ costo de servicio/);
  assert.ok(!/emojis|Guía de marca/.test(tixy));
  assert.match(await loadTraining(db, "canal"), /Máximo 2 emojis/);
  assert.match(await loadTraining(db, "creativo"), /CONOCIMIENTO[\s\S]*Guía de marca/);
  const id = db.data.notas.find((n) => n.bot === "canal")._id;
  assert.ok(await removeItem(db, "indicacion", id));
  assert.equal(await loadTraining(db, "canal"), "");
  await assert.rejects(addCorrection(db, "tixy", { mal: "x" }), /Falta cómo/);
});

test("entrenamiento: Tixy en su tema guarda correcciones citando el chat y prueba sin consecuencias", async () => {
  const at = new Date();
  const db = memDb({ conversations: [{ channel: "instagram", userId: "1", profileName: "juanp_92", messages: [{ role: "user", content: "precio?", at }, { role: "assistant", content: "Sale $15.000", at }] }] });
  let simulado;
  const run = createTrainerTools("tixy", { getDb: async () => db, autor: "Gabi", simulate: async (args) => { simulado = args; return { burbujas: ["Sale $15.000 + costo de servicio"], acciones: [] }; } });
  const chat = await run("chat_reciente", { usuario: "@JuanP_92" });
  assert.equal(chat.mensajes.at(-1).texto, "Sale $15.000");
  await run("correccion_agregar", { contexto: "Preguntó el precio", mal: "Sale $15.000", bien: "Sale $15.000 + costo de servicio" });
  assert.equal(db.data.correcciones[0].autor, "Gabi");
  assert.equal(db.data.correcciones[0].origen, "telegram");
  const p = await run("probar", { mensaje: "cuánto sale?" });
  assert.deepEqual(p.respuesta, ["Sale $15.000 + costo de servicio"]);
  assert.match(simulado.training, /costo de servicio/);
  await run("indicacion_agregar", { texto: "No hay estacionamiento" });
  assert.equal((await run("indicacion_listar")).length, 1);
  assert.ok((await run("indicacion_borrar", { numero: 1 })).ok);
});

test("probar a Tixy: deriva y registra solo de mentira", async () => {
  let n = 0;
  const fake = async () => (++n === 1
    ? { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "escalar_a_humano", input: { motivo: "No le llegó el QR" } }] }
    : { stop_reason: "end_turn", content: [{ type: "text", text: "Tranqui, ya lo paso al equipo 🙌\n---\nTe escriben por acá" }] });
  const out = await simulateReply({ text: "no me llegó el QR", training: "", callClaude: fake, tixpays: { searchEvents: async () => [], getEventDetails: async () => ({}) } });
  assert.deepEqual(out.burbujas, ["Tranqui, ya lo paso al equipo 🙌", "Te escriben por acá"]);
  assert.deepEqual(out.acciones, ["Derivaría al equipo: No le llegó el QR"]);
});

test("telegram: la oficina crea un tema por bot y sabe quién atiende cada uno", async () => {
  const db = memDb();
  let n = 100;
  const creados = [];
  const topics = await setupOficina("-1001", { getDb: async () => db, call: async (m, b) => { creados.push(b.name); return { message_thread_id: ++n }; } });
  assert.equal(creados.length, 5);
  assert.equal(botDelTema({ topics }, topics.tixy), "tixy");
  assert.equal(botDelTema({ topics }, 9999), null);
  // reinstalar no duplica temas
  await setupOficina("-1001", { getDb: async () => db, call: async () => { throw new Error("no debería crear"); } });
});

// ---------- Vigencia por evento ----------
import { syncEvents, classifyTraining, expireTraining, findEvent } from "./vigencia.js";
import { restoreItem, archivedItems } from "./training.js";

const CARTELERA = [
  { name: "SABROSO - Gira 25 Años", slug: "sabroso", date: "2026-12-13T02:00:00.000Z", location: "Chamical", organization: { slug: "la-fabrica", name: "La Fábrica" } },
  { name: "64° Festival San Sebastián", slug: "64-festival", date: "2027-01-20T01:00:00.000Z", location: "Pomán", organization: { slug: "creo5prod", name: "Creo5" } },
];

test("vigencia: lo de un evento se archiva cuando termina y lo general queda", async () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const db = memDb();
  const r = await syncEvents({ db, now, get: async () => CARTELERA });
  assert.equal(r.nuevos.length, 2);
  assert.deepEqual(r.terminados.map((e) => e.nombre), ["SABROSO - Gira 25 Años"]);
  assert.equal((await findEvent(db, "sabroso")).nombre, "SABROSO - Gira 25 Años");
  assert.equal((await findEvent(db, "festival san sebastian")).nombre, "64° Festival San Sebastián");

  await addNote(db, "tixy", "En SABROSO las puertas abren a las 23");
  await addNote(db, "tixy", "Los precios siempre con + costo de servicio");
  await addCorrection(db, "tixy", { bien: "En el Festival San Sebastián hay estacionamiento gratis" });
  const fake = async (body) => {
    assert.match(body.messages[0].content, /la-fabrica\/sabroso/);
    return { content: [{ type: "text", text: '{"items":[{"n":1,"evento":"la-fabrica/sabroso"},{"n":2,"evento":null},{"n":3,"evento":"creo5prod/64-festival"}]}' }] };
  };
  const c = await classifyTraining({ db, now, callClaude: fake });
  assert.deepEqual(c, { clasificados: 3, deEvento: 2 });
  assert.equal((await classifyTraining({ db, now, callClaude: async () => { throw new Error("no debería llamar"); } })).clasificados, 0);

  const arch = await expireTraining({ db, now });
  assert.deepEqual(arch.map((a) => a.texto), ["En SABROSO las puertas abren a las 23"]);
  const tixy = await loadTraining(db, "tixy");
  assert.ok(!/puertas abren/.test(tixy));
  assert.match(tixy, /costo de servicio/);
  assert.match(tixy, /San Sebastián hay estacionamiento/); // ese evento todavía no pasó

  const lista = await archivedItems(db, now);
  assert.equal(lista.length, 1);
  assert.ok(await restoreItem(db, "indicacion", lista[0].id));
  assert.match(await loadTraining(db, "tixy"), /puertas abren/);
  assert.equal((await expireTraining({ db, now })).length, 0); // reactivado queda general
});

test("vigencia: el bot ata una indicación a un evento cuando se lo dicen", async () => {
  const db = memDb();
  await syncEvents({ db, now: new Date("2026-12-14T12:00:00Z"), get: async () => CARTELERA });
  const run = createTrainerTools("tixy", { getDb: async () => db, autor: "Ale" });
  const out = await run("indicacion_agregar", { texto: "Abre a las 22", evento: "San Sebastián" });
  assert.equal(out.solo_para, "64° Festival San Sebastián");
  assert.equal(db.data.notas[0].clasificado, true);
  assert.ok((await run("indicacion_agregar", { texto: "x", evento: "Evento inexistente" })).error);
});

test("gerente: avisa urgente si Claude se quedó sin saldo", async () => {
  const now = new Date("2026-12-17T15:00:00Z");
  const db = memDb({ state: [{ _id: "claude", sinSaldoAt: new Date(now - 10 * 60e3), okAt: new Date(now - 3600e3) }] });
  const out = await quickChecks({ db, now });
  assert.ok(out.some((h) => h.clave === "sistema:claude-sin-saldo" && h.severidad === "critico"));
  await db.collection("state").updateOne({ _id: "claude" }, { $set: { okAt: new Date(now - 60e3) } });
  assert.ok(!(await quickChecks({ db, now })).some((h) => h.clave === "sistema:claude-sin-saldo"));
});

// ---------- Material gráfico ----------
import { parseCaption, guardarImagenTelegram } from "./telegram-media.js";
import { addMaterial, listCarpetas, listMaterial } from "./material.js";

test("material: el texto de la foto dice carpeta y tipo", () => {
  assert.deepEqual(parseCaption("SABROSO · foto sin fondo"), { carpeta: "SABROSO", tipo: "foto", nota: "sin fondo" });
  assert.deepEqual(parseCaption("La Fábrica Disco - logo"), { carpeta: "La Fábrica Disco", tipo: "logo", nota: "" });
  assert.equal(parseCaption("Festival San Sebastián flyer").tipo, "flyer");
  assert.equal(parseCaption("Festival San Sebastián flyer").carpeta, "Festival San Sebastián");
  assert.equal(parseCaption("estilo, me gusta la luz").tipo, "estilo");
  assert.deepEqual(parseCaption("logo TixPays"), { carpeta: "TixPays", tipo: "logo", nota: "" });
  assert.equal(parseCaption(""), null);
});

test("material: sin foto del artista no se genera la pieza: se pide", async () => {
  const db = memDb();
  await addMaterial(db, { carpeta: "TixPays", tipo: "logo", mime: "image/png", data: Buffer.from("logo") });
  const material = await listMaterial(db, { withData: true });
  const hf = { enabled: () => true, uploadImage: async () => { throw new Error("no debería subir"); }, generateImage: async () => { throw new Error("no debería generar"); } };
  const fake = async () => ({ content: [{ type: "text", text: `{"usar":["${material[0]._id}"],"faltan":["una foto de SABROSO"],"nota":""}` }] });
  const idea = normalizeIdeas(IDEA_RAW).ideas[0];
  await assert.rejects(designPiece({ idea, refs: [], material }, { callClaude: fake, hf }), (e) => e.faltan?.[0] === "una foto de SABROSO");
});

test("material: la pieza se compone con el material real encima de un fondo generado", async () => {
  const sharp = (await import("sharp")).default;
  const png = (w, h, alpha) => sharp({ create: { width: w, height: h, channels: alpha ? 4 : 3, background: alpha ? { r: 20, g: 20, b: 20, alpha: 0.5 } : "#334" } }).png().toBuffer();
  const db = memDb();
  await addMaterial(db, { carpeta: "SABROSO", tipo: "foto", mime: "image/png", data: await png(300, 400, true) });
  await addMaterial(db, { carpeta: "TixPays", tipo: "logo", mime: "image/png", data: await png(300, 100, true) });
  await addMaterial(db, { carpeta: "SABROSO", tipo: "foto", mime: "image/png", data: await png(300, 400, false) });
  const material = await listMaterial(db, { withData: true });
  const recorte = String(material.find((m) => m.tipo === "foto" && m.sinFondo)._id);
  const conFondo = String(material.find((m) => m.tipo === "foto" && !m.sinFondo)._id);
  const logo = String(material.find((m) => m.tipo === "logo")._id);
  let n = 0; let comp;
  const fake = async (body) => {
    n++;
    if (n === 1) return { content: [{ type: "text", text: `{"usar":["${recorte}","${logo}"],"faltan":[],"nota":"foto + logo"}` }] };
    comp = body;
    return { content: [{ type: "text", text: `{"plantilla":"protagonista","fuente":"anton","acento":"#ff3366","tono":"#100010","titulo":["SABROSO"],"fecha":"SÁB 20 DE DICIEMBRE","lugar":"La Fábrica · Chamical","fondo":{"foto":null,"prompt":"stage lights. No people, no text, no letters, no logos."},"artistas":["${recorte}"],"logos_arriba":[],"logos_abajo":[],"tixpays":"${logo}","nota":"protagonista"}` }] };
  };
  let pedidoFondo;
  const hf = {
    enabled: () => true,
    uploadImage: async () => "https://cdn/estilo",
    generateImage: async (args) => { pedidoFondo = args; return { buffer: await png(1200, 1600, false), mime: "image/png" }; },
  };
  const estilo = [{ nombre: "ref", mime: "image/png", data: await png(50, 50, false) }];
  const out = await designPiece({ idea: normalizeIdeas(IDEA_RAW).ideas[0], refs: estilo, material }, { callClaude: fake, hf });
  assert.equal(out.mime, "image/jpeg");
  assert.equal((await sharp(out.png).metadata()).width, 1080);
  assert.equal(out.plan.plantilla, "protagonista");
  assert.deepEqual(out.plan.artistas, [recorte]);
  assert.match(comp.messages[0].content.find((c) => c.type === "text").text, /RECORTE sin fondo/);
  assert.deepEqual(pedidoFondo.references, ["https://cdn/estilo"]); // al generador solo va el estilo
  assert.match(pedidoFondo.prompt, /No people/);
  // si pide un artista sin recorte, pasa a foto de fondo
  const { normalizarPlan } = await import("./composicion.js");
  const p2 = normalizarPlan({ plantilla: "protagonista", artistas: [conFondo], titulo: "X" }, material);
  assert.equal(p2.plantilla, "foto");
});

test("material: un álbum por Telegram se guarda entero aunque el texto llegue después", async () => {
  const db = memDb();
  const bajar = async (id) => Buffer.from(`img-${id}`);
  const foto = (id, extra = {}) => ({ media_group_id: "A1", photo: [{ file_id: id, file_size: 1000 }], ...extra });
  assert.equal(await guardarImagenTelegram(db, foto("f2"), { descargarImpl: bajar }), null); // llegó antes que la del texto
  const r = await guardarImagenTelegram(db, foto("f1", { caption: "SABROSO · foto" }), { descargarImpl: bajar });
  assert.match(r, /2 imágenes en "SABROSO"/);
  assert.equal(await guardarImagenTelegram(db, foto("f3"), { descargarImpl: bajar }), null);
  const c = await listCarpetas(db);
  assert.equal(c[0].items.length, 3);
  assert.match(await guardarImagenTelegram(db, { photo: [{ file_id: "x" }] }, { descargarImpl: bajar }), /No sé dónde/);
});

test("runPoll: deshace la pausa que dejaba la bienvenida automática y limpia los chats vacíos", async () => {
  process.env.IG_USER_ID = OWN;
  const now = Date.now();
  const db = memDb();
  await db.collection("state").updateOne({ _id: "poll" }, { $set: { startedAt: new Date(now - 3600e3) } }, { upsert: true });
  const manual = { channel: "instagram", humanTakeover: true, takeoverReason: "Respuesta manual del equipo" };
  await db.collection("conversations").insertMany([
    { ...manual, userId: "F1", lastHumanMid: "w1", takeoverAt: new Date(now - 60e3) },                  // reciente, se revisa ahora
    { ...manual, userId: "F2", lastHumanMid: "w0", takeoverAt: new Date(now - 20 * 3600e3) },           // vieja y vacía: se borra
    { ...manual, userId: "F3", lastHumanMid: "h1", takeoverAt: new Date(now - 20 * 3600e3), messages: [{ role: "user", content: "hola", at: new Date() }] },
  ]);
  const bienvenida = {
    id: "c_F1", participants: { data: [{ id: OWN, username: "tixpays" }, { id: "F1", username: "seguidor" }] },
    messages: { data: [{ id: "w1", from: { id: OWN, username: "tixpays" }, message: "", created_time: iso(now - 60e3), attachments: { data: [{ generic_template: { title: "¡Ey!" } }] } }] },
  };
  const r = await runPoll({
    getDb: async () => db, now, bubblePauseMs: 0, list: async () => [bienvenida],
    send: async () => { throw new Error("no debería responder"); }, handle: async () => "x",
    claim: async () => true, remember: async () => {}, sentByBot: async () => false, notifyLoop: async () => {},
  });
  assert.equal(r.pausadas, 0);
  const quedan = (await db.collection("conversations").find({}).toArray()).map((c) => c.userId);
  assert.deepEqual(quedan, ["F3"]); // el chat con mensajes reales queda
  delete process.env.IG_USER_ID;
});
