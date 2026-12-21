export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = value;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function duration(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} hari ${h} jam`;
  if (h > 0) return `${h} jam ${m} mnt`;
  return `${m} mnt`;
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return "-";
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "baru saja";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} mnt lalu`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} jam lalu`;
  return `${Math.floor(seconds / 86400)} hari lalu`;
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  return new Date(iso).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });
}

/** "300M" → byte. */
export function limitBytes(limit: string | null): number | null {
  const match = limit ? /^(\d+(?:\.\d+)?)([MG])$/.exec(limit) : null;
  if (!match) return null;
  return Number(match[1]) * (match[2] === "G" ? 1024 ** 3 : 1024 ** 2);
}

export function commitUrl(ref: { sha: string; repository?: string } | null): string | null {
  return ref?.repository ? `https://github.com/${ref.repository}/commit/${ref.sha}` : null;
}

export const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

/** App yang jalan sebagai service (restart, env, log, RAM), bukan situs statis. */
export const isService = (app: { type: string | null }) =>
  app.type === "node" || app.type === "python";

/** Label jenis app: "Node · port 4300", "Python · port 4700", "Situs statis". */
export function appKind(app: { type: string | null; port: number | null }): string {
  if (app.type === "node") return `Node · port ${app.port}`;
  if (app.type === "python") return `Python · port ${app.port}`;
  if (app.type === "static") return "Situs statis";
  return "Belum deploy";
}

/** Dibulatkan ke bawah, supaya gangguan sekecil apa pun tidak tampil sebagai 100%. */
export function uptimeText(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined) return "-";
  if (fraction >= 1) return "100%";
  return `${(Math.floor(fraction * 1000) / 10).toFixed(1)}%`;
}

export function durationBetween(fromIso: string, toIso: string): string {
  const minutes = Math.max(1, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  if (minutes < 60) return `${minutes} mnt`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} jam ${minutes % 60} mnt` : `${hours} jam`;
  return `${Math.floor(hours / 24)} hari`;
}
