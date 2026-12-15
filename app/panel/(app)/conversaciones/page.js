"use client";
import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { api, useLive, cuando, fecha, Toast, useToast } from "../../client";

const FILTROS = [
  { id: "todas", label: "Todas" },
  { id: "casos", label: "Con caso" },
  { id: "pausadas", label: "En pausa" },
];

function Corregir({ m, anterior, convo, onDone }) {
  const [bien, setBien] = useState("");
  const [porque, setPorque] = useState("");
  const [busy, setBusy] = useState(false);
  const guardar = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api("entrenamiento", { method: "POST", body: { accion: "correccion", bot: "tixy", contexto: anterior ? `El cliente escribió: "${anterior}"` : "", mal: m.texto, bien, porque, ref: { conversacion: convo, at: m.at } } });
      onDone("Tixy aprendió la corrección");
    } catch (err) { onDone(err.message, "alert"); }
    setBusy(false);
  };
  return (
    <form className="fix" onSubmit={guardar}>
      <label className="label" htmlFor={`fix-${m.at}`}>¿Cómo tendría que haber respondido?</label>
      <textarea id={`fix-${m.at}`} rows={3} value={bien} onChange={(e) => setBien(e.target.value)} placeholder="Escribí la respuesta correcta, como la mandarías vos" autoFocus />
      <input className="input" value={porque} onChange={(e) => setPorque(e.target.value)} placeholder="Por qué (opcional): así lo aplica en casos parecidos" aria-label="Por qué" maxLength={400} />
      <div className="actions">
        <button className="btn btn-sm btn-primary" disabled={busy || !bien.trim()}>Enseñarle a Tixy</button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => onDone(null)}>Cancelar</button>
      </div>
    </form>
  );
}

function Mensaje({ m, anterior, convo, show }) {
  const [corrigiendo, setCorrigiendo] = useState(false);
  const equipo = m.rol === "assistant" && /^\(Equipo/.test(m.texto);
  const sistema = m.rol === "user" && /^\(.*automático.*\)$/i.test(m.texto);
  const texto = equipo ? m.texto.replace(/^\(Equipo[^)]*\)\s*/, "") : m.texto;
  const quien = equipo ? (m.texto.match(/^\(Equipo(?: · ([^)]+))?\)/)?.[1] || "Equipo") : m.rol === "assistant" ? "Tixy" : null;
  if (sistema) return <li className="msg msg-system">{texto}</li>;
  return (
    <li className={`msg ${m.rol === "user" ? "msg-in" : equipo ? "msg-team" : "msg-bot"}`}>
      {quien && <span className="msg-who">{quien}</span>}
      <p>{texto}</p>
      <time>{fecha(m.at, { weekday: undefined })}</time>
      {m.rol === "assistant" && !equipo && !corrigiendo && (
        <button className="msg-fix" onClick={() => setCorrigiendo(true)}>Corregir</button>
      )}
      {corrigiendo && (
        <Corregir m={m} anterior={anterior} convo={convo} onDone={(t, tone) => { setCorrigiendo(false); if (t) show(t, tone); }} />
      )}
    </li>
  );
}

