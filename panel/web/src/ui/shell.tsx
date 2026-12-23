import { type ReactNode, useEffect, useRef } from "react";
import { Link, useLocation, useNavigationType } from "react-router";
import type { Session } from "../api";
import {
  IconActivity,
  IconApps,
  IconBackup,
  IconConnections,
  IconDomain,
  IconGuide,
  IconLogout,
  IconRuntime,
  IconServer,
  IconSettings,
} from "../icons";
import { connectionTab } from "../lib/connection-tabs";
import { useOverview } from "../overview";
import { Notice } from "./controls";
import { ThemeButton } from "./theme";

// Kerangka semua halaman: sidebar di layar lebar; bilah atas dan bilah menu bawah di bawah 860 px.

type Entry = { to: string; label: string; Icon: typeof IconApps };
const MAIN: Entry[] = [
  { to: "/", label: "Aplikasi", Icon: IconApps },
  { to: "/domains", label: "Domain", Icon: IconDomain },
  { to: "/backups", label: "Cadangan", Icon: IconBackup },
  { to: "/activity", label: "Aktivitas", Icon: IconActivity },
];
/** Bagian Server; di HP ada di halaman Lainnya. */
export const SERVER: (Entry & { text: string })[] = [
  {
    to: "/server",
    label: "Kondisi server",
    Icon: IconServer,
    text: "RAM, disk, dan pemeriksaan",
  },
  { to: "/runtimes", label: "Runtime", Icon: IconRuntime, text: "Node, PHP, dan Python" },
  {
    to: "/connections",
    label: "Sambungan",
    Icon: IconConnections,
    text: "GitHub, Cloudflare, penyimpanan, dan notifikasi",
  },
  {
    to: "/settings",
    label: "Pengaturan",
    Icon: IconSettings,
    text: "Akun, akses panel, ringkasan harian, dan pengguna",
  },
  { to: "/guide", label: "Panduan", Icon: IconGuide, text: "Cara menggunakan panel ini" },
];
const MORE: Entry = { to: "/more", label: "Lainnya", Icon: IconSettings };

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

export function Shell({
  session,
  onLogout,
  children,
}: {
  session: Session;
  onLogout: () => void;
  children: ReactNode;
}) {
  const { pathname } = useLocation();
  const main = useMainFocus(pathname);
  const section = sectionOf(pathname);
  const { data, error, loading, updatedAt, reload } = useOverview();
  /** Satu permintaan yang gagal belum perlu diberitahukan; yang berikutnya 15 detik kemudian. */
  const stale = error !== null && (updatedAt === null || Date.now() - updatedAt > STALE_MS);
  const alerts = data?.openAlerts.length ?? 0;
  const link = (entry: Entry, active = entry.to === section) => (
    <MenuLink key={entry.to} entry={entry} active={active} alerts={alerts} />
  );

  return (
    <div className="shell">
      <aside className="side">
        <Link to="/" className="brand">
          <img src="/icon.svg" alt="" />
          Shiplite
        </Link>
        <nav aria-label="Menu utama">{MAIN.map((entry) => link(entry))}</nav>
        <h2>Server</h2>
        <nav aria-label="Server">{SERVER.map((entry) => link(entry))}</nav>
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
      </aside>
      <div>
        <header className="top">
          <Link to="/" className="brand">
            <img src="/icon.svg" alt="" />
            Shiplite
          </Link>
          <ThemeButton />
        </header>
        <main ref={main} tabIndex={-1}>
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
      <nav className="tabbar" aria-label="Menu utama">
        {MAIN.map((entry) => link(entry))}
        {link(MORE, section === MORE.to || SERVER.some(({ to }) => to === section))}
      </nav>
    </div>
  );
}

function MenuLink({ entry, active, alerts }: { entry: Entry; active: boolean; alerts: number }) {
  const { to, label, Icon } = entry;
  return (
    <Link to={to} aria-current={active ? "page" : undefined}>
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
