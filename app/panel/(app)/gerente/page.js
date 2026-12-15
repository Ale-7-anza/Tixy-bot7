"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api, useLive, cuando, Toast, useToast } from "../../client";

const TZ = "America/Argentina/Buenos_Aires";
const corta = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  const dia = (x) => x.toLocaleDateString("es-AR", { timeZone: TZ });
  const hora = d.toLocaleTimeString("es-AR", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return dia(d) === dia(new Date()) ? hora : `${d.toLocaleDateString("es-AR", { timeZone: TZ, day: "numeric", month: "numeric" })} ${hora}`;
};

const GRAVEDAD = {
  critico: { label: "Urgente", tone: "alert" },
  atencion: { label: "Revisar", tone: "warn" },
  info: { label: "Aviso", tone: "info" },
};
const TIPO = { dms: "Revisó los DMs", calidad: "Control de calidad", parte: "Parte diario", rapida: "Revisión rápida" };

const tono = (s) => (s.criticos ? "alert" : s.abiertos ? "warn" : "ok");

function Escritorio({ s }) {
  return (
    <li className={`desk tone-${tono(s)}`}>
      <span className="desk-lamp" aria-hidden="true" />
      <p className="desk-area">{s.nombre}</p>
      <h3>{s.bot}</h3>
      <p className="desk-score" aria-label={`Puntaje ${s.puntaje} de 100`}>
        <b>{s.puntaje}</b><span>/100</span>
      </p>
      <span className="desk-bar" aria-hidden="true"><i style={{ width: `${s.puntaje}%` }} /></span>
      <p className="desk-foot">
        {s.abiertos ? `${s.abiertos} pendiente${s.abiertos > 1 ? "s" : ""}${s.criticos ? ` · ${s.criticos} urgente${s.criticos > 1 ? "s" : ""}` : ""}` : "En orden"}
      </p>
    </li>
  );
}

function Pendiente({ h, onAccion, busy }) {
  const g = GRAVEDAD[h.severidad] || GRAVEDAD.info;
  return (
    <li className={`finding tone-${g.tone}`}>
      <div className="finding-top">
        <span className={`sev sev-${g.tone}`}>{g.label}</span>
        <span className="tag">{h.bot}</span>
        <code className="finding-code" title="Código para Telegram">{h.corto}</code>
        <span className="muted small finding-when">
          {cuando(h.primera)}{h.veces > 1 ? ` · visto ${h.veces} veces` : ""}
        </span>
      </div>
      <h3>{h.titulo}</h3>
      <p className="finding-detail">{h.detalle}</p>
      {h.sugerencia && (
        <p className="finding-tip"><b>Sugerencia del Gerente:</b> {h.sugerencia}</p>
      )}
      <div className="actions">
        {h.sugerencia && !h.auto && h.sector === "tixy" && (
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => onAccion(h, "aplicar")}>Aplicar a Tixy</button>
        )}
        {h.conversacion && <Link className="btn btn-sm btn-ghost" href={`/panel/conversaciones?id=${encodeURIComponent(h.conversacion)}`}>Ver chat</Link>}
        <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onAccion(h, "resolver")}>Ya está resuelto</button>
        <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onAccion(h, "descartar")}>No es un problema</button>
      </div>
    </li>
  );
}

function Instalar() {
  return (
    <section className="panel-box setup-gerente">
      <h2>Falta un paso para que el Gerente trabaje solo</h2>
      <p className="muted">El Gerente corre separado de los demás bots, así si uno se cae él lo detecta. Necesita su propio cron:</p>
      <ol className="setup-steps">
        <li>Entrá a <b>cron-job.org</b> y creá un trabajo nuevo.</li>
        <li>URL: <code>https://tixy-bot.vercel.app/api/gerente?token=TU_POLL_TOKEN</code> (el mismo token que usa /api/poll).</li>
        <li>Frecuencia: <b>cada 5 minutos</b>. Guardá y probalo: tiene que responder 200.</li>
      </ol>
      <p className="muted small">Mientras tanto podés usar “Revisar ahora”.</p>
    </section>
  );
}

