import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, NavLink, Route, Routes, useLocation } from "react-router";
import { api, type Session } from "./api";
import { appStatus, useNow } from "./components";
import {
  IconAudit,
  IconBell,
  IconCheck,
  IconClose,
  IconLogout,
  IconMenu,
  IconMoon,
  IconOverview,
  IconRefresh,
  IconServer,
  IconSun,
  IconWarning,
} from "./icons";
import { OverviewProvider, useOverview } from "./overview";
import { AlertsPage } from "./pages/Alerts";
import { AppDetailPage } from "./pages/AppDetail";
import { AuditPage } from "./pages/Audit";
import { DashboardPage } from "./pages/Dashboard";
import { LoginPage } from "./pages/Login";
import { applyStoredTheme, effectiveTheme, setTheme, type Theme } from "./theme";
import { ToastProvider } from "./toast";
import "./styles.css";

applyStoredTheme();

function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);

  const load = useCallback(() => {
    api<Session>("GET", "/api/session")
      .then(setSession)
      .catch(() => setSession(null));
  }, []);
  useEffect(load, [load]);

  if (session === undefined) return <p className="page-state">Memuat…</p>;
  if (session === null) return <LoginPage onLogin={setSession} />;

  const logout = async () => {
    await api("POST", "/api/logout", {}).catch(() => {});
    setSession(null);
  };

  return (
    <OverviewProvider>
      <Shell session={session} onLogout={logout} />
    </OverviewProvider>
  );
}

