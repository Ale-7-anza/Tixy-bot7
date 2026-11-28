import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import { ObjectId } from "mongodb";
import { isValidSignature, extractEvents } from "./meta.js";
import { phoneRegex, formatMoney, formatDate, buildEventLink, splitText } from "./format.js";
import { calcularNivel, handleIncoming, createToolRunner, toolsFor, takeoverActive, isBotEcho, FALLBACK_REPLY } from "./agent.js";
import { notifyOwner, formatAlert } from "./notify.js";
import { buildSystemPrompt } from "./prompt.js";
import { searchEvents, getEventDetails, getPurchasesByPhone } from "./tixpays.js";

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

test("searchEvents: solo publicados y futuros, con link", async () => {
  const db = fakeDb(DATA);
  const r = await searchEvents({}, { getDb: async () => db, now: NOW });
  assert.equal(r.length, 1);
  assert.equal(r[0].nombre, "Noche Electrónica");
  assert.equal(r[0].productora, "Sur Producciones");
  assert.equal(r[0].link, "https://tixpays.com/eventos/sur/noche");
  assert.equal(db.writes.length, 0);
});

test("getEventDetails: precios, cargo y agotadas", async () => {
  const db = fakeDb(DATA);
  const r = await getEventDetails({ evento_id: String(EV._id) }, { getDb: async () => db });
  assert.deepEqual(r.entradas.map((e) => [e.tipo, e.precio, e.cargo_servicio, e.estado]), [
    ["General", "$15.000", "$1.500", "AGOTADA"],
    ["VIP", "$30.000", "sin cargo", "últimas disponibles"],
  ]);
  assert.deepEqual(r.consumiciones, [{ nombre: "Combo Fernet", precio: "$9.000" }]);
  assert.equal((await getEventDetails({ evento_id: "x" }, { getDb: async () => db })).error, "evento_id inválido");
});

test("getPurchasesByPhone: encuentra por número, enmascara mail, sin códigos", async () => {
  const db = fakeDb(DATA);
  const r = await getPurchasesByPhone("5493827438139", { getDb: async () => db, now: NOW });
  assert.equal(r.encontrado, true);
  const c = r.compras_entradas[0];
  assert.equal(c.estado, "aprobada");
  assert.equal(c.detalle, "2 x General");
  assert.equal(c.entradas_emitidas, 2);
  assert.equal(c.enviadas_a, "so•••@gmail.com");
  assert.ok(!JSON.stringify(r).includes("sofia@"));
  const none = await getPurchasesByPhone("5491100000000", { getDb: async () => db, now: NOW });
  assert.equal(none.encontrado, false);
});

test("mis_compras solo existe en WhatsApp", async () => {
  assert.ok(toolsFor("whatsapp").some((t) => t.name === "mis_compras"));
  assert.ok(!toolsFor("instagram").some((t) => t.name === "mis_compras"));
  const run = createToolRunner({ tixpays: { getPurchasesByPhone: async () => ({ ok: true }) } });
  assert.deepEqual(await run("mis_compras", {}, { channel: "instagram", userId: "U1" }), { error: "Solo disponible por WhatsApp" });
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
  assert.match(p, /comprar sin cuenta/);
  assert.match(p, /válidas solo para el evento/);
  assert.match(p, /NUNCA mandes a nadie a hablar con el organizador/);
  assert.match(p, /dejarlo en manos del equipo comercial/);
  process.env.ORGANIZER_MODE = "vender";
  assert.match(buildSystemPrompt("instagram"), /consultor B2B/);
  delete process.env.ORGANIZER_MODE;
});

// ---------- Modo revisión (Composio) ----------
import { classifyConversation, runPoll, UNSUPPORTED_REPLY } from "./poll.js";