function Detalle({ id, onBack, onChanged }) {
  const { data, error, reload } = useLive(id ? `conversacion?id=${encodeURIComponent(id)}` : null, 8000);
  const [texto, setTexto] = useState("");
  const [busy, setBusy] = useState(false);
  const [toast, show] = useToast();
  const end = useRef(null);

  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [data?.mensajes?.length]);

  if (!id) return <div className="chat-empty"><p>Elegí una conversación para ver qué respondió Tixy y contestar como equipo.</p></div>;
  if (error) return <p className="banner banner-alert">{error}</p>;
  if (!data) return <div className="chat-empty"><p>Cargando…</p></div>;

  const act = async (accion, extra = {}) => {
    setBusy(true);
    try {
      await api("conversacion", { method: "POST", body: { id, accion, ...extra } });
      if (accion === "responder") { setTexto(""); show("Mensaje enviado por Instagram. Tixy queda en pausa en este chat."); }
      else show(accion === "pausar" ? "Tixy no responde más en este chat" : "Tixy vuelve a responder en este chat");
      reload(); onChanged();
    } catch (e) { show(e.message, "alert"); }
    setBusy(false);
  };

  return (
    <div className="chat">
      <header className="chat-head">
        <button className="btn btn-ghost btn-sm only-mobile" onClick={onBack}>Volver</button>
        <div className="chat-title">
          <h2>@{data.usuario}</h2>
          <p>{data.pausada ? `Tixy en pausa${data.motivoPausa ? `: ${data.motivoPausa.toLowerCase()}` : ""}` : "Tixy responde este chat"}</p>
        </div>
        {data.pausada
          ? <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => act("reactivar")}>Que responda Tixy</button>
          : <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => act("pausar")}>Pausar a Tixy</button>}
      </header>
      {data.casos.length > 0 && (
        <div className="chat-cases">
          {data.casos.map((c) => <p key={c.id}><span className={`dot ${c.urgencia === "alta" ? "dot-alert" : "dot-pause"}`} />Caso abierto: {c.motivo}</p>)}
        </div>
      )}
      <ol className="msgs">
        {data.mensajes.map((m, i) => (
          <Mensaje key={i} m={m} convo={id} show={show}
            anterior={m.rol === "assistant" ? [...data.mensajes.slice(0, i)].reverse().find((x) => x.rol === "user")?.texto : null} />
        ))}
        <li ref={end} aria-hidden="true" />
      </ol>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); texto.trim() && act("responder", { texto }); }}>
        <label className="sr-only" htmlFor="respuesta">Responder como equipo</label>
        <textarea id="respuesta" rows={2} placeholder="Responder como equipo (sale por Instagram)" value={texto} onChange={(e) => setTexto(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form.requestSubmit(); }} />
        <button className="btn btn-primary" disabled={busy || !texto.trim()}>Enviar</button>
      </form>
      <Toast toast={toast} />
    </div>
  );
}

function Conversaciones() {
  const params = useSearchParams();
  const router = useRouter();
  const selected = params.get("id");
  const [filtro, setFiltro] = useState("todas");
  const [q, setQ] = useState("");
  const { data, reload } = useLive(`conversaciones?filtro=${filtro}&q=${encodeURIComponent(q)}`, 12000);
  const open = (id) => router.push(id ? `/panel/conversaciones?id=${encodeURIComponent(id)}` : "/panel/conversaciones");

  return (
    <div className={`inbox ${selected ? "has-selected" : ""}`}>
      <section className="inbox-list" aria-label="Conversaciones">
        <header className="inbox-head">
          <h1>Conversaciones</h1>
          <input type="search" placeholder="Buscar usuario" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar usuario" />
          <div className="chips" role="tablist">
            {FILTROS.map((f) => (
              <button key={f.id} role="tab" aria-selected={filtro === f.id} className={`chip ${filtro === f.id ? "is-on" : ""}`} onClick={() => setFiltro(f.id)}>{f.label}</button>
            ))}
          </div>
        </header>
        {data && !data.conversaciones.length && <p className="empty">No hay conversaciones con este filtro.</p>}
        <ul className="convos">
          {(data?.conversaciones || []).map((c) => (
            <li key={c.id}>
              <button className={`convo ${selected === c.id ? "is-on" : ""}`} onClick={() => open(c.id)}>
                <span className="avatar" aria-hidden="true">{c.usuario?.[0]?.toUpperCase()}</span>
                <span className="convo-main">
                  <b>@{c.usuario}</b>
                  <span>{c.ultimo ? `${c.ultimo.rol === "user" ? "" : "Tixy: "}${c.ultimo.texto}` : "Sin mensajes"}</span>
                </span>
                <span className="convo-meta">
                  <time>{cuando(c.at)}</time>
                  {c.caso && <span className="tag tag-alert">Caso</span>}
                  {!c.caso && c.pausada && <span className="tag tag-pause">Pausa</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      <section className="inbox-detail">
        <Detalle id={selected} onBack={() => open(null)} onChanged={reload} />
      </section>
    </div>
  );
}

export default function Page() {
  return <Suspense fallback={null}><Conversaciones /></Suspense>;
}
