"use client";
import Link from "next/link";
import { useState } from "react";
import { api, useLive, cuando, Toast, useToast } from "../../client";

export default function Casos() {
  const [ver, setVer] = useState("abiertos");
  const { data, reload } = useLive(`casos?ver=${ver}`, 15000);
  const [toast, show] = useToast();

  const act = async (c, accion) => {
    try {
      await api("caso", { method: "POST", body: { id: c.id, accion } });
      show(accion === "resolver" ? `Caso de @${c.usuario} resuelto` : "Caso reabierto");
      reload();
    } catch (e) { show(e.message, "alert"); }
  };

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Casos</h1>
          <p className="lede">Lo que Tixy no puede resolver solo: entradas ya utilizadas, pagos, reclamos y productoras.</p>
        </div>
        <div className="chips">
          <button className={`chip ${ver === "abiertos" ? "is-on" : ""}`} onClick={() => setVer("abiertos")}>Abiertos</button>
          <button className={`chip ${ver === "resueltos" ? "is-on" : ""}`} onClick={() => setVer("resueltos")}>Resueltos</button>
        </div>
      </header>
      {data && !data.casos.length && <p className="empty empty-big">{ver === "abiertos" ? "No hay casos abiertos. Buen momento para un mate." : "Todavía no hay casos resueltos."}</p>}
      <ul className="cases">
        {(data?.casos || []).map((c) => (
          <li key={c.id} className={`case ${c.urgencia === "alta" ? "case-urgent" : ""}`}>
            <div className="case-main">
              <div className="case-top">
                <b>@{c.usuario}</b>
                {c.urgencia === "alta" && <span className="tag tag-alert">Urgente</span>}
                <time>{cuando(c.at)}</time>
              </div>
              <p className="case-motivo">{c.motivo}</p>
              {c.ultimoMensaje && <blockquote>{c.ultimoMensaje}</blockquote>}
              {c.resuelto && <p className="muted small">Resuelto {c.resueltoPor ? `por ${c.resueltoPor} ` : ""}{cuando(c.resueltoAt)}</p>}
            </div>
            <div className="case-actions">
              <Link className="btn btn-sm btn-ghost" href={`/panel/conversaciones?id=${encodeURIComponent(c.conversacion)}`}>Abrir chat</Link>
              {c.resuelto
                ? <button className="btn btn-sm btn-ghost" onClick={() => act(c, "reabrir")}>Reabrir</button>
                : <button className="btn btn-sm btn-primary" onClick={() => act(c, "resolver")}>Marcar resuelto</button>}
            </div>
          </li>
        ))}
      </ul>
      <Toast toast={toast} />
    </>
  );
}
