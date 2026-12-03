"use client";
// Utilidades del lado del navegador para el panel.
import { useCallback, useEffect, useRef, useState } from "react";

export async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api/panel/${path}`, {
    method,
    headers: { "content-type": "application/json", "x-tixy-panel": "1" },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (res.status === 401 && !path.startsWith("login") && !path.startsWith("setup")) {
    window.location.href = "/panel/login";
    return new Promise(() => {});
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "No se pudo completar la acción");
  return data;
}

/** Trae datos y los refresca cada `every` ms mientras la pestaña está visible. */
export function useLive(path, every = 15000) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const pathRef = useRef(path);
  pathRef.current = path;

  const load = useCallback(async () => {
    if (!pathRef.current) return;
    try {
      setData(await api(pathRef.current));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    load();
    if (!every) return;
    const t = setInterval(() => document.visibilityState === "visible" && load(), every);
    return () => clearInterval(t);
  }, [path, every, load]);

  return { data, error, reload: load, setData };
}

const TZ = "America/Argentina/Buenos_Aires";

export function cuando(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff >= 0 && diff < 60) return "recién";
  if (diff >= 0 && diff < 3600) return `hace ${Math.floor(diff / 60)} min`;
  if (diff >= 0 && diff < 6 * 3600) return `hace ${Math.floor(diff / 3600)} h`;
  return d.toLocaleString("es-AR", { timeZone: TZ, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

export function fecha(iso, opts = {}) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("es-AR", { timeZone: TZ, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...opts });
}

export const ESTADOS = {
  activo: { label: "Funcionando", tone: "ok" },
  pausado: { label: "En pausa", tone: "pause" },
  apagado: { label: "Apagado", tone: "off" },
  alerta: { label: "Revisar", tone: "alert" },
  prueba: { label: "En prueba", tone: "pause" },
  pendiente: { label: "Sin instalar", tone: "off" },
  error: { label: "Error", tone: "alert" },
};

export function Toast({ toast }) {
  if (!toast) return null;
  return <div className={`toast toast-${toast.tone || "ok"}`} role="status">{toast.text}</div>;
}

export function useToast() {
  const [toast, setToast] = useState(null);
  const show = useCallback((text, tone = "ok") => {
    setToast({ text, tone });
    setTimeout(() => setToast(null), 3200);
  }, []);
  return [toast, show];
}
