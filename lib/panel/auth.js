// Usuarios del equipo y sesiones del panel.
// Contraseñas con scrypt; sesión en una cookie firmada (HMAC), sin guardar nada en el navegador.
import crypto from "crypto";
import { ObjectId } from "mongodb";
import { getBotDb } from "../db.js";

export const COOKIE = "tixy_panel";
const SESSION_HOURS = 24 * 14;

const secret = () =>
  process.env.PANEL_SECRET ||
  crypto.createHash("sha256").update(`tixy-panel:${process.env.POLL_TOKEN || ""}:${process.env.TELEGRAM_BOT_TOKEN || ""}`).digest("hex");

export const hashPassword = (password) => {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `scrypt$${salt}$${hash}`;
};

export const verifyPassword = (password, stored) => {
  const [, salt, hash] = String(stored || "").split("$");
  if (!salt || !hash) return false;
  const a = Buffer.from(hash, "hex");
  const b = crypto.scryptSync(String(password), salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const sign = (data) => crypto.createHmac("sha256", secret()).update(data).digest("base64url");

export const createSessionToken = (user, now = Date.now()) => {
  const payload = Buffer.from(JSON.stringify({ u: String(user._id), n: user.nombre, r: user.rol, exp: now + SESSION_HOURS * 3600e3 })).toString("base64url");
  return `${payload}.${sign(payload)}`;
};

export const readSessionToken = (token, now = Date.now()) => {
  const [payload, sig] = String(token || "").split(".");
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (expected.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    return data.exp > now ? data : null;
  } catch {
    return null;
  }
};

export const sessionCookie = (token) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}`;
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

const cookieFrom = (req) =>
  (req.headers.get("cookie") || "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === COOKIE)?.slice(1).join("=") || "";

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

/** Devuelve { user, db } o una Response 401/403 lista para devolver. */
export const requireUser = async (req, { role, getDb = getBotDb } = {}) => {
  const session = readSessionToken(cookieFrom(req));
  if (!session) return { error: json({ error: "No autorizado" }, 401) };
  const db = await getDb();
  const user = await db.collection("panel_users").findOne({ _id: new ObjectId(session.u), activo: true });
  if (!user) return { error: json({ error: "No autorizado" }, 401) };
  if (role === "admin" && user.rol !== "admin") return { error: json({ error: "Solo administradores" }, 403) };
  return { user: { id: String(user._id), nombre: user.nombre, usuario: user.usuario, rol: user.rol }, db };
};

// Las acciones que cambian algo exigen el encabezado del propio panel (protección CSRF simple).
export const isPanelRequest = (req) => req.headers.get("x-tixy-panel") === "1";

export const logAction = (db, user, accion, detalle = "") =>
  db.collection("panel_audit").insertOne({ at: new Date(), usuario: user?.usuario || "sistema", nombre: user?.nombre || "Sistema", accion, detalle: String(detalle).slice(0, 500) }).catch(() => {});
