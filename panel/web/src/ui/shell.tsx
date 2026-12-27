import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigationType } from "react-router";
import {
  IconAccount,
  IconActivity,
  IconApps,
  IconBackup,
  IconConnections,
  IconDatabase,
  IconDomain,
  IconGuide,
  IconLogout,
  IconMenu,
  IconRuntime,
  IconServer,
  IconSettings,
  IconSpaces,
  IconUsage,
} from "../icons";
import { connectionTab } from "../lib/connection-tabs";
import { type MenuItem, menuFor } from "../lib/space";
import { useOverview } from "../overview";
import { useSession } from "../session";
import { Notice } from "./controls";
import { Drawer } from "./drawer";
import { SpaceSwitcher } from "./space-switcher";
import { ThemeButton } from "./theme";

// Kerangka semua halaman: sidebar di layar lebar; di bawah 860 px bilah atas dengan tombol yang membuka sidebar itu.

const ICONS: Record<string, typeof IconApps> = {
  "/": IconApps,
  "/domains": IconDomain,
  "/databases": IconDatabase,
  "/backups": IconBackup,
  "/activity": IconActivity,
  "/connections": IconConnections,
  "/usage": IconUsage,
  "/spaces": IconSpaces,
  "/server": IconServer,
  "/runtimes": IconRuntime,
  "/settings": IconSettings,
  "/guide": IconGuide,
};
const STALE_MS = 25_000;

/** Active menu for an address: /apps/toko/env → "/", /connections/storage → "/connections". */
function sectionOf(pathname: string): string {
  const first = pathname.split("/")[1] ?? "";
  if (first === "github") return "/connections";
  return first === "apps" ? "/" : `/${first}`;
}

/** Halaman tanpa bagiannya: berpindah tab bukan berpindah halaman. */
function pageOf(pathname: string): string {
  const [, first, second] = pathname.split("/");
  if (first === "connections" && connectionTab(second) !== null) return "/connections";
  return first === "activity" || first === "settings" ? `/${first}` : `/${first}/${second ?? ""}`;
}

export function Shell({ onLogout, children }: { onLogout: () => void; children: ReactNode }) {
  const { session, space } = useSession();
  const { pathname } = useLocation();
  const main = useMainFocus(pathname);
  const section = sectionOf(pathname);
  const { data, error, loading, updatedAt, reload } = useOverview();
  /** Satu permintaan yang gagal belum perlu diberitahukan; yang berikutnya 15 detik kemudian. */
  const stale = error !== null && (updatedAt === null || Date.now() - updatedAt > STALE_MS);
  const alerts = data?.openAlerts.length ?? 0;
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const side = { section, alerts, onLogout };

  return (
    <div className="shell">
      <aside className="side">
        <Side {...side} />
      </aside>
      <div>
        <header className="top">
          <button
            type="button"
            className="btn icon"
            aria-label={alerts > 0 ? `Buka menu, ${alerts} peringatan aktif` : "Buka menu"}
            aria-haspopup="dialog"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(true)}
          >
            <IconMenu />
            {alerts > 0 && <i aria-hidden="true" />}
          </button>
          {/* Beside the switcher only the logo is shown. */}
          <Link to="/" className="brand" aria-label="Shiplite">
            <img src="/icon.svg" alt="" />
            <span>Shiplite</span>
          </Link>
          <SpaceSwitcher />
          <ThemeButton />
        </header>
        <main ref={main} tabIndex={-1}>
          {space?.frozen && (
            <Notice
              status="warn"
              title={`Ruang ${space.name} dibekukan`}
              action={
                session.role === "manager" && (
                  <Link className="btn sm" to={`/spaces/${space.id}`}>
                    Buka ruang
                  </Link>
                )
              }
            >
              Aplikasinya berhenti dan deployment ditolak. Data tetap tersimpan.
              {session.role === "member" && " Hubungi pengelola server untuk mencairkannya."}
            </Notice>
          )}
          {session.doorWarning && <Notice status="warn">{session.doorWarning}</Notice>}
          {session.notice && (
            <Notice
              status="off"
              action={
                <Link className="btn sm" to="/connections/notifications">
                  Atur notifikasi
                </Link>
              }
            >
              {session.notice}
            </Notice>
          )}
          {stale && (
            <Notice
              status="warn"
              title="Gagal memperbarui data"
              action={
                <button type="button" className="btn sm" disabled={loading} onClick={reload}>
                  Coba lagi
                </button>
              }
            >
              {error}
            </Notice>
          )}
          {children}
        </main>
      </div>
      {menuOpen && (
        <Drawer onClose={closeMenu}>
          <Side {...side} />
        </Drawer>
      )}
    </div>
  );
}

/** What is in the sidebar, also when a phone shows it as a drawer. */
function Side({
  section,
  alerts,
  onLogout,
}: {
  section: string;
  alerts: number;
  onLogout: () => void;
}) {
  const { session } = useSession();
  const items = menuFor(session);
  const pages = items.filter(({ group }) => group === "main");
  const others = items.filter(({ group }) => group !== "main");
  const heading = session.role === "manager" ? "Server" : "Lainnya";
  const link = ({ to, label, group }: MenuItem) => {
    const Icon = to === "/settings" && group === "own" ? IconAccount : (ICONS[to] ?? IconSettings);
    return (
      <Link key={to} to={to} aria-current={to === section ? "page" : undefined}>
        <Icon />
        {label}
        {to === "/activity" && alerts > 0 && (
          <b>
            {alerts}
            <span className="sr-only"> peringatan aktif</span>
          </b>
        )}
      </Link>
    );
  };
  return (
    <>
      <Link to="/" className="brand">
        <img src="/icon.svg" alt="" />
        Shiplite
      </Link>
      <SpaceSwitcher />
      {pages.length > 0 && <nav aria-label="Menu utama">{pages.map(link)}</nav>}
      <h2>{heading}</h2>
      <nav aria-label={heading}>{others.map(link)}</nav>
      <div className="who">
        <Link to="/settings/account" title="Akun">
          <span className="face" aria-hidden="true">
            {session.username.slice(0, 1).toUpperCase()}
          </span>
          <strong className="cut">{session.username}</strong>
        </Link>
        <ThemeButton />
        <button
          type="button"
          className="btn icon"
          aria-label="Keluar"
          title="Keluar"
          onClick={onLogout}
        >
          <IconLogout />
        </button>
      </div>
    </>
  );
}

/** Pindah halaman: gulir ke atas dan fokus ke isi, seperti memuat halaman baru. */
function useMainFocus(pathname: string) {
  const main = useRef<HTMLElement>(null);
  const page = pageOf(pathname);
  const shown = useRef(page);
  const type = useNavigationType();
  useEffect(() => {
    if (shown.current === page) return;
    shown.current = page;
    main.current?.focus({ preventScroll: true });
    // Tombol Kembali: peramban sendiri yang mengembalikan posisi gulir.
    if (type !== "POP") window.scrollTo(0, 0);
  }, [page, type]);
  return main;
}
