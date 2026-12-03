"use client";
import { useEffect, useState } from "react";
import { api, useLive, cuando, Toast, useToast } from "../../client";

function NuevoUsuario({ onDone, show }) {
  const [f, setF] = useState({ nombre: "", usuario: "", password: "", rol: "operador" });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    try {
      await api("equipo", { method: "POST", body: { accion: "crear", ...f } });
      show(`${f.nombre} ya puede entrar`); setF({ nombre: "", usuario: "", password: "", rol: "operador" }); onDone();
    } catch (err) { show(err.message, "alert"); }
  };
  return (
    <form className="grid-form" onSubmit={submit}>
      <label className="field"><span>Nombre</span><input value={f.nombre} onChange={set("nombre")} required /></label>
      <label className="field"><span>Usuario</span><input autoCapitalize="none" value={f.usuario} onChange={set("usuario")} required /></label>
      <label className="field"><span>Contraseña inicial</span><input type="text" minLength={8} value={f.password} onChange={set("password")} required /></label>
      <label className="field"><span>Permisos</span>
        <select value={f.rol} onChange={set("rol")}>
          <option value="operador">Operador: atiende chats, casos y canal</option>
          <option value="admin">Administrador: además maneja el equipo</option>
        </select>
      </label>
      <button className="btn btn-primary">Sumar al equipo</button>
    </form>
  );
}

function CambiarPassword({ show }) {
  const [f, setF] = useState({ actual: "", nueva: "" });
  const submit = async (e) => {
    e.preventDefault();
    try { await api("password", { method: "POST", body: f }); setF({ actual: "", nueva: "" }); show("Contraseña actualizada"); }
    catch (err) { show(err.message, "alert"); }
  };
  return (
    <form className="grid-form" onSubmit={submit}>
      <label className="field"><span>Contraseña actual</span><input type="password" autoComplete="current-password" value={f.actual} onChange={(e) => setF({ ...f, actual: e.target.value })} required /></label>
      <label className="field"><span>Nueva contraseña</span><input type="password" autoComplete="new-password" minLength={8} value={f.nueva} onChange={(e) => setF({ ...f, nueva: e.target.value })} required /></label>
      <button className="btn btn-ghost">Cambiar mi contraseña</button>
    </form>
  );
}

export default function Equipo() {
  const { data, reload } = useLive("equipo", 0);
  const { data: act } = useLive("actividad", 30000);
  const [me, setMe] = useState(null);
  const [toast, show] = useToast();
  useEffect(() => { api("me").then((d) => setMe(d.user)).catch(() => {}); }, []);

  const toggle = async (u) => {
    try {
      await api("equipo", { method: "POST", body: { accion: u.activo ? "desactivar" : "activar", id: u.id } });
      show(u.activo ? `${u.nombre} ya no puede entrar` : `${u.nombre} puede volver a entrar`); reload();
    } catch (err) { show(err.message, "alert"); }
  };
  const reset = async (u) => {
    const pw = prompt(`Nueva contraseña para ${u.nombre} (al menos 8 caracteres)`);
    if (!pw) return;
    try { await api("equipo", { method: "POST", body: { accion: "password", id: u.id, password: pw } }); show("Contraseña cambiada"); }
    catch (err) { show(err.message, "alert"); }
  };

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Equipo</h1>
          <p className="lede">Quién puede entrar al panel y todo lo que hizo cada uno.</p>
        </div>
      </header>

      {me?.rol === "admin" && (
        <div className="two-col">
          <section className="panel-box">
            <header className="box-head"><h2>Personas con acceso</h2></header>
            <ul className="rows">
              {(data?.usuarios || []).map((u) => (
                <li key={u.id} className={`row ${u.activo ? "" : "is-off"}`}>
                  <span className="avatar" aria-hidden="true">{u.nombre?.[0]?.toUpperCase()}</span>
                  <span className="row-main"><b>{u.nombre}</b><span>{u.usuario} · {u.rol === "admin" ? "Administrador" : "Operador"} · {u.ultimoIngreso ? `entró ${cuando(u.ultimoIngreso)}` : "nunca entró"}</span></span>
                  {u.id !== me.id && <>
                    <button className="btn btn-sm btn-ghost" onClick={() => reset(u)}>Contraseña</button>
                    <button className="btn btn-sm btn-ghost" onClick={() => toggle(u)}>{u.activo ? "Quitar acceso" : "Dar acceso"}</button>
                  </>}
                </li>
              ))}
            </ul>
          </section>
          <section className="panel-box">
            <header className="box-head"><h2>Sumar a alguien</h2></header>
            <NuevoUsuario onDone={reload} show={show} />
          </section>
        </div>
      )}

      <section className="panel-box">
        <header className="box-head"><h2>Mi cuenta</h2></header>
        <CambiarPassword show={show} />
      </section>

      <section className="panel-box">
        <header className="box-head"><h2>Historial</h2></header>
        {act && !act.actividad.length && <p className="empty">Todavía no hay movimientos.</p>}
        <ul className="feed">
          {(act?.actividad || []).map((a, i) => (
            <li key={i}>
              <span className="avatar avatar-sm" aria-hidden="true">{a.nombre?.[0]}</span>
              <span><b>{a.nombre}</b> {a.accion.charAt(0).toLowerCase() + a.accion.slice(1)}{a.detalle ? <em>“{a.detalle}”</em> : null}</span>
              <time>{cuando(a.at)}</time>
            </li>
          ))}
        </ul>
      </section>
      <Toast toast={toast} />
    </>
  );
}
