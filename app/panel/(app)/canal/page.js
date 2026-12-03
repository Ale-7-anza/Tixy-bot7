"use client";
import { useState } from "react";
import { api, useLive, fecha, cuando, Toast, useToast } from "../../client";

const TIPOS = { novedad: "Novedad", consumiciones: "Consumiciones o encuesta", precio: "Precio y tanda", ultimo_llamado: "Último llamado" };

function Mensaje({ m, onSaved, show }) {
  const [modo, setModo] = useState(null);
  const [texto, setTexto] = useState(m.texto);
  const [cambios, setCambios] = useState("");
  const [busy, setBusy] = useState(false);

  const run = async (body, ok) => {
    setBusy(true);
    try {
      const r = await api("canal", { method: "POST", body: { id: m.id, ...body } });
      if (r.texto) setTexto(r.texto);
      setModo(null); setCambios(""); show(ok); onSaved();
    } catch (e) { show(e.message, "alert"); }
    setBusy(false);
  };
  const copiar = async () => { await navigator.clipboard.writeText(m.texto); show("Texto copiado"); };

  return (
    <li className="broadcast">
      <header>
        <span className="tag">{TIPOS[m.tipo] || m.tipo}</span>
        <b>{m.evento}</b>
        <time>{fecha(m.at)}</time>
      </header>
      {modo === "editar" ? (
        <textarea rows={6} value={texto} onChange={(e) => setTexto(e.target.value)} aria-label="Texto del mensaje" />
      ) : (
        <p className="broadcast-text">{m.texto}</p>
      )}
      {m.encuesta?.pregunta && (
        <div className="poll">
          <b>Encuesta: {m.encuesta.pregunta}</b>
          <ul>{(m.encuesta.opciones || []).map((o) => <li key={o}>{o}</li>)}</ul>
        </div>
      )}
      {m.editado && <p className="muted small">Editado {m.editadoPor ? `por ${m.editadoPor} ` : ""}{cuando(m.editado)}</p>}
      {modo === "regenerar" && (
        <input className="input" placeholder="¿Qué cambio querés? Ej: más corto, con más urgencia" value={cambios} onChange={(e) => setCambios(e.target.value)} aria-label="Cambios para la nueva versión" />
      )}
      <div className="actions">
        {modo === "editar" && <>
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => run({ accion: "editar", texto }, "Cambios guardados")}>Guardar</button>
          <button className="btn btn-sm btn-ghost" onClick={() => { setModo(null); setTexto(m.texto); }}>Cancelar</button>
        </>}
        {modo === "regenerar" && <>
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => run({ accion: "regenerar", cambios }, "Versión nueva lista")}>{busy ? "Escribiendo…" : "Pedir versión nueva"}</button>
          <button className="btn btn-sm btn-ghost" onClick={() => setModo(null)}>Cancelar</button>
        </>}
        {!modo && <>
          <button className="btn btn-sm btn-primary" onClick={copiar}>Copiar texto</button>
          <button className="btn btn-sm btn-ghost" onClick={() => setModo("editar")}>Editar</button>
          <button className="btn btn-sm btn-ghost" onClick={() => setModo("regenerar")}>Otra versión</button>
        </>}
      </div>
    </li>
  );
}

export default function Canal() {
  const { data, reload } = useLive("canal", 60000);
  const [toast, show] = useToast();
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Canal de difusión</h1>
          <p className="lede">Tixy prepara cada mensaje y lo manda a Telegram a las 18:15 para publicarlo a las 18:30. Instagram no deja publicar en el canal de forma automática.</p>
        </div>
        {data && <span className={`state ${data.activo ? "state-ok" : "state-off"}`}>{data.activo ? "Funcionando" : "Apagado"}</span>}
      </header>

      <section className="panel-box">
        <header className="box-head"><h2>Próximos mensajes</h2></header>
        {data && !data.proximos.length && <p className="empty">No hay mensajes programados: no hay eventos publicados en los próximos días.</p>}
        <ol className="timeline">
          {(data?.proximos || []).map((p) => (
            <li key={p.id}>
              <time>{fecha(p.at)}</time>
              <span><b>{TIPOS[p.tipo] || p.tipo}</b> · {p.evento}</span>
            </li>
          ))}
        </ol>
      </section>

      <section>
        <h2 className="section-title">Mensajes preparados</h2>
        {data && !data.historial.length && <p className="empty">Todavía no se preparó ningún mensaje.</p>}
        <ul className="broadcasts">
          {(data?.historial || []).map((m) => <Mensaje key={m.id} m={m} onSaved={reload} show={show} />)}
        </ul>
      </section>
      <Toast toast={toast} />
    </>
  );
}
