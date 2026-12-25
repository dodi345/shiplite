export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = value;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1).replace(".", ",")} ${units[i]}`;
}

export function duration(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} hari ${h} jam`;
  if (h > 0) return `${h} jam ${m} menit`;
  return `${m} menit`;
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return "-";
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "baru saja";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} menit yang lalu`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} jam yang lalu`;
  return `${Math.floor(seconds / 86400)} hari yang lalu`;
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
  app.type === "node" || app.type === "python" || app.type === "php" || app.type === "binary";

const LANGUAGES: Record<string, string> = {
  node: "Node",
  python: "Python",
  php: "PHP",
  binary: "Program",
  static: "Situs statis",
};

/** Languages of the type "binary"; the engine sends them beside the type. */
const PROGRAMS: Record<string, string> = {
  go: "Go",
  rust: "Rust",
  bun: "Bun",
  other: "Program lain",
};

/** Bahasa dan versinya: "PHP 8.6", "Node 24", "Program", "Situs statis". */
export function langLabel(app: {
  type: string | null;
  language?: string | null;
  runtime?: { lang: string; version: string | null } | null;
}): string {
  const program = app.type === "binary" ? PROGRAMS[app.language ?? ""] : undefined;
  const name = program ?? LANGUAGES[app.type ?? ""];
  if (name === undefined) return "Belum diketahui";
  return isService(app) && app.runtime?.version ? `${name} ${app.runtime.version}` : name;
}

/** Label jenis app: "Node 24 · port 4300", "Program · port 4700", "Situs statis". */
export function appKind(app: Parameters<typeof langLabel>[0] & { port: number | null }): string {
  if (app.type === null) return "Menunggu deployment";
  return isService(app) ? `${langLabel(app)} · port ${app.port}` : langLabel(app);
}

/** Dibulatkan ke bawah, supaya gangguan sekecil apa pun tidak tampil sebagai 100%. */
export function uptimeText(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined) return "-";
  if (fraction >= 1) return "100%";
  return `${(Math.floor(fraction * 1000) / 10).toFixed(1).replace(".", ",")}%`;
}

export function durationBetween(fromIso: string, toIso: string): string {
  const minutes = Math.max(1, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  if (minutes < 60) return `${minutes} menit`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} jam ${minutes % 60} menit` : `${hours} jam`;
  return `${Math.floor(hours / 24)} hari`;
}

/** Kunci = JobType di api.ts; tidak diimpor karena berkas ini juga dibaca tes server, tanpa tipe DOM. */
const JOB_TITLES: Record<string, string> = {
  "app-remove": "Hapus",
  "github-setup": "Siapkan repositori",
  "app-exec": "Perintah di",
  "dns-sync": "Sinkronkan DNS",
  "dns-origin": "Pindahkan domain ke server ini",
  "backup-now": "Pencadangan",
  "backup-verify": "Periksa cadangan",
  "backup-restore": "Pulihkan",
  "runtime-add": "Pasang runtime",
  "runtime-update": "Perbarui runtime",
  "runtime-remove": "Hapus runtime",
  "app-move": "Pindahkan",
  "space-freeze": "Bekukan ruang",
  "space-unfreeze": "Cairkan ruang",
  "space-remove": "Hapus ruang",
  "db-install": "Pasang layanan database",
  "db-uninstall": "Lepas layanan database",
  "db-tools": "Pasang alat database",
  "db-remove": "Hapus database",
  "db-backup": "Cadangkan database",
  "db-verify": "Periksa cadangan database",
  "db-restore": "Pulihkan database",
  "db-import": "Impor ke database",
  "db-switch": "Pakai kembali database sebelumnya",
  "db-password": "Ganti kata sandi database",
};

export function jobTitle({ type, target }: { type: string; target: string | null }): string {
  return [JOB_TITLES[type] ?? `Proses ${type}`, target].filter(Boolean).join(" ");
}

/** Pesan dari server sebagai kalimat utuh, supaya dapat disambung kalimat lain. */
export function sentence(text: string | null | undefined): string {
  const trimmed = text?.trim();
  if (!trimmed) return "Tidak ada keterangan.";
  // A full stop would be copied with a command or an address at the end.
  return /[.!?…]$/.test(trimmed) || EXACT_END.test(trimmed) ? trimmed : `${trimmed}.`;
}
/** The text ends with a command (at the start of its line, or after a colon) or with an address. */
const EXACT_END = /(?:(?:^|\n|: )(?:sudo|curl) .*|https?:\/\/\S+)$/;

/** `sentence`, and more words after it; on a new line if the text ends with a command or an address. */
export function followed(text: string | null | undefined, next: string): string {
  const first = sentence(text);
  return `${first}${/[.!?…]$/.test(first) ? " " : "\n"}${next}`;
}
