"use client";
import { useEffect, useState } from "react";
import { api } from "../../client";

export default function Login() {
  const [form, setForm] = useState({ usuario: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api("setup").then((d) => d.necesitaSetup && (window.location.href = "/panel/instalar")).catch(() => {});
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api("login", { method: "POST", body: form });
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
          <h1>Sala de control</h1>
          <p className="muted">Entrá con tu usuario del equipo TixPays.</p>
          <label className="field">
            <span>Usuario</span>
            <input autoComplete="username" autoCapitalize="none" value={form.usuario} onChange={(e) => setForm({ ...form, usuario: e.target.value })} required />
          </label>
          <label className="field">
            <span>Contraseña</span>
            <input type="password" autoComplete="current-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn btn-primary btn-block" disabled={busy}>{busy ? "Entrando…" : "Entrar"}</button>
        </div>
      </form>
    </div>
  );
}
