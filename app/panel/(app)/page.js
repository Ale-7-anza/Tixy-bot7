"use client";
import Link from "next/link";
import { api, useLive, cuando, ESTADOS, Toast, useToast } from "../client";

function saludo() {
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Argentina/Buenos_Aires", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  return h < 6 ? "Buenas noches" : h < 13 ? "Buen día" : h < 20 ? "Buenas tardes" : "Buenas noches";
}

function Ticket({ m, onAction, busy }) {
  const st = ESTADOS[m.estado] || ESTADOS.error;
  return (
    <article className={`ticket tone-${st.tone}`}>
      <div className="ticket-main">
        <header className="ticket-head">
          <h2><Link href={m.href}>{m.nombre}</Link></h2>
          <p>{m.descripcion}</p>
        </header>
        <dl className="ticket-stats">
          {m.metricas.map((x) => (
            <div key={x.label} className={x.alerta ? "is-alert" : ""}>
              <dt>{x.label}</dt>
              <dd>{x.valor}</dd>
            </div>
          ))}
        </dl>
        {m.nota && <p className="ticket-note">{m.nota}</p>}
      </div>
      <div className="ticket-stub">
        <span className="lamp" aria-hidden="true" />
        <strong>{st.label}</strong>
        {m.ultimo && <small>Último ciclo {cuando(m.ultimo)}</small>}
        {m.acciones.includes("pausar") && m.estado !== "apagado" && (
          m.estado === "pausado"
            ? <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => onAction(m, "reactivar")}>Reactivar</button>
            : <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => onAction(m, "pausar")}>Pausar</button>
        )}
      </div>
    </article>
  );
}

export default function Inicio() {
  const { data, error, reload } = useLive("overview", 15000);
  const [toast, show] = useToast();

  const onAction = async (m, accion) => {
    if (accion === "pausar" && !confirm(`¿Pausar ${m.nombre}? Deja de responder DMs hasta que lo reactives.`)) return;
    try {
      await api("modulo", { method: "POST", body: { id: m.id, accion } });
      show(accion === "pausar" ? "Tixy quedó en pausa" : "Tixy volvió a responder");
      reload();
    } catch (e) {
      show(e.message, "alert");
    }
  };

  const mods = data?.modulos || [];
  const problemas = mods.filter((m) => ["alerta", "error"].includes(m.estado));
  const casos = data?.casos || [];

  return (
    <>
      <header className="page-head">
        <div>
          <h1>{saludo()}</h1>
          <p className="lede">
            {!data ? "Revisando cómo están los bots…"
              : problemas.length ? `${problemas.length === 1 ? "Hay un bot" : `Hay ${problemas.length} bots`} para revisar.`
              : casos.length ? `Todo funciona. ${casos.length === 1 ? "Hay un caso esperando" : `Hay ${casos.length} casos esperando`} respuesta del equipo.`
              : "Todo funciona y no hay casos esperando."}
          </p>
        </div>
      </header>
      {error && <p className="banner banner-alert">{error}</p>}

      <section className="tickets" aria-label="Bots y automatizaciones">
        {!data && [0, 1, 2].map((i) => <div key={i} className="ticket skeleton" />)}
        {mods.map((m) => <Ticket key={m.id} m={m} onAction={onAction} />)}
      </section>

      <div className="two-col">
        <section className="panel-box">
          <header className="box-head">
            <h2>Casos esperando al equipo</h2>
            <Link href="/panel/casos" className="link">Ver todos</Link>
          </header>
          {data && !casos.length && <p className="empty">No hay casos abiertos. Cuando Tixy derive uno, aparece acá y en Telegram.</p>}
          <ul className="rows">
            {casos.map((c) => (
              <li key={c.id}>
                <Link href={`/panel/conversaciones?id=${encodeURIComponent(c.conversacion)}`} className="row-link">
                  <span className={`dot ${c.urgencia === "alta" ? "dot-alert" : "dot-pause"}`} aria-label={c.urgencia === "alta" ? "Urgente" : "Normal"} />
                  <span className="row-main"><b>@{c.usuario}</b><span>{c.motivo}</span></span>
                  <time>{cuando(c.at)}</time>
                </Link>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel-box">
          <header className="box-head">
            <h2>Lo último que hizo el equipo</h2>
            <Link href="/panel/equipo" className="link">Historial</Link>
          </header>
          {data && !data.actividad.length && <p className="empty">Todavía no hay movimientos desde el panel.</p>}
          <ul className="feed">
            {(data?.actividad || []).map((a, i) => (
              <li key={i}>
                <span className="avatar avatar-sm" aria-hidden="true">{a.nombre?.[0]}</span>
                <span><b>{a.nombre}</b> {a.accion.charAt(0).toLowerCase() + a.accion.slice(1)}{a.detalle ? <em>“{a.detalle}”</em> : null}</span>
                <time>{cuando(a.at)}</time>
              </li>
            ))}
          </ul>
        </section>
      </div>
      <Toast toast={toast} />
    </>
  );
}
