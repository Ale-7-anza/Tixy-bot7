#!/usr/bin/env node
// Tixy seguimiento: corre en el servidor con IP fija, cada 15 minutos (cron).
//   */15 * * * * cd /opt/tixy-bot && node --env-file=.env scripts/followup-worker.mjs >> /var/log/tixy-seguimiento.log 2>&1
import { runFollowups } from "../lib/followup.js";

const started = new Date();
try {
  const r = await runFollowups();
  console.log(started.toISOString(), JSON.stringify({ ...r, detalle: r.detalle?.length }));
  process.exit(0);
} catch (err) {
  console.error(started.toISOString(), "ERROR", err.message);
  process.exit(1);
}
