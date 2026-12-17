"use client";
import { useEffect, useState } from "react";
import { api, useLive, cuando, Toast, useToast } from "../../client";

const PASOS = [
  { id: "datos", label: "Eventos y métricas" },
  { id: "ideas", label: "Ideas y guiones" },
  { id: "pieza", label: "Pieza" },
];
const EN_CURSO = ["datos", "ideas", "pieza"];
const EJEMPLOS = [
  "Un reel para el próximo evento",
  "Algo para que productoras del interior se animen a usar TixPays",
  "Cómo comprar consumiciones desde el celu",
];

// Achica la imagen en el navegador antes de subirla (las referencias no necesitan más de 1600 px).
const prepararImagen = async (file, logo) => {
  const bmp = await createImageBitmap(file);
  const max = logo ? 1000 : 1600;
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  const mime = logo ? "image/png" : "image/jpeg";
  const blob = await new Promise((r) => c.toBlob(r, mime, 0.88));
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { mime, data: btoa(bin) };
};

function Referencias({ data, show, reload }) {
  const [subiendo, setSubiendo] = useState(0);
  const [esLogo, setEsLogo] = useState(false);
  const refs = data?.referencias || [];
  const max = data?.maxReferencias || 12;
  const lleno = refs.length >= max;

  const subir = async (e) => {
    const files = [...(e.target.files || [])].slice(0, max - refs.length);
    e.target.value = "";
    if (!files.length) return;
    setSubiendo(files.length);
    let ok = 0;
    for (const [i, f] of files.entries()) {
      try {
        const img = await prepararImagen(f, esLogo && i === 0);
        await api("referencias", { method: "POST", body: { accion: "subir", nombre: f.name.replace(/\.[^.]+$/, ""), logo: esLogo && i === 0, ...img } });
        ok++;
      } catch (err) { show(err.message, "alert"); }
      setSubiendo(files.length - i - 1);
    }
    setEsLogo(false);
    if (ok) show(ok === 1 ? "Referencia subida" : `${ok} referencias subidas`);
    reload();
  };
  const accion = async (body, msg) => {
    try { await api("referencias", { method: "POST", body }); if (msg) show(msg); reload(); }
    catch (err) { show(err.message, "alert"); }
  };

  return (
    <section className="panel-box refs">
      <div className="box-head">
        <div>
          <h2>Referencias de estilo</h2>
          <p className="muted small">Flyers o piezas que les gusten como inspiración de diseño (no van en la pieza: marcan el estilo). Las fotos de artistas y los logos van en Material gráfico.</p>
        </div>
        <span className="muted small">{refs.length} de {max}</span>
      </div>
      {data && !data.imagenes && (
        <p className="banner banner-warn">Para generar las piezas falta conectar Higgsfield. Las ideas y los guiones funcionan igual.</p>
      )}
      <ul className="ref-grid">
        {refs.map((r) => (
          <li key={r.id} className={`ref ${r.logo ? "is-logo" : ""}`}>
            <div className="ref-img">
              <img src={`/api/panel/referencia?id=${r.id}`} alt={r.nombre} loading="lazy" />
              {r.logo && <span className="ref-badge">Logo</span>}
            </div>
            <input
              className="ref-note"
              defaultValue={r.nota}
              placeholder="Qué tomar de esta"
              aria-label={`Qué tomar de ${r.nombre}`}
              maxLength={160}
              onBlur={(e) => e.target.value !== r.nota && accion({ accion: "nota", id: r.id, nota: e.target.value }, "Nota guardada")}
            />
            <div className="ref-actions">
              <button className="btn btn-sm btn-ghost" onClick={() => accion({ accion: "logo", id: r.id, logo: !r.logo }, r.logo ? "Ya no es el logo" : "Marcada como logo")}>
                {r.logo ? "Quitar logo" : "Es el logo"}
              </button>
              <button className="btn btn-sm btn-ghost" onClick={() => accion({ accion: "borrar", id: r.id }, "Referencia borrada")} aria-label={`Borrar ${r.nombre}`}>Borrar</button>
            </div>
          </li>
        ))}
        {!lleno && (
          <li className="ref ref-add">
            <label className={`ref-drop ${subiendo ? "is-busy" : ""}`}>
              <input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={subir} disabled={Boolean(subiendo)} className="sr-only" />
              <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
              <span>{subiendo ? `Subiendo ${subiendo}…` : "Subir imágenes"}</span>
              <small>JPG, PNG o WEBP</small>
            </label>
            <label className="ref-check">
              <input type="checkbox" checked={esLogo} onChange={(e) => setEsLogo(e.target.checked)} /> La primera es el logo
            </label>
          </li>
        )}
      </ul>
    </section>
  );
}

