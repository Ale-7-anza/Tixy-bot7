"use client";
import { useLive, fecha } from "../../client";

export default function Tareas() {
  const { data } = useLive("tareas", 60000);
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Tareas de Claude</h1>
          <p className="lede">Corren solas en los servidores de Anthropic y te avisan en la app de Claude. Para ver sus resultados o cambiarlas, entrá a Claude, en la sección de tareas programadas.</p>
        </div>
        <a className="btn btn-ghost" href="https://claude.ai" target="_blank" rel="noreferrer">Abrir Claude</a>
      </header>
      <ul className="tasks">
        {(data?.tareas || []).map((t) => (
          <li key={t.id} className="task">
            <div>
              <h2>{t.nombre}</h2>
              <p>{t.que}</p>
            </div>
            <dl>
              <div><dt>Cuándo</dt><dd>{t.cuando}</dd></div>
              <div><dt>Próxima</dt><dd>{fecha(t.proxima)}</dd></div>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}