function Shell({ session, onLogout }: { session: Session; onLogout: () => void }) {
  const [navOpen, setNavOpen] = useState(false);
  const location = useLocation();

  // Tutup menu (layar kecil) saat pindah halaman atau menekan Escape.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dijalankan ulang tiap pindah halaman
  useEffect(() => setNavOpen(false), [location.pathname]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);

  return (
    <div className={navOpen ? "shell nav-open" : "shell"}>
      <Sidebar session={session} onLogout={onLogout} onClose={() => setNavOpen(false)} />
      <button
        type="button"
        className="backdrop"
        aria-label="Tutup menu"
        tabIndex={-1}
        onClick={() => setNavOpen(false)}
      />
      <div className="main">
        <Topbar onMenu={() => setNavOpen(true)} />
        <main className="content">
          <Routes>
            <Route path="/" element={<DashboardPage />} />
            <Route path="/apps/:name" element={<AppDetailPage />} />
            <Route path="/alerts" element={<AlertsPage />} />
            <Route path="/audit" element={<AuditPage />} />
            <Route path="*" element={<p className="page-state">Halaman tidak ditemukan.</p>} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

function Sidebar({
  session,
  onLogout,
  onClose,
}: {
  session: Session;
  onLogout: () => void;
  onClose: () => void;
}) {
  const { data } = useOverview();
  const openAlerts = data?.openAlerts.length ?? 0;

  return (
    <aside className="sidebar" aria-label="Navigasi utama">
      <div className="sidebar-top">
        <Link to="/" className="brand">
          <span className="brand-mark">
            <IconServer />
          </span>
          <span className="brand-text">
            <span className="brand-name">Panel server</span>
            <span className="brand-sub">{data?.server.hostname ?? " "}</span>
          </span>
        </Link>
        <button
          type="button"
          className="icon-btn close-btn"
          aria-label="Tutup menu"
          onClick={onClose}
        >
          <IconClose />
        </button>
      </div>

      <nav className="nav">
        <div className="nav-section">
          <NavLink to="/" end className="nav-link">
            <IconOverview />
            <span className="nav-name">Ringkasan</span>
          </NavLink>
          <NavLink to="/alerts" className="nav-link">
            <IconBell />
            <span className="nav-name">Peringatan</span>
            {openAlerts > 0 && (
              <span className="nav-count">
                {openAlerts}
                <span className="sr-only"> aktif</span>
              </span>
            )}
          </NavLink>
          <NavLink to="/audit" className="nav-link">
            <IconAudit />
            <span className="nav-name">Audit</span>
          </NavLink>
        </div>

        <div className="nav-section">
          <div className="nav-label">Aplikasi</div>
          {!data && <p className="nav-empty">Memuat…</p>}
          {data?.apps.length === 0 && <p className="nav-empty">Belum ada app.</p>}
          {data?.apps.map((app) => {
            const status = appStatus(app);
            return (
              <NavLink
                key={app.name}
                to={`/apps/${app.name}`}
                className="nav-link"
                title={status.label}
              >
                {status.tone === "ok" || status.tone === "neutral" ? (
                  <span className={status.tone === "ok" ? "dot ok" : "dot"} aria-hidden="true" />
                ) : (
                  <IconWarning className={`status-icon ${status.tone}`} />
                )}
                <span className="nav-name">{app.name}</span>
                <span className="sr-only">: {status.label}</span>
              </NavLink>
            );
          })}
        </div>
      </nav>

      <div className="sidebar-footer">
        <span className="avatar" aria-hidden="true">
          {session.username.slice(0, 1)}
        </span>
        <span className="user">
          <span className="user-name">{session.username}</span>
          <span className="user-sub">{session.cfEmail ?? "admin"}</span>
        </span>
        <ThemeToggle />
        <button
          type="button"
          className="icon-btn"
          aria-label="Keluar"
          title="Keluar"
          onClick={onLogout}
        >
          <IconLogout />
        </button>
      </div>
    </aside>
  );
}

function ThemeToggle() {
  const [theme, setCurrent] = useState<Theme>(() => effectiveTheme());
  const next: Theme = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      className="icon-btn"
      aria-label={next === "light" ? "Pakai tema terang" : "Pakai tema gelap"}
      title={next === "light" ? "Tema terang" : "Tema gelap"}
      onClick={() => {
        setTheme(next);
        setCurrent(next);
      }}
    >
      {theme === "dark" ? <IconSun /> : <IconMoon />}
    </button>
  );
}

const PAGE_TITLES: Record<string, string> = {
  "/": "Ringkasan",
  "/alerts": "Peringatan",
  "/audit": "Audit",
};

function Topbar({ onMenu }: { onMenu: () => void }) {
  const { data, error, loading, updatedAt, reload } = useOverview();
  const { pathname } = useLocation();
  const now = useNow(5_000);
  const appName = /^\/apps\/([^/]+)$/.exec(pathname)?.[1];
  const openAlerts = data?.openAlerts.length ?? 0;
  const seconds = updatedAt === null ? null : Math.max(0, Math.round((now - updatedAt) / 1000));

  return (
    <header className="topbar">
      <button type="button" className="icon-btn menu-btn" aria-label="Buka menu" onClick={onMenu}>
        <IconMenu />
      </button>
      <nav className="crumbs" aria-label="Lokasi">
        {appName ? (
          <>
            <Link to="/">Aplikasi</Link>
            <span className="sep" aria-hidden="true">
              /
            </span>
            <h1>{decodeURIComponent(appName)}</h1>
          </>
        ) : (
          <h1>{PAGE_TITLES[pathname] ?? "Panel server"}</h1>
        )}
      </nav>
      <div className="topbar-right">
        {data &&
          (openAlerts === 0 ? (
            <span className="pill ok">
              <IconCheck />
              Normal
            </span>
          ) : (
            <Link to="/alerts" className="pill bad" aria-label={`${openAlerts} peringatan aktif`}>
              <IconWarning />
              {openAlerts}
              <span className="hide-sm"> peringatan aktif</span>
            </Link>
          ))}
        <span className="updated" aria-live="off">
          {error
            ? "Gagal memperbarui"
            : seconds === null
              ? "Memuat…"
              : seconds < 5
                ? "Baru diperbarui"
                : `Diperbarui ${seconds < 60 ? `${seconds} dtk` : `${Math.floor(seconds / 60)} mnt`} lalu`}
        </span>
        <button
          type="button"
          className="icon-btn"
          aria-label="Muat ulang data"
          title="Muat ulang"
          onClick={reload}
        >
          <IconRefresh className={loading ? "spin" : undefined} />
        </button>
      </div>
    </header>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <BrowserRouter>
        <ToastProvider>
          <App />
        </ToastProvider>
      </BrowserRouter>
    </StrictMode>,
  );
}