// Quitar el fondo en el navegador (MODNet, licencia Apache 2.0). El modelo se baja una sola vez (~25 MB).
const TRANSFORMERS = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3";
let modnet = null;
const cargarModnet = async () => {
  if (modnet) return modnet;
  const t = await import(/* webpackIgnore: true */ TRANSFORMERS);
  const [model, processor] = await Promise.all([
    t.AutoModel.from_pretrained("Xenova/modnet", { dtype: "fp32" }),
    t.AutoProcessor.from_pretrained("Xenova/modnet"),
  ]);
  modnet = { t, model, processor };
  return modnet;
};

/** Devuelve la imagen recortada (PNG con transparencia), achicada a 1600 px como máximo. */
const quitarFondo = async (blob) => {
  const { t, model, processor } = await cargarModnet();
  const image = await t.RawImage.fromBlob(blob);
  const { pixel_values } = await processor(image);
  const { output } = await model({ input: pixel_values });
  const mask = await t.RawImage.fromTensor(output[0].mul(255).to("uint8")).resize(image.width, image.height);
  const bmp = await createImageBitmap(blob);
  const full = document.createElement("canvas");
  full.width = image.width; full.height = image.height;
  const ctx = full.getContext("2d");
  ctx.drawImage(bmp, 0, 0, image.width, image.height);
  const px = ctx.getImageData(0, 0, image.width, image.height);
  for (let i = 0; i < mask.data.length; i++) px.data[i * 4 + 3] = mask.data[i];
  ctx.putImageData(px, 0, 0);
  const k = Math.min(1, 1600 / Math.max(image.width, image.height));
  const c = document.createElement("canvas");
  c.width = Math.round(image.width * k); c.height = Math.round(image.height * k);
  c.getContext("2d").drawImage(full, 0, 0, c.width, c.height);
  const out = await new Promise((r) => c.toBlob(r, "image/png"));
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { mime: "image/png", data: btoa(bin) };
};

const TIPOS_MAT = { foto: "Foto", logo: "Logo", flyer: "Flyer oficial", otro: "Otro" };
const PLURAL = { foto: "Fotos", logo: "Logos", flyer: "Flyers oficiales", otro: "Otros" };