const OWN = "17841428396383255";
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "+0000");
const conv = (userId, msgs) => ({
  id: `c_${userId}`,
  participants: { data: [{ id: OWN, username: "tixpays" }, { id: userId, username: `u${userId}` }] },
  messages: { data: msgs.map(([id, from, message, at]) => ({ id, from: { id: from }, message, created_time: iso(at) })) },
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

// ---------- Seguimiento de compras ----------
import { toWhatsAppNumber, dueStage, findCandidates, runFollowups, isOptOut } from "./followup.js";

test("toWhatsAppNumber: normaliza celulares argentinos", () => {
  assert.equal(toWhatsAppNumber("+54 3827 43-8139"), "5493827438139");
  assert.equal(toWhatsAppNumber("+54 9 3827 43-8139"), "5493827438139");
  assert.equal(toWhatsAppNumber("03827 15 438139"), "5493827438139");
  assert.equal(toWhatsAppNumber("3827438139"), "5493827438139");
  assert.equal(toWhatsAppNumber("1234"), null);
});

test("dueStage: 1 h y 24 h, una vez cada una", () => {
  const H = 3600e3;
  assert.equal(dueStage(30 * 60e3, {}), null);
  assert.equal(dueStage(2 * H, {}), "h1");
  assert.equal(dueStage(2 * H, { h1: new Date() }), null);
  assert.equal(dueStage(25 * H, { h1: new Date() }), "h24");
  assert.equal(dueStage(25 * H, { h1: new Date(), h24: new Date() }), null);
  assert.equal(dueStage(31 * H, {}), null);
});

test("findCandidates: excluye a quien después compró y eventos pasados", async () => {
  const now = new Date("2026-11-28T15:00:00Z");
  const h = (n) => new Date(now.getTime() - n * 3600e3);
  const U1 = { _id: new ObjectId(), first_name: "Cami Pérez", phone: "+54 3827 11-1111" };
  const U2 = { _id: new ObjectId(), first_name: "Juan", phone: "3827222222" };
  const U3 = { _id: new ObjectId(), first_name: "Sin tel" };
  const EVF = { _id: new ObjectId(), name: "Fiesta", slug: "fiesta", status: "published", date: new Date("2026-12-05T02:00:00Z"), organization: ORG._id };
  const EVP = { _id: new ObjectId(), name: "Pasado", slug: "pasado", status: "published", date: h(1), organization: ORG._id };
  const db = fakeDb({
    organizations: [ORG], users: [U1, U2, U3], events: [EVF, EVP],
    payment_intents: [
      { _id: new ObjectId(), buyer: U1._id, event: EVF._id, status: "pending", createdAt: h(2) },
      { _id: new ObjectId(), buyer: U2._id, event: EVF._id, status: "pending", createdAt: h(3) },
      { _id: new ObjectId(), buyer: U2._id, event: EVF._id, status: "approved", createdAt: h(2) },
      { _id: new ObjectId(), buyer: U1._id, event: EVP._id, status: "pending", createdAt: h(2) },
      { _id: new ObjectId(), buyer: U3._id, event: EVF._id, status: "pending", createdAt: h(2) },
    ],
  });
  const c = await findCandidates({ getDb: async () => db, now });
  assert.deepEqual(c.map((x) => [x.nombre, x.phone, x.evento]), [["Cami", "5493827111111", "Fiesta"]]);
  assert.equal(c[0].link, "https://tixpays.com/eventos/sur/fiesta");
});

test("runFollowups: preview no envía; on envía una vez y respeta bajas y promos", async () => {
  const now = new Date("2026-11-28T15:00:00Z");
  const cand = [
    { key: "a:e1", phone: "5491", nombre: "Cami", eventoId: "e1", evento: "Fiesta", link: "L1", createdAt: new Date(now - 2 * 3600e3) },
    { key: "b:e1", phone: "5492", nombre: "Juan", eventoId: "e1", evento: "Fiesta", link: "L1", createdAt: new Date(now - 2 * 3600e3) },
  ];
  const db = pollDb({ optouts: [{ _id: "5492" }], promos: [{ _id: "e1", activo: true, cupon: "TIXY10" }], followups: [] });
  const sent = [];
  const avisos = [];
  const deps = { now, candidates: async () => cand, getDb: async () => db, sendTemplate: async (...a) => sent.push(a), notify: async (t) => avisos.push(t) };

  const prev = await runFollowups({ ...deps, mode: "preview" });
  assert.equal(sent.length, 0);
  assert.match(avisos[0], /Cami · Fiesta · cupón TIXY10/);
  assert.equal(prev.salteados, 1);

  const on = await runFollowups({ ...deps, mode: "on" });
  assert.equal(on.enviados, 1);
  assert.deepEqual(sent[0], ["5491", "tixpays_recordatorio_cupon", ["Cami", "Fiesta", "L1", "TIXY10"]]);
  const again = await runFollowups({ ...deps, mode: "on" });
  assert.equal(again.enviados, 0);
  assert.equal((await runFollowups({ ...deps, mode: "off" })).modo, "off");
});

test("isOptOut", () => {
  assert.ok(isOptOut("BAJA"));
  assert.ok(isOptOut("no me manden más"));
  assert.ok(!isOptOut("hola, cómo compro?"));
});
