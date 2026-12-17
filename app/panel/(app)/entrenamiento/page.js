"use client";
import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { api, useLive, cuando, Toast, useToast } from "../../client";

const TIPO = { indicacion: "Indicación", correccion: "Corrección", conocimiento: "Conocimiento" };
const dia = (iso) => new Date(iso).toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "numeric", month: "numeric" });

// Lo que es de un evento puntual se archiva solo cuando el evento termina.
function Vigencia({ x }) {
  if (!x.evento) return null;
  return <span className="vig" title="Se archiva sola cuando termina el evento">Solo para {x.evento}{x.venceAt ? ` · se archiva el ${dia(x.venceAt)}` : ""}</span>;
}

function Indicaciones({ data, bot, accion }) {
  const [texto, setTexto] = useState("");
  const ejemplo = data.bots.find((b) => b.id === bot)?.ejemplo || "";
  return (
    <section className="panel-box train-sec" aria-labelledby="ind">
      <header className="train-head">
        <h2 id="ind">Indicaciones</h2>
        <p className="muted small">Reglas cortas que aplica siempre. Tienen prioridad sobre lo que ya sabía.</p>
      </header>
      <form className="inline-add" onSubmit={async (e) => { e.preventDefault(); if (await accion({ accion: "indicacion", texto }, "Indicación guardada")) setTexto(""); }}>
        <input className="input" value={texto} onChange={(e) => setTexto(e.target.value)} placeholder={`Ej: ${ejemplo}`} maxLength={400} aria-label="Nueva indicación" />
        <button className="btn btn-primary" disabled={!texto.trim()}>Agregar</button>
      </form>
      {data.indicaciones.length === 0 ? (
        <p className="empty small">Sin indicaciones todavía.</p>
      ) : (
        <ol className="rules">
          {data.indicaciones.map((n) => (
            <li key={n.id}>
              <p>{n.texto}</p>
              <span className="muted small">{n.origen === "Gerente" ? "Sugerida por el Gerente" : n.autor || "Equipo"} · {cuando(n.at)} <Vigencia x={n} /></span>
              <button className="btn btn-sm btn-ghost" onClick={() => accion({ accion: "quitar", tipo: "indicacion", id: n.id }, "Indicación quitada")}>Quitar</button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function NuevaCorreccion({ accion, onClose }) {
  const [f, setF] = useState({ contexto: "", mal: "", bien: "", porque: "" });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="fix-form" onSubmit={async (e) => { e.preventDefault(); if (await accion({ accion: "correccion", ...f }, "Corrección guardada")) onClose(); }}>
      <label className="field">Situación<input className="input" value={f.contexto} onChange={set("contexto")} placeholder="Ej: preguntan si se puede pagar en la puerta" /></label>
      <label className="field">Lo que hizo mal<textarea rows={2} value={f.mal} onChange={set("mal")} placeholder="Opcional: la respuesta que estuvo mal" /></label>
      <label className="field">Cómo tendría que ser<textarea rows={3} value={f.bien} onChange={set("bien")} placeholder="La respuesta o el criterio correcto" required /></label>
      <label className="field">Por qué<input className="input" value={f.porque} onChange={set("porque")} placeholder="Opcional: así lo aplica en casos parecidos" /></label>
      <div className="actions">
        <button className="btn btn-primary" disabled={!f.bien.trim()}>Guardar corrección</button>
        <button type="button" className="btn btn-ghost" onClick={onClose}>Cancelar</button>
      </div>
    </form>
  );
}

function Correcciones({ data, accion }) {
  const [nueva, setNueva] = useState(false);
  return (
    <section className="panel-box train-sec" aria-labelledby="cor">
      <header className="train-head">
        <h2 id="cor">Correcciones</h2>
        <p className="muted small">Errores concretos con cómo tenían que ser. Es lo que más rápido le enseña.{data.bot === "tixy" ? " También podés corregir cualquier respuesta desde Conversaciones." : ""}</p>
        {!nueva && <button className="btn btn-sm btn-ghost" onClick={() => setNueva(true)}>Nueva corrección</button>}
      </header>
      {nueva && <NuevaCorreccion accion={accion} onClose={() => setNueva(false)} />}
      {data.correcciones.length === 0 && !nueva && <p className="empty small">Sin correcciones todavía.</p>}
      <ul className="fixes">
        {data.correcciones.map((c) => (
          <li key={c.id} className="fix-card">
            {c.evento && <Vigencia x={c} />}
            {c.contexto && <p className="fix-ctx">{c.contexto}</p>}
            {c.mal && <p className="fix-no"><b>Así no</b>{c.mal}</p>}
            <p className="fix-yes"><b>Así sí</b>{c.bien}</p>
            {c.porque && <p className="fix-why">{c.porque}</p>}
            <footer>
              <span className="muted small">{c.autor || "Equipo"}{c.origen === "telegram" ? " por Telegram" : ""} · {cuando(c.at)}</span>
              {c.conversacion && <Link className="link small" href={`/panel/conversaciones?id=${encodeURIComponent(c.conversacion)}`}>Ver chat</Link>}
              <button className="btn btn-sm btn-ghost" onClick={() => accion({ accion: "quitar", tipo: "correccion", id: c.id }, "Corrección quitada")}>Quitar</button>
            </footer>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Documento({ k, accion }) {
  const [edit, setEdit] = useState(false);
  const [f, setF] = useState({ titulo: k.titulo, contenido: k.contenido });
  if (edit) {
    return (
      <li className="doc is-editing">
        <form onSubmit={async (e) => { e.preventDefault(); if (await accion({ accion: "conocimiento", id: k.id, ...f }, "Documento actualizado")) setEdit(false); }}>
          <input className="input" value={f.titulo} onChange={(e) => setF({ ...f, titulo: e.target.value })} aria-label="Título" maxLength={120} />
          <textarea rows={8} value={f.contenido} onChange={(e) => setF({ ...f, contenido: e.target.value })} aria-label="Contenido" maxLength={8000} />
          <div className="actions">
            <button className="btn btn-sm btn-primary">Guardar</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setEdit(false)}>Cancelar</button>
          </div>
        </form>
      </li>
    );
  }
  return (
    <li className="doc">
      <details>
        <summary><b>{k.titulo} <Vigencia x={k} /></b><span className="muted small">{k.contenido.length.toLocaleString("es-AR")} caracteres · {cuando(k.at)}</span></summary>
        <p className="doc-body">{k.contenido}</p>
        <div className="actions">
          <button className="btn btn-sm btn-ghost" onClick={() => setEdit(true)}>Editar</button>
          <button className="btn btn-sm btn-ghost" onClick={() => accion({ accion: "quitar", tipo: "conocimiento", id: k.id }, "Documento quitado")}>Quitar</button>
        </div>
      </details>
    </li>
  );
}

function Conocimiento({ data, accion }) {
  const [nuevo, setNuevo] = useState(false);
  const [f, setF] = useState({ titulo: "", contenido: "" });
  return (
    <section className="panel-box train-sec" aria-labelledby="con">
      <header className="train-head">
        <h2 id="con">Conocimiento</h2>
        <p className="muted small">Información larga y estable: políticas, preguntas frecuentes, guía de estilo.</p>
        {!nuevo && <button className="btn btn-sm btn-ghost" onClick={() => setNuevo(true)}>Nuevo documento</button>}
      </header>
      {nuevo && (
        <form className="fix-form" onSubmit={async (e) => { e.preventDefault(); if (await accion({ accion: "conocimiento", ...f }, "Documento guardado")) { setNuevo(false); setF({ titulo: "", contenido: "" }); } }}>
          <label className="field">Título<input className="input" value={f.titulo} onChange={(e) => setF({ ...f, titulo: e.target.value })} placeholder="Ej: Política de devoluciones" maxLength={120} /></label>
          <label className="field">Contenido<textarea rows={8} value={f.contenido} onChange={(e) => setF({ ...f, contenido: e.target.value })} maxLength={8000} /></label>
          <p className="muted small counter">{f.contenido.length.toLocaleString("es-AR")} / 8.000</p>
          <div className="actions">
            <button className="btn btn-primary" disabled={!f.titulo.trim() || !f.contenido.trim()}>Guardar documento</button>
            <button type="button" className="btn btn-ghost" onClick={() => setNuevo(false)}>Cancelar</button>
          </div>
        </form>
      )}
      {data.conocimiento.length === 0 && !nuevo && <p className="empty small">Sin documentos todavía.</p>}
      <ul className="docs">{data.conocimiento.map((k) => <Documento key={k.id} k={k} accion={accion} />)}</ul>
    </section>
  );
}

function Probador({ show }) {
  const [mensaje, setMensaje] = useState("");
  const [borrador, setBorrador] = useState("");
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const probar = async (e) => {
    e.preventDefault();
    setBusy(true); setRes(null);
    try { setRes(await api("entrenamiento", { method: "POST", body: { accion: "probar", bot: "tixy", mensaje, borrador } })); }
    catch (err) { show(err.message, "alert"); }
    setBusy(false);
  };
  return (
    <section className="panel-box probador" aria-labelledby="prob">
      <h2 id="prob">Probar a Tixy</h2>
      <p className="muted small">Escribí como si fueras un cliente. Responde con todo lo que sabe hoy y no le llega a nadie.</p>
      <form onSubmit={probar} className="probe-form">
        <textarea rows={2} value={mensaje} onChange={(e) => setMensaje(e.target.value)} placeholder="Ej: hola, cuánto sale la entrada de SABROSO?" aria-label="Mensaje de prueba"
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form.requestSubmit(); }} />
        <input className="input" value={borrador} onChange={(e) => setBorrador(e.target.value)} placeholder="Opcional: una indicación nueva para probar antes de guardarla" aria-label="Indicación en prueba" maxLength={400} />
        <button className="btn btn-primary" disabled={busy || !mensaje.trim()}>{busy ? "Pensando…" : "Probar"}</button>
      </form>
      {(busy || res) && (
        <ol className="probe-chat" aria-live="polite">
          <li className="msg msg-in"><p>{mensaje}</p></li>
          {busy && <li className="msg msg-bot is-typing"><p><span /><span /><span /></p></li>}
          {res?.burbujas?.map((b, i) => <li key={i} className="msg msg-bot"><span className="msg-who">Tixy</span><p>{b}</p></li>)}
          {res?.acciones?.map((a, i) => <li key={`a${i}`} className="msg msg-system">{a}</li>)}
        </ol>
      )}
    </section>
  );
}

function Historial({ data, accion }) {
  if (!data.historial.length) return null;
  return (
    <section className="panel-box" aria-labelledby="hist">
      <h2 id="hist" className="side-title">Historial</h2>
      <ol className="log">
        {data.historial.map((h, i) => (
          <li key={i} className={h.quitado ? "is-closed" : ""}>
            <time>{cuando(h.at)}</time>
            <span>
              {h.archivado ? `Archivó (terminó ${h.evento || "el evento"})` : h.quitado ? "Quitó" : "Aprendió"} {TIPO[h.tipo].toLowerCase()}: {String(h.texto || "").slice(0, 90)}{h.autor && !h.archivado ? ` · ${h.autor}` : ""}
              {h.archivado && h.quitado && <button className="msg-fix log-act" onClick={() => accion({ accion: "reactivar", tipo: h.tipo, id: h.id }, "Reactivado: vuelve a aplicarlo siempre")}>Reactivar</button>}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Entrenamiento() {
  const params = useSearchParams();
  const router = useRouter();
  const bot = params.get("bot") || "tixy";
  const { data, reload } = useLive(`entrenamiento?bot=${bot}`, 60000);
  const [toast, show] = useToast();

  const accion = async (body, ok) => {
    try {
      await api("entrenamiento", { method: "POST", body: { bot, ...body } });
      show(ok); reload(); return true;
    } catch (e) { show(e.message, "alert"); return false; }
  };
  const actual = data?.bots.find((b) => b.id === bot);

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Entrenamiento</h1>
          <p className="lede">Cada bot aprende por separado: lo que le enseñás a uno no lo ve otro. Lo que es de un evento puntual se archiva solo cuando el evento termina; el Gerente revisa la cartelera de TixPays todos los días.</p>
        </div>
      </header>

      <nav className="bot-tabs" aria-label="Bots">
        {(data?.bots || []).map((b) => (
          <button key={b.id} className={`bot-tab ${b.id === bot ? "is-on" : ""}`} aria-current={b.id === bot ? "page" : undefined}
            onClick={() => router.replace(`/panel/entrenamiento?bot=${b.id}`, { scroll: false })}>
            <b>{b.nombre}</b>
            <span>{b.sector}</span>
            <small>{b.total ? `${b.total} cosa${b.total > 1 ? "s" : ""} aprendida${b.total > 1 ? "s" : ""}` : "Sin entrenar"}</small>
          </button>
        ))}
      </nav>

      {data && data.bot === bot && (
        <div className="train-cols">
          <div className="train-main">
            <p className="train-who">Qué hace {actual?.nombre}: {actual?.que}.</p>
            <Indicaciones data={data} bot={bot} accion={accion} />
            <Correcciones data={data} accion={accion} />
            <Conocimiento data={data} accion={accion} />
          </div>
          <aside className="train-side">
            {data.puedeProbar && <Probador show={show} />}
            <Historial data={data} accion={accion} />
          </aside>
        </div>
      )}
      <Toast toast={toast} />
    </>
  );
}

export default function Page() {
  return <Suspense><Entrenamiento /></Suspense>;
}