function Carpeta({ c, abierta, onToggle, accion, show }) {
  const [recortando, setRecortando] = useState(null);
  const recortar = async (m) => {
    setRecortando(m.id);
    try {
      show("Quitando el fondo… la primera vez tarda un poco más");
      const blob = await (await fetch(`/api/panel/materialimg?id=${m.id}`)).blob();
      const img = await quitarFondo(blob);
      await accion({ accion: "reemplazar", id: m.id, ...img }, "Listo: foto sin fondo");
    } catch (e) { show(`No pude quitar el fondo: ${e.message}`, "alert"); }
    setRecortando(null);
  };
  return (
    <li className={`folder ${abierta ? "is-open" : ""}`}>
      <button className="folder-head" onClick={onToggle} aria-expanded={abierta}>
        <span className="folder-thumbs" aria-hidden="true">
          {c.items.slice(0, 3).map((m) => <img key={m.id} src={`/api/panel/materialimg?id=${m.id}`} alt="" loading="lazy" />)}
        </span>
        <span className="folder-info">
          <b>{c.nombre}</b>
          <small>{Object.entries(c.tipos).map(([t, n]) => `${n} ${(n > 1 ? PLURAL[t] : TIPOS_MAT[t]).toLowerCase()}`).join(" · ")}</small>
        </span>
        <svg className="chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {abierta && (
        <ul className="ref-grid folder-grid">
          {c.items.map((m) => (
            <li key={m.id} className={`ref ${m.tipo === "logo" ? "is-logo" : ""}`}>
              <div className="ref-img">
                <img src={`/api/panel/materialimg?id=${m.id}&v=${m.v || 0}`} alt={m.nombre || TIPOS_MAT[m.tipo]} loading="lazy" />
                <span className="ref-badge">{TIPOS_MAT[m.tipo]}{m.recorte ? " · sin fondo" : ""}</span>
              </div>
              <select className="ref-note" value={m.tipo} aria-label="Tipo" onChange={(e) => accion({ accion: "editar", id: m.id, tipo: e.target.value }, "Tipo actualizado")}>
                {Object.entries(TIPOS_MAT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              <input className="ref-note" defaultValue={m.nota} placeholder="Nota (ej: sin fondo, versión blanca)" maxLength={160} aria-label="Nota"
                onBlur={(e) => e.target.value !== m.nota && accion({ accion: "editar", id: m.id, nota: e.target.value }, "Nota guardada")} />
              <div className="ref-actions">
                {m.tipo === "foto" && !m.recorte && (
                  <button className="btn btn-sm btn-ghost" disabled={recortando === m.id} onClick={() => recortar(m)}>
                    {recortando === m.id ? "Recortando…" : "Quitar fondo"}
                  </button>
                )}
                <button className="btn btn-sm btn-ghost" onClick={() => accion({ accion: "borrar", id: m.id }, "Imagen borrada")}>Borrar</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Material({ show }) {
  const { data, reload } = useLive("material", 60000);
  const [abierta, setAbierta] = useState(null);
  const [f, setF] = useState({ carpeta: "", tipo: "foto", nota: "", sinFondo: true });
  const [subiendo, setSubiendo] = useState(0);
  const accion = async (body, ok) => {
    try { await api("material", { method: "POST", body }); if (ok) show(ok); reload(); return true; }
    catch (e) { show(e.message, "alert"); return false; }
  };
  const subir = async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = "";
    if (!files.length) return;
    if (!f.carpeta.trim()) { show("Primero escribí a qué carpeta va", "alert"); return; }
    setSubiendo(files.length);
    let ok = 0;
    for (const [i, file] of files.entries()) {
      try {
        let img;
        if (f.tipo === "foto" && f.sinFondo) {
          try { img = await quitarFondo(file); }
          catch (err) { show(`No pude quitar el fondo de ${file.name}; la subo con fondo.`, "alert"); }
        }
        img ||= await prepararImagen(file, f.tipo === "logo");
        await api("material", { method: "POST", body: { accion: "subir", carpeta: f.carpeta, tipo: f.tipo, nota: f.nota, nombre: file.name, ...img } });
        ok++;
      } catch (err) { show(err.message, "alert"); }
      setSubiendo(files.length - i - 1);
    }
    if (ok) { show(ok === 1 ? "Imagen guardada" : `${ok} imágenes guardadas`); setAbierta(f.carpeta.toLowerCase()); }
    reload();
  };
  const carpetas = data?.carpetas || [];
  return (
    <section className="panel-box refs">
      <div className="box-head">
        <div>
          <h2>Material gráfico</h2>
          <p className="muted small">Lo real que va en las piezas, tal cual: fotos de artistas (mejor sin fondo, se recortan solas al subirlas), logos y flyers oficiales, en una carpeta por artista, productora o evento. Si a una pieza le falta algo, el Creativo lo pide en vez de inventarlo. El logo de TixPays va en la carpeta “{data?.marca || "TixPays"}”.</p>
        </div>
      </div>
      <div className="mat-upload">
        <label className="field">Carpeta
          <input className="input" list="carpetas" value={f.carpeta} onChange={(e) => setF({ ...f, carpeta: e.target.value })} placeholder="Ej: SABROSO, La Fábrica Disco, TixPays" maxLength={80} />
          <datalist id="carpetas">{carpetas.map((c) => <option key={c.id} value={c.nombre} />)}</datalist>
        </label>
        <label className="field">Qué es
          <select value={f.tipo} onChange={(e) => setF({ ...f, tipo: e.target.value })}>
            {Object.entries(TIPOS_MAT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="field">Nota (opcional)
          <input className="input" value={f.nota} onChange={(e) => setF({ ...f, nota: e.target.value })} placeholder="Ej: sin fondo" maxLength={160} />
        </label>
        {f.tipo === "foto" && (
          <label className="ref-check mat-check">
            <input type="checkbox" checked={f.sinFondo} onChange={(e) => setF({ ...f, sinFondo: e.target.checked })} /> Quitarle el fondo (para recortar al artista)
          </label>
        )}
        <label className={`btn btn-primary mat-btn ${subiendo ? "is-busy" : ""}`}>
          <input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={subir} disabled={Boolean(subiendo)} className="sr-only" />
          {subiendo ? `${f.tipo === "foto" && f.sinFondo ? "Recortando y subiendo" : "Subiendo"} ${subiendo}…` : "Subir imágenes"}
        </label>
      </div>
      {data && !carpetas.length && <p className="empty small">Todavía no hay material. Empezá por la carpeta “TixPays” con los logos de la marca.</p>}
      <ul className="folders">
        {carpetas.map((c) => (
          <Carpeta key={c.id} c={c} abierta={abierta === c.id || abierta === c.nombre.toLowerCase()} onToggle={() => setAbierta(abierta === c.id ? null : c.id)} accion={accion} show={show} />
        ))}
      </ul>
      <p className="muted small">También podés mandárselas al Creativo por Telegram, en su tema, con la carpeta en el texto: “SABROSO · foto”.</p>
    </section>
  );
}

const piezaUrl = (p, idx, extra = "") => `/api/panel/pieza?id=${p.id}&idea=${idx}&v=${p.version}${extra}`;

function Progreso({ p }) {
  const actual = PASOS.findIndex((s) => s.id === p.estado);
  return (
    <li className="idea-job is-running" aria-live="polite">
      <div className="job-line">
        <b>{p.tema || "Ideas libres"}</b>
        <span className="muted small">{p.autor ? `${p.autor} · ` : ""}{cuando(p.at)}</span>
      </div>
      <ol className="steps" aria-label="Avance">
        {PASOS.map((s, i) => (
          <li key={s.id} className={i < actual ? "is-done" : i === actual ? "is-now" : ""}>
            <span className="step-lamp" aria-hidden="true" />
            <span>{s.label}</span>
          </li>
        ))}
      </ol>
      <p className="muted small">Tarda entre 1 y 2 minutos. Podés seguir usando el panel.</p>
    </li>
  );
}

function Copiar({ texto, show, children = "Copiar" }) {
  return (
    <button className="btn btn-sm btn-ghost" onClick={async () => { await navigator.clipboard.writeText(texto); show("Copiado"); }}>
      {children}
    </button>
  );
}

function Pieza({ p, idx, idea, show, reload }) {
  const lista = p.piezas.includes(idx);
  const faltan = !lista && p.faltaMaterial?.[idx];
  const fallo = !faltan && idx === 0 && !lista && p.errorPieza;
  const haciendo = p.piezasEnCurso.includes(idx);
  const [cambios, setCambios] = useState("");
  const [abierto, setAbierto] = useState(false);
  const [busy, setBusy] = useState(false);

  const pedir = async () => {
    setBusy(true);
    try {
      await api("ideas", { method: "POST", body: { accion: "pieza", id: p.id, idea: idx, cambios: abierto ? cambios : "" } });
      setAbierto(false); setCambios(""); show(lista ? "Generando otra versión" : "Generando la pieza"); reload();
    } catch (e) { show(e.message, "alert"); }
    setBusy(false);
  };

  return (
    <figure className="pieza">
      <div className={`pieza-frame ${haciendo ? "is-loading" : ""} ${!lista && !haciendo ? "is-empty" : ""}`}>
        {haciendo && <span className="pieza-msg">Generando…<small>Tarda cerca de un minuto</small></span>}
        {!haciendo && lista && <img src={piezaUrl(p, idx)} alt={`Pieza para: ${idea.titulo}`} loading="lazy" width="1080" height="1350" />}
        {!haciendo && !lista && faltan && (
          <div className="pieza-msg pieza-faltan">
            <b>Falta material</b>
            <ul>{faltan.map((x) => <li key={x}>{x}</li>)}</ul>
            <small>Subilo en Material gráfico (o mandáselo al Creativo por Telegram) y después:</small>
            <button className="btn btn-sm btn-primary" onClick={pedir} disabled={busy}>Ya lo subí, generar</button>
          </div>
        )}
        {!haciendo && !lista && !faltan && (
          <button className="pieza-msg pieza-cta" onClick={pedir} disabled={busy}>
            {fallo && <small className="pieza-err">{fallo}</small>}
            <span>{fallo ? "Reintentar pieza" : "Generar pieza"}</span>
            <small>1080 × 1350, con tu material real</small>
          </button>
        )}
      </div>
      {lista && !haciendo && (
        <figcaption className="pieza-actions">
          {abierto ? (
            <>
              <input className="input" value={cambios} onChange={(e) => setCambios(e.target.value)} placeholder="Ej: más grande la fecha, más oscura" aria-label="Cambios para la pieza" autoFocus />
              <div className="actions">
                <button className="btn btn-sm btn-primary" disabled={busy || !cambios.trim()} onClick={pedir}>Generar con cambios</button>
                <button className="btn btn-sm btn-ghost" onClick={() => setAbierto(false)}>Cancelar</button>
              </div>
            </>
          ) : (
            <div className="actions">
              <a className="btn btn-sm btn-primary" href={piezaUrl(p, idx, "&descargar=1")}>Descargar</a>
              <button className="btn btn-sm btn-ghost" onClick={() => setAbierto(true)}>Otra versión</button>
            </div>
          )}
        </figcaption>
      )}
    </figure>
  );
}

function Idea({ p, idea, idx, show, reload }) {
  const caption = `${idea.caption}${idea.hashtags.length ? `\n\n${idea.hashtags.join(" ")}` : ""}`;
  return (
    <article className="idea">
      <Pieza p={p} idx={idx} idea={idea} show={show} reload={reload} />
      <div className="idea-body">
        <header className="idea-head">
          <div className="idea-tags">
            <span className="tag tag-format">{idea.formato}</span>
            <span className={`tag ${idea.linea === "Productoras" ? "tag-prod" : "tag-pub"}`}>{idea.linea}</span>
            {idea.evento && <span className="tag">{idea.evento}</span>}
          </div>
          <h3>{idea.titulo}</h3>
          <p className="muted">{idea.objetivo}{idea.cuando ? ` Publicar: ${idea.cuando}.` : ""}</p>
        </header>

        {idea.ganchos.length > 0 && (
          <section className="idea-sec">
            <h4>Ganchos para los primeros 2 segundos</h4>
            <ul className="hooks">{idea.ganchos.map((g) => <li key={g}>{g}</li>)}</ul>
          </section>
        )}

        {idea.guion.length > 0 && (
          <section className="idea-sec">
            <h4>Guion</h4>
            <ol className="takes">
              {idea.guion.map((g, i) => (
                <li key={i}>
                  <span className="take-n" aria-hidden="true">{i + 1}</span>
                  <div><p>{g.toma}</p>{g.texto && <p className="take-text">“{g.texto}”</p>}</div>
                </li>
              ))}
            </ol>
          </section>
        )}

        {idea.slides.length > 0 && (
          <section className="idea-sec">
            <h4>Slides</h4>
            <ol className="takes">
              {idea.slides.map((s, i) => (
                <li key={i}><span className="take-n" aria-hidden="true">{i + 1}</span><div><p>{s}</p></div></li>
              ))}
            </ol>
          </section>
        )}

        <section className="idea-sec caption-box">
          <div className="caption-head">
            <h4>Caption</h4>
            <Copiar texto={caption} show={show}>Copiar caption</Copiar>
          </div>
          <p className="caption-text">{idea.caption}</p>
          {idea.hashtags.length > 0 && <p className="hashtags">{idea.hashtags.join(" ")}</p>}
        </section>

        {idea.porque && <p className="why"><b>Por qué puede funcionar:</b> {idea.porque}</p>}
      </div>
    </article>
  );
}

function Pedido({ p, abierto, onToggle, show, reload }) {
  if (EN_CURSO.includes(p.estado)) return <Progreso p={p} />;
  return (
    <li className={`idea-job ${abierto ? "is-open" : ""}`}>
      <button className="job-line job-toggle" onClick={onToggle} aria-expanded={abierto}>
        <b>{p.tema || "Ideas libres"}</b>
        <span className="muted small">
          {p.origen === "telegram" ? "Telegram" : p.autor} · {cuando(p.at)}
          {p.estado === "lista" ? ` · ${p.ideas.length} ideas` : ""}
        </span>
        <svg className="chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {abierto && p.estado === "error" && <p className="banner banner-alert">{p.error}</p>}
      {abierto && p.estado === "lista" && (
        <div className="job-body">
          {p.resumen && <p className="job-summary">{p.resumen}</p>}
          {p.ideas.map((idea, i) => <Idea key={i} p={p} idea={idea} idx={i} show={show} reload={reload} />)}
        </div>
      )}
    </li>
  );
}

export default function Ideas() {
  const [rapido, setRapido] = useState(false);
  const { data, reload } = useLive("ideas", rapido ? 4000 : 30000);
  const [tema, setTema] = useState("");
  const [eventoId, setEventoId] = useState("");
  const [cantidad, setCantidad] = useState(3);
  const [busy, setBusy] = useState(false);
  const [abiertos, setAbiertos] = useState({});
  const [toast, show] = useToast();

  const pedidos = data?.pedidos || [];
  const trabajando = pedidos.some((p) => EN_CURSO.includes(p.estado) || p.piezasEnCurso.length);
  useEffect(() => { if (data) setRapido(trabajando); }, [data, trabajando]);
  const primeroListo = pedidos.find((p) => p.estado === "lista")?.id;
  const isOpen = (p) => abiertos[p.id] ?? p.id === primeroListo;

  const pedir = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api("ideas", { method: "POST", body: { accion: "generar", tema, eventoId, cantidad } });
      setTema(""); show("El Creativo ya está trabajando"); setRapido(true); reload();
    } catch (err) { show(err.message, "alert"); }
    setBusy(false);
  };

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Ideas de contenido</h1>
          <p className="lede">El Creativo mira los eventos y lo que viene funcionando en @tixpays, y arma ideas con gancho, guion y caption. La pieza la genera Higgsfield siguiendo sus referencias. También se las podés pedir por Telegram.</p>
        </div>
      </header>

      <form className="panel-box ask" onSubmit={pedir}>
        <label htmlFor="tema" className="label">¿Qué necesitás?</label>
        <textarea id="tema" rows={2} maxLength={400} value={tema} onChange={(e) => setTema(e.target.value)} placeholder="Contale qué buscás, o dejalo vacío y que elija el Creativo" />
        <div className="chips">
          {EJEMPLOS.map((ej) => <button type="button" key={ej} className="chip" onClick={() => setTema(ej)}>{ej}</button>)}
        </div>
        <div className="ask-row">
          <label className="field">
            Evento
            <select value={eventoId} onChange={(e) => setEventoId(e.target.value)}>
              <option value="">Que elija el Creativo</option>
              {(data?.eventos || []).map((ev) => <option key={ev.id} value={ev.id}>{ev.nombre}</option>)}
            </select>
          </label>
          <fieldset className="field count">
            <legend>Cantidad</legend>
            <div className="seg">
              {[1, 2, 3, 4, 5].map((n) => (
                <button type="button" key={n} className={cantidad === n ? "is-on" : ""} aria-pressed={cantidad === n} onClick={() => setCantidad(n)}>{n}</button>
              ))}
            </div>
          </fieldset>
          <button className="btn btn-primary ask-btn" disabled={busy}>{busy ? "Pidiendo…" : "Pedir ideas"}</button>
        </div>
      </form>

      <Material show={show} />
      <Referencias data={data} show={show} reload={reload} />

      <section>
        <h2 className="section-title">Pedidos</h2>
        {data && !pedidos.length && <p className="empty">Todavía no pediste ideas. Arrancá con el formulario de arriba.</p>}
        <ul className="idea-jobs">
          {pedidos.map((p) => (
            <Pedido key={p.id} p={p} abierto={isOpen(p)} onToggle={() => setAbiertos((a) => ({ ...a, [p.id]: !isOpen(p) }))} show={show} reload={reload} />
          ))}
        </ul>
      </section>
      <Toast toast={toast} />
    </>
  );
}
