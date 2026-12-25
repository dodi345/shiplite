import type { Alert, AppInfo } from "../../api";
import { isService, sentence } from "../../format";
import type { Status } from "../../ui/controls";

/** The latest deployment failed, on the server or before it at GitHub. */
const deploymentFailed = ({ failure, lastDeploy }: AppInfo) =>
  Boolean(failure) || lastDeploy?.result === "failed";

/** What a failed deployment means for visitors, in the words of the state of the app. */
export function visitorsText(app: AppInfo, served: boolean): string {
  if (!app.current) return "Aplikasi belum memiliki versi yang berjalan.";
  if (served) return "Versi sebelumnya tetap melayani pengunjung.";
  switch (appStatus(app).label) {
    case "Sedang dimulai":
      return "Versi sebelumnya sedang dimulai.";
    case "Tidak merespons":
      return "Versi sebelumnya juga sedang tidak merespons.";
    case "Tidak dapat diakses":
      return "Versi sebelumnya juga sedang tidak dapat diakses.";
    case "Tidak dipantau":
      return "Versi sebelumnya tidak dipantau.";
    default:
      return "Aplikasi juga sedang tidak berjalan.";
  }
}

const healthy = (status: number) => status >= 200 && status < 400;

/**
 * Keadaan satu aplikasi. Yang sedang terjadi lebih penting daripada hasil deployment terakhir. In a `frozen` space every app
 * is stopped on purpose, also a static site.
 */
export function appStatus(app: AppInfo, frozen = false): { status: Status; label: string } {
  if (frozen) return { status: "off", label: "Dibekukan" };
  const deployFailed = deploymentFailed(app);
  if (!app.current)
    return deployFailed
      ? { status: "bad", label: "Deployment gagal" }
      : { status: "off", label: "Menunggu deployment" };
  if (app.type === "static") {
    if (app.lastCheck?.up === false) return { status: "bad", label: "Tidak dapat diakses" };
  } else {
    if (!isService(app) || !app.unit) return { status: "off", label: "Tidak dipantau" };
    if (app.unit.active === "activating" || app.unit.active === "reloading")
      return { status: "warn", label: "Sedang dimulai" };
    if (app.unit.active !== "active") return { status: "bad", label: "Tidak berjalan" };
    if (app.healthCheck && !healthy(app.healthCheck.status))
      return { status: "bad", label: "Tidak merespons" };
  }
  return deployFailed
    ? { status: "warn", label: "Deployment gagal" }
    : { status: "ok", label: "Berjalan" };
}

/** Melayani pengunjung saat ini, termasuk yang deployment terakhirnya gagal. */
export function isRunning(app: AppInfo, frozen = false): boolean {
  const { label } = appStatus(app, frozen);
  return label === "Berjalan" || (label === "Deployment gagal" && app.current !== null);
}

/** Pencadangan terakhir dari semua aplikasi; satu yang gagal berarti gagal. */
export function backupResult(apps: AppInfo[]): { label: string; at: string | null } {
  if (apps.every((app) => !app.backup)) return { label: "Belum diatur", at: null };
  const enabled = apps.flatMap(({ backup }) => (backup?.enabled ? [backup] : []));
  if (enabled.length === 0) return { label: "Belum ada data", at: null };
  const failed = enabled.filter(({ ok }) => ok === false);
  const newest = (failed.length > 0 ? failed : enabled)
    .flatMap(({ lastAt }) => (lastAt === null ? [] : [lastAt]))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  if (newest === undefined) return { label: "Belum pernah", at: null };
  return { label: failed.length > 0 ? "Gagal" : "Berhasil", at: newest };
}

export type HomeAlert = {
  id: string;
  status: Status;
  title: string;
  text: string | null;
  to: string;
  action: string;
};

/** Halaman tempat satu peringatan monitor dapat diperiksa; kuncinya dari panel/src/monitor/monitor.ts. */
function alertTarget(key: string): { to: string; action: string } {
  const [kind, name] = key.split(":");
  if (name && kind === "app") return { to: `/apps/${name}`, action: "Lihat aplikasi" };
  if (name && kind === "backup") return { to: `/backups/${name}`, action: "Lihat cadangan" };
  if (name && kind === "db-backup")
    return { to: `/databases/${name}/backups`, action: "Lihat cadangan" };
  if (name && (kind === "db-connections" || kind === "db-unreachable"))
    return { to: `/databases/${name}`, action: "Lihat database" };
  if (kind === "db-service") return { to: "/databases", action: "Lihat database" };
  if (kind === "cert") return { to: "/domains", action: "Lihat domain" };
  if (key === "ram" || key === "disk") return { to: "/server", action: "Lihat server" };
  return { to: "/activity", action: "Lihat detail" };
}

const sentences = (...texts: (string | undefined)[]) =>
  texts
    .filter((text) => text !== undefined)
    .map(sentence)
    .join(" ");

type Finding = HomeAlert & {
  app: string | undefined;
  /** Why, in a few words; only for a failed deployment that was explained. */
  cause?: string | undefined;
};

/** Aplikasi yang dimaksud satu peringatan monitor; sertifikat dicari dari domainnya. */
function alertApp(key: string, apps: AppInfo[]): string | undefined {
  const [kind, name = ""] = key.split(":");
  if (kind === "app" || kind === "backup") return name;
  return kind === "cert" ? apps.find(({ domains }) => domains.includes(name))?.name : undefined;
}

/**
 * Yang perlu diperhatikan sekarang: aplikasi yang tidak merespons, peringatan kritis lain, deployment yang gagal, lalu
 * sisanya. Satu baris per aplikasi: yang terpenting menjadi judul dan tujuannya, yang lain disebut di bawahnya.
 */
export function homeAlerts(data: { apps: AppInfo[]; openAlerts: Alert[] }): HomeAlert[] {
  const monitor = (matches: (alert: Alert) => boolean): Finding[] =>
    data.openAlerts.filter(matches).map(({ id, key, level, title, detail }) => ({
      id: `alert-${id}`,
      app: alertApp(key, data.apps),
      status: level === "critical" ? "bad" : "warn",
      title,
      text: detail,
      ...alertTarget(key),
    }));
  const deployments = data.apps.filter(deploymentFailed).map(
    (app): Finding => ({
      id: `deploy-${app.name}`,
      app: app.name,
      status: "bad",
      title: `Deployment ${app.name} gagal`,
      cause: app.failure?.title,
      text: sentences(app.failure?.title, visitorsText(app, isRunning(app))),
      to: `/apps/${app.name}/deployments`,
      action: "Lihat penyebab",
    }),
  );
  const critical = ({ level }: Alert) => level === "critical";
  const down = (alert: Alert) => critical(alert) && alert.key.startsWith("app:");
  const all = [
    ...monitor(down),
    ...monitor((alert) => critical(alert) && !down(alert)),
    ...deployments,
    ...monitor((alert) => !critical(alert)),
  ];
  return all
    .filter(({ app }, index) => !app || all.findIndex((other) => other.app === app) === index)
    .map(({ app, cause: _, ...first }) => {
      const others = all.filter((other) => app && other.app === app && other.id !== first.id);
      if (others.length === 0) return first;
      return {
        ...first,
        text: others.map(({ title, cause }) => sentences(title, cause)).join(" "),
      };
    });
}