export default function Gerente() {
  const [rapido, setRapido] = useState(false);
  const { data, reload } = useLive("gerente", rapido ? 5000 : 30000);
  const [busy, setBusy] = useState(false);
  const [toast, show] = useToast();
  const revisando = data?.revisando || busy;
  useEffect(() => { if (data) setRapido(Boolean(data.revisando)); }, [data]);

  const revisar = async () => {
    setBusy(true);
    try {
      await api("gerente", { method: "POST", body: { accion: "revisar" } });
      show("El Gerente está revisando todos los sectores");
      setRapido(true);
      setTimeout(reload, 1500);
    } catch (e) { show(e.message, "alert"); }
    setBusy(false);
  };

  const onAccion = async (h, accion) => {
    setBusy(true);
    try {
      await api("gerente", { method: "POST", body: { accion, id: h.id } });
      show(accion === "aplicar" ? "Tixy ya tiene la indicación nueva" : accion === "descartar" ? "Descartado: no vuelve a avisar" : "Marcado como resuelto");
      reload();
    } catch (e) { show(e.message, "alert"); }
    setBusy(false);
  };

  const abiertos = data?.abiertos || [];
  const urgentes = abiertos.filter((h) => h.severidad === "critico").length;

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Gerente</h1>
          <p className="lede">Controla que cada sector haga bien su trabajo. Revisa la oficina cada 10 minutos, los DMs cada media hora y lee lo que respondió Tixy cada 2 horas. Lo urgente te llega por Telegram.</p>
        </div>
        <div className="head-actions">
          <button className="btn btn-primary" onClick={revisar} disabled={revisando}>{revisando ? "Revisando…" : "Revisar ahora"}</button>
          {data?.ultima && <span className="muted small">Última revisión {cuando(data.ultima)}</span>}
        </div>
      </header>

      {data && !data.activo && <Instalar />}

      <section aria-labelledby="sectores">
        <h2 id="sectores" className="section-title">La oficina</h2>
        <ul className="desks">{(data?.sectores || []).map((s) => <Escritorio key={s.id} s={s} />)}</ul>
      </section>

      <div className="gerente-cols">
        <section aria-labelledby="pend">
          <h2 id="pend" className="section-title">
            Pendientes {abiertos.length > 0 && <span className="pill-count">{abiertos.length}</span>}
            {urgentes > 0 && <span className="pill-count pill-alert">{urgentes} urgente{urgentes > 1 ? "s" : ""}</span>}
          </h2>
          {data && !abiertos.length && (
            <div className="empty-ok">
              <span className="desk-lamp" aria-hidden="true" />
              <div>
                <b>Todo en orden.</b>
                <p className="muted">Ningún sector tiene pendientes. Si aparece algo, te aviso por Telegram.</p>
              </div>
            </div>
          )}
          <ul className="findings">{abiertos.map((h) => <Pendiente key={h.id} h={h} onAccion={onAccion} busy={busy} />)}</ul>
        </section>

        <aside className="gerente-side">
          <section className="panel-box quality">
            <h2>Calidad de Tixy</h2>
            {data?.calidad?.nota ? (
              <>
                <p className="quality-score"><b>{data.calidad.nota}</b><span>/10</span></p>
                <p>{data.calidad.resumen}</p>
                <p className="muted small">Leyó {data.calidad.chats} chat{data.calidad.chats === 1 ? "" : "s"} · {cuando(data.calidad.at)}</p>
              </>
            ) : (
              <p className="muted">Todavía no hay respuestas para calificar. La primera revisión llega cuando Tixy conteste algunos DMs.</p>
            )}
          </section>

          <section className="panel-box">
            <h2>Bitácora</h2>
            {!data?.revisiones?.length && !data?.cerrados?.length && <p className="muted small">Sin movimientos todavía.</p>}
            <ol className="log">
              {(data?.revisiones || []).map((r, i) => (
                <li key={`r${i}`} className={r.error ? "is-error" : ""}>
                  <time>{corta(r.at)}</time>
                  <span>
                    {TIPO[r.tipo] || r.tipo}
                    {r.autor && r.autor !== "Gerente" ? ` (pedido por ${r.autor})` : ""}
                    {r.error ? `: falló (${r.error})` : r.tipo === "calidad" && r.nota ? `: ${r.nota}/10` : r.hallazgos != null ? `: ${r.hallazgos ? `${r.hallazgos} hallazgo(s)` : "sin problemas"}` : ""}
                  </span>
                </li>
              ))}
            </ol>
            {data?.cerrados?.length > 0 && (
              <>
                <h3 className="log-sub">Cerrados hace poco</h3>
                <ol className="log">
                  {data.cerrados.map((h) => (
                    <li key={h.id} className="is-closed">
                      <time>{corta(h.resueltoAt)}</time>
                      <span>{h.titulo} · <i>{h.estado === "descartado" ? "descartado" : h.resueltoPor}</i></span>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </section>
        </aside>
      </div>
      <Toast toast={toast} />
    </>
  );
}
