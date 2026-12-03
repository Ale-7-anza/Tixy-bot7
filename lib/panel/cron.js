// Próxima ejecución para expresiones simples "m h * * dow" (con CRON_TZ opcional).
const parseField = (f, min, max) => {
  if (f === "*") return null;
  const set = new Set();
  for (const part of f.split(",")) {
    const [range, step] = part.split("/");
    const [a, b] = range === "*" ? [min, max] : range.split("-").map(Number);
    for (let i = a; i <= (b ?? a); i += Number(step) || 1) set.add(i);
  }
  return set;
};

const partsIn = (date, tz) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", weekday: "short", hour: "numeric", minute: "numeric", day: "numeric" }).formatToParts(date).map((x) => [x.type, x.value]));
  return { min: Number(p.minute), hour: Number(p.hour), dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
};

export const nextRun = (expr, from = new Date()) => {
  let tz = "UTC";
  let e = String(expr).trim();
  const m = e.match(/^CRON_TZ=(\S+)\s+(.*)$/);
  if (m) [, tz, e] = m;
  const [mi, ho, , , dw] = e.split(/\s+/);
  const M = parseField(mi, 0, 59), H = parseField(ho, 0, 23), D = parseField(dw, 0, 6);
  const start = Math.ceil((from.getTime() + 1) / 60e3) * 60e3;
  for (let t = start; t < start + 8 * 24 * 3600e3; t += 60e3) {
    const p = partsIn(new Date(t), tz);
    if ((!M || M.has(p.min)) && (!H || H.has(p.hour)) && (!D || D.has(p.dow))) return new Date(t);
  }
  return null;
};
