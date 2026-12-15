"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "../client";

const NAV = [
  { href: "/panel", label: "Inicio", icon: "M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" },
  { href: "/panel/gerente", label: "Gerente", icon: "M9 11l2 2 4-4M12 3l7 3v5c0 4.5-3 8.3-7 9.5C8 19.3 5 15.5 5 11V6l7-3z" },
  { href: "/panel/conversaciones", label: "Conversaciones", corto: "Chats", icon: "M4 5h16v11H8l-4 4z" },
  { href: "/panel/casos", label: "Casos", icon: "M12 3 2 20h20zM12 10v4m0 3v.01" },
  { href: "/panel/canal", label: "Canal", icon: "M3 10v4h3l5 4V6L6 10zm13-2a5 5 0 0 1 0 8m2-11a9 9 0 0 1 0 14" },
  { href: "/panel/ideas", label: "Ideas", icon: "M9 18h6m-5 3h4M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3" },
  { href: "/panel/seguimiento", label: "Seguimiento", icon: "M4 6h16M4 12h10M4 18h6m7-3 2 2 4-4" },
  { href: "/panel/entrenamiento", label: "Entrenamiento", icon: "M2 9l10-5 10 5-10 5zm4 2v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5M22 9v6" },
  { href: "/panel/tareas", label: "Tareas de Claude", icon: "M12 7v5l3 3M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18" },
  { href: "/panel/equipo", label: "Equipo", icon: "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8m-7 10a7 7 0 0 1 14 0m1-10a3 3 0 1 0 0-6m2 16a6 6 0 0 0-3-5" },
];

const MOBILE = ["/panel", "/panel/gerente", "/panel/conversaciones", "/panel/casos"];

function Icon({ d }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export default function Shell({ children }) {
  const path = usePathname();
  const [me, setMe] = useState(null);
  const [casos, setCasos] = useState(0);
  const [menu, setMenu] = useState(false);

  useEffect(() => {
    api("me").then((d) => setMe(d.user)).catch(() => {});
    const load = () => api("casos").then((d) => setCasos(d.casos.length)).catch(() => {});
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => setMenu(false), [path]);

  const active = (href) => (href === "/panel" ? path === "/panel" : path.startsWith(href));
  const logout = async () => {
    await api("logout", { method: "POST" }).catch(() => {});
    window.location.href = "/panel/login";
  };

  return (
    <div className="shell">
      <aside className={`side ${menu ? "side-open" : ""}`}>
        <Link href="/panel" className="brand" aria-label="Inicio del panel">
          <span className="brand-mark" aria-hidden="true">T</span>
          <span className="brand-name">TixPays<small>Sala de control</small></span>
        </Link>
        <nav className="nav" aria-label="Secciones">
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className={`nav-item ${active(n.href) ? "is-active" : ""}`} aria-current={active(n.href) ? "page" : undefined}>
              <Icon d={n.icon} />
              <span>{n.label}</span>
              {n.href === "/panel/casos" && casos > 0 && <b className="nav-badge" aria-label={`${casos} abiertos`}>{casos}</b>}
            </Link>
          ))}
        </nav>
        <div className="side-foot">
          {me && (
            <div className="me">
              <span className="avatar" aria-hidden="true">{me.nombre?.[0]?.toUpperCase()}</span>
              <span className="me-text">{me.nombre}<small>{me.rol === "admin" ? "Administrador" : "Operador"}</small></span>
            </div>
          )}
          <button className="btn btn-ghost btn-sm" onClick={logout}>Cerrar sesión</button>
        </div>
      </aside>

      {menu && <button className="scrim" aria-label="Cerrar menú" onClick={() => setMenu(false)} />}

      <main className="main" id="contenido">{children}</main>

      <nav className="tabbar" aria-label="Secciones principales">
        {NAV.filter((n) => MOBILE.includes(n.href)).map((n) => (
          <Link key={n.href} href={n.href} className={`tab ${active(n.href) ? "is-active" : ""}`}>
            <Icon d={n.icon} />
            <span>{n.corto || n.label}</span>
            {n.href === "/panel/casos" && casos > 0 && <b className="tab-badge">{casos}</b>}
          </Link>
        ))}
        <button className="tab" onClick={() => setMenu(true)} aria-expanded={menu}>
          <Icon d="M4 7h16M4 12h16M4 17h16" />
          <span>Más</span>
        </button>
      </nav>
    </div>
  );
}
