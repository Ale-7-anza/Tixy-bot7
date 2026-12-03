"use client";
import { useState } from "react";
import { api, useLive, cuando, Toast, useToast } from "../../client";

const EJEMPLOS = ["Las puertas de SABROSO abren a las 23", "No mencionar cuotas hasta nuevo aviso", "Si preguntan por estacionamiento, hay en la cuadra del lugar"];

export default function Indicaciones() {
  const { data, reload } = useLive("notas", 30000);
  const [texto, setTexto] = useState("");
  const [toast, show] = useToast();

  const agregar = async (e) => {
    e.preventDefault();
    try {
      await api("notas", { method: "POST", body: { accion: "agregar", texto } });
      setTexto(""); show("Tixy ya la aplica en los DMs"); reload();
    } catch (err) { show(err.message, "alert"); }
  };
  const borrar = async (n) => {
    try {
      await api("notas", { method: "POST", body: { accion: "borrar", id: n.id } });
      show("Indicación borrada"); reload();
    } catch (err) { show(err.message, "alert"); }
  };

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Indicaciones para Tixy</h1>
          <p className="lede">Lo que escribas acá, Tixy lo tiene en cuenta en cada respuesta de DM hasta que lo borres. También podés dárselas por Telegram.</p>
        </div>
      </header>

      <form className="panel-box note-form" onSubmit={agregar}>
        <label htmlFor="nota" className="label">Nueva indicación</label>
        <textarea id="nota" rows={3} maxLength={400} placeholder={EJEMPLOS[0]} value={texto} onChange={(e) => setTexto(e.target.value)} />
        <div className="note-foot">
          <div className="chips">
            {EJEMPLOS.slice(1).map((ej) => <button type="button" key={ej} className="chip" onClick={() => setTexto(ej)}>{ej}</button>)}
          </div>
          <button className="btn btn-primary" disabled={!texto.trim()}>Agregar</button>
        </div>
      </form>

      <section>
        <h2 className="section-title">Vigentes</h2>
        {data && !data.notas.length && <p className="empty">No hay indicaciones. Tixy responde solo con las preguntas frecuentes aprobadas.</p>}
        <ul className="notes">
          {(data?.notas || []).map((n) => (
            <li key={n.id} className="note">
              <p>{n.texto}</p>
              <footer>
                <span className="muted small">{n.autor} · {cuando(n.at)}</span>
                <button className="btn btn-sm btn-ghost" onClick={() => borrar(n)}>Borrar</button>
              </footer>
            </li>
          ))}
        </ul>
      </section>
      <Toast toast={toast} />
    </>
  );
}
