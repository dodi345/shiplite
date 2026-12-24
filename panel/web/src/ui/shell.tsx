import { type ReactNode, useEffect, useRef } from "react";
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
import { SpaceSwitcher } from "./space-switcher";
import { ThemeButton } from "./theme";

// Kerangka semua halaman: sidebar di layar lebar; bilah atas dan bilah menu bawah di bawah 860 px.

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
/** Icon of a menu entry; a member's settings are only their account. */
export const menuIcon = ({ to, group }: Pick<MenuItem, "to" | "group">) =>
  to === "/settings" && group === "own" ? IconAccount : (ICONS[to] ?? IconSettings);

type Entry = Pick<MenuItem, "to" | "label"> & { Icon: typeof IconApps };
const MORE: Entry = { to: "/more", label: "Lainnya", Icon: IconSettings };

const BAR = 4;
/** Not in the bar: Aktivitas, which shows the open alerts, must keep its place there. */
const NOT_IN_BAR = "/databases";
/** Entries of the bar on a phone; the others are on the Lainnya page. Without a space: all of them if they fit. */
export function splitMenu(items: MenuItem[]): { bar: MenuItem[]; more: MenuItem[] } {
  const main = items.filter(({ group, to }) => group === "main" && to !== NOT_IN_BAR);
  const bar =
    main.length > 0 ? main.slice(0, BAR) : items.length <= BAR ? items : items.slice(0, 1);
  return { bar, more: items.filter((item) => !bar.includes(item)) };
}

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
  const items = menuFor(session);
  const { bar, more } = splitMenu(items);
  const pages = items.filter(({ group }) => group === "main");
  const others = items.filter(({ group }) => group !== "main");
  const heading = session.role === "manager" ? "Server" : "Lainnya";
  const mark = (entry: Entry, active: boolean) => (
    <MenuLink key={entry.to} entry={entry} active={active} alerts={alerts} />
  );
  const link = (item: MenuItem) => mark({ ...item, Icon: menuIcon(item) }, item.to === section);

  return (
    <div className="shell">
      <aside className="side">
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
      </aside>
      <div>
        <header className="top">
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
      <nav className="tabbar" aria-label="Menu utama">
        {bar.map(link)}
        {more.length > 0 &&
          mark(MORE, section === MORE.to || more.some(({ to }) => to === section))}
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
