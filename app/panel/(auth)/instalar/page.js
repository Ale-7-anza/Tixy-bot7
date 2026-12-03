"use client";
import { useState } from "react";
import { api } from "../../client";

export default function Instalar() {
  const [form, setForm] = useState({ token: "", nombre: "", usuario: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("setup", { method: "POST", body: form });
      window.location.href = "/panel";
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="gate">
      <form className="gate-card" onSubmit={submit}>
        <div className="gate-stub" aria-hidden="true"><span>T</span></div>
        <div className="gate-body">
          <h1>Primer ingreso</h1>
          <p className="muted">Creá tu usuario de administrador. Después sumás al resto del equipo desde Equipo.</p>
          <label className="field">
            <span>Clave de instalación</span>
            <input type="password" value={form.token} onChange={set("token")} required />
            <small>Es el POLL_TOKEN que cargaste en Vercel.</small>
          </label>
          <label className="field"><span>Tu nombre</span><input value={form.nombre} onChange={set("nombre")} required /></label>
          <label className="field"><span>Usuario</span><input autoCapitalize="none" autoComplete="username" value={form.usuario} onChange={set("usuario")} required /></label>
          <label className="field">
            <span>Contraseña</span>
            <input type="password" autoComplete="new-password" minLength={8} value={form.password} onChange={set("password")} required />
            <small>Al menos 8 caracteres.</small>
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn btn-primary btn-block" disabled={busy}>{busy ? "Creando…" : "Crear y entrar"}</button>
        </div>
      </form>
    </div>
  );
}
