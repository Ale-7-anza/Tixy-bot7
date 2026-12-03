"use client";
import { useState } from "react";
import { api, useLive, cuando, ESTADOS, Toast, useToast } from "../../client";

export default function Seguimiento() {
  const { data, reload } = useLive("seguimiento", 30000);
  const [toast, show] = useToast();
  const [form, setForm] = useState({ eventoId: "", cupon: "" });

  const guardar = async (eventoId, cupon) => {
    try {
      await api("seguimiento", { method: "POST", body: { eventoId, cupon } });
      show(cupon ? `Cupón ${cupon} activo` : "Cupón quitado");
      setForm({ eventoId: "", cupon: "" });
      reload();
    } catch (e) { show(e.message, "alert"); }
  };

  const estado = !data ? null : !data.instalado ? "pendiente" : data.modo === "on" ? "activo" : data.modo === "preview" ? "prueba" : "apagado";
  const promoDe = (id) => data?.promos.find((p) => p.eventoId === id);
  const eventoNombre = (id) => {
    const e = data?.eventos.find((x) => x.id_interno === id);
    return e?.nombre || id;
  };

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Seguimiento de compras</h1>
          <p className="lede">Recordatorios por WhatsApp a quien dejó una compra sin terminar. Corre en un servidor aparte con acceso solo a los carritos abandonados.</p>
        </div>
        {estado && <span className={`state state-${ESTADOS[estado].tone}`}>{ESTADOS[estado].label}</span>}
      </header>

      {data && !data.instalado && (
        <section className="panel-box callout">
          <h2>Falta instalarlo</h2>
          <p>Para activarlo hacen falta los nombres de los campos de los carritos, un usuario de Atlas de solo lectura, un servidor con IP fija y el número de WhatsApp con las plantillas aprobadas. Los pasos están en el repo, en scripts/README-seguimiento.md.</p>
        </section>
      )}

      {data?.instalado && (
        <dl className="stats">
          <div><dt>Modo</dt><dd>{data.modo === "on" ? "Enviando" : data.modo === "preview" ? "Vista previa" : "Apagado"}</dd></div>
          <div><dt>Última revisión</dt><dd>{cuando(data.ultimo)}</dd></div>
          <div><dt>Personas contactadas</dt><dd>{data.enviados.length}</dd></div>
          <div><dt>Pidieron la baja</dt><dd>{data.bajas}</dd></div>
        </dl>
      )}

      <section className="panel-box">
        <header className="box-head"><h2>Cupones por evento</h2></header>
        <p className="muted">Si un evento tiene cupón activo, el recordatorio lo incluye. Sin cupón, solo recuerda la compra.</p>
        <ul className="rows">
          {(data?.promos || []).map((p) => (
            <li key={p.eventoId} className="row">
              <span className="row-main"><b>{p.cupon}</b><span>{eventoNombre(p.eventoId)}</span></span>
              <button className="btn btn-sm btn-ghost" onClick={() => guardar(p.eventoId, "")}>Quitar</button>
            </li>
          ))}
        </ul>
        <form className="inline-form" onSubmit={(e) => { e.preventDefault(); guardar(form.eventoId, form.cupon); }}>
          <select value={form.eventoId} onChange={(e) => setForm({ ...form, eventoId: e.target.value })} aria-label="Evento" required>
            <option value="">Elegí un evento</option>
            {(data?.eventos || []).map((ev) => <option key={ev.id_interno} value={ev.id_interno} disabled={Boolean(promoDe(ev.id_interno))}>{ev.nombre} · {ev.fecha}</option>)}
          </select>
          <input className="input" placeholder="Código del cupón" value={form.cupon} onChange={(e) => setForm({ ...form, cupon: e.target.value.toUpperCase() })} aria-label="Código del cupón" required />
          <button className="btn btn-primary">Activar cupón</button>
        </form>
      </section>

      {data?.enviados?.length > 0 && (
        <section className="panel-box">
          <header className="box-head"><h2>Últimos recordatorios</h2></header>
          <ul className="rows">
            {data.enviados.map((f, i) => (
              <li key={i} className="row">
                <span className="row-main"><b>{f.evento}</b><span>{f.segundo ? "Dos recordatorios" : "Un recordatorio"}</span></span>
                <time>{cuando(f.segundo || f.primero)}</time>
              </li>
            ))}
          </ul>
        </section>
      )}
      <Toast toast={toast} />
    </>
  );
}
