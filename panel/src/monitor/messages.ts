import type { Alert, AlertLevel, CertRow } from "./store.js";

// Teks pesan Telegram (teks biasa, tanpa format) dan jam lokal. Murni: tanpa I/O.

const ICON: Record<AlertLevel, string> = { critical: "🔴", warning: "🟠", info: "🔵" };
const MINUTE = 60_000;
const DAY = 86_400_000;

export function bytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = value;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

export function durationText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes} menit`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} jam ${minutes % 60} menit` : `${hours} jam`;
  return `${Math.floor(hours / 24)} hari`;
}

const CERT_MISSING = /ALERT_INTERNAL_ERROR$/;
/** Caddy answers, but has no certificate for the domain (yet). */
export const isCertMissing = (error: string | null): boolean =>
  error !== null && CERT_MISSING.test(error);

const CERT_WORDS: [RegExp, string][] = [
  [/^ECONNREFUSED$/, "Caddy tidak menjawab di port 443"],
  [/^(ECONNRESET|EPIPE)$/, "Koneksi terputus sebelum sertifikat diterima"],
  [CERT_MISSING, "Caddy belum memiliki sertifikat untuk domain ini"],
  [/^CERT_HAS_EXPIRED$/, "Sertifikat sudah kedaluwarsa"],
  [/^CERT_NOT_YET_VALID$/, "Sertifikat belum berlaku"],
  [/^ERR_TLS_CERT_ALTNAME_INVALID$/, "Sertifikat yang disajikan bukan untuk domain ini"],
  [/SELF_SIGNED|^UNABLE_TO_/, "Sertifikat tidak diterbitkan oleh penerbit tepercaya"],
];

/** Kesalahan dari checkCert dengan kata; kode aslinya di dalam kurung untuk dicari. Tanpa titik di akhir. */
export function certProblem(error: string): string {
  if (error === "waktu tunggu habis") return "Caddy tidak menjawab dalam 5 detik";
  if (error === "masa berlaku tidak terbaca") return "Masa berlaku sertifikat tidak dapat dibaca";
  const words = CERT_WORDS.find(([code]) => code.test(error))?.[1];
  return `${words ?? "Sertifikat tidak dapat diperiksa"} (${error})`;
}

/** Pesan dari engine sebagai kalimat utuh, supaya dapat disambung kalimat lain. */
export function sentence(text: string | null | undefined): string {
  const trimmed = text?.trim();
  if (!trimmed) return "Tidak ada keterangan.";
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function alertText(
  alert: Pick<Alert, "level" | "title" | "detail">,
  link: string | null,
): string {
  return [`${ICON[alert.level]} ${alert.title}`, alert.detail, link].filter(Boolean).join("\n");
}

export function resolvedText(alert: Omit<Alert, "space">): string {
  const after =
    alert.resolvedAt === null
      ? ""
      : ` (setelah ${durationText(alert.resolvedAt - alert.openedAt)})`;
  return `✅ Pulih: ${alert.title}${after}`;
}

/** What a space is told about its members; `by` = null for an account that was just made with a setup code. */
export const memberText = (member: string, manager: boolean, space: string, by: string | null) =>
  `${ICON.info} ${member} (${manager ? "pengelola server" : "anggota"}) menjadi anggota ruang ${space}. ${by === null ? "Akun ini baru dibuat." : `Ditambahkan oleh ${by}.`}`;
export const accountResetText = (username: string, by: string) =>
  `${ICON.info} Akun ${username} diatur ulang oleh ${by}. Pemegang kode penyiapannya dapat masuk sebagai ${username}. Jika ini tidak diminta, hubungi pengelola server.`;

export type TunnelNews = "first" | "changed" | "recovered";
const TUNNEL_NEWS: Record<TunnelNews, string> = {
  first: "🔗 Alamat panel",
  changed: "🔗 Alamat panel berganti",
  recovered: "✅ Tunnel panel pulih",
};
export const tunnelText = (news: TunnelNews, host: string) =>
  `${TUNNEL_NEWS[news]}: https://${host}`;

/** Tanggal (YYYY-MM-DD), jam (HH:MM), dan menit sejak tengah malam di zona waktu tertentu. */
export function localClock(ms: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    minutes: hour * 60 + minute,
  };
}

export function dateText(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("id-ID", { timeZone, dateStyle: "medium" }).format(new Date(ms));
}

export const certDaysLeft = (cert: Pick<CertRow, "validTo">, now: number) =>
  cert.validTo === null ? null : Math.floor((cert.validTo - now) / DAY);

export type SummaryInput = {
  now: number;
  timeZone: string;
  hostname: string;
  memory: { totalBytes: number; availableBytes: number };
  swap: { totalBytes: number; freeBytes: number };
  disk: { totalBytes: number; availableBytes: number };
  updatesPending: number | null;
  rebootRequired: boolean;
  /** null = daftar app tidak bisa diambil (agent bermasalah). */
  apps: { name: string; uptime: number | null; frozen?: boolean }[] | null;
  certs: CertRow[];
  /** App dengan backup off-site; null = daftar app tidak terbaca, [] = backup belum diatur. */
  backups?: { name: string; ok: boolean | null; bytes: number | null; warnings: number }[] | null;
  openAlerts: Omit<Alert, "space">[];
  link: string | null;
};

export function summaryText(input: SummaryInput): string {
  const { memory, swap, disk } = input;
  const lines = [`📋 Ringkasan ${dateText(input.now, input.timeZone)} · ${input.hostname}`];
  lines.push(
    `RAM ${bytes(memory.totalBytes - memory.availableBytes)} / ${bytes(memory.totalBytes)} · swap ${bytes(swap.totalBytes - swap.freeBytes)} · disk ${percent(1 - disk.availableBytes / (disk.totalBytes || 1))} (sisa ${bytes(disk.availableBytes)})`,
  );
  if (input.apps === null) {
    lines.push("Aplikasi: daftar tidak dapat diambil (agent bermasalah)");
  } else if (input.apps.length > 0) {
    const apps = input.apps.map(({ name, uptime, frozen }) => {
      if (frozen) return `${name} dibekukan`;
      return uptime === null ? `${name} -` : `${name} ${uptimeText(uptime)}`;
    });
    lines.push(`Waktu aktif 24 jam: ${apps.join(", ")}`);
  }
  const days = input.certs
    .map((cert) => ({ cert, days: certDaysLeft(cert, input.now) }))
    .filter((c) => c.days !== null)
    .sort((a, b) => (a.days ?? 0) - (b.days ?? 0));
  const nearest = days[0];
  if (nearest) lines.push(`Sertifikat terdekat: ${nearest.cert.domain} ${nearest.days} hari lagi`);
  const broken = input.certs.filter((c) => c.error !== null).length;
  if (broken > 0) lines.push(`Sertifikat bermasalah: ${broken}`);
  const updates =
    input.updatesPending === null
      ? "jumlah pembaruan tidak diketahui"
      : input.updatesPending === 0
        ? "tidak ada pembaruan"
        : `${input.updatesPending} pembaruan menunggu`;
  lines.push(`Sistem: ${updates}${input.rebootRequired ? " · server perlu dimulai ulang" : ""}`);
  if (input.backups && input.backups.length > 0) {
    const failed = input.backups.filter((b) => b.ok === false).map((b) => b.name);
    const total = input.backups.reduce((sum, b) => sum + (b.bytes ?? 0), 0);
    const result =
      failed.length === 0
        ? `Cadangan: ${input.backups.length} aplikasi berhasil (${bytes(total)})`
        : `Cadangan: GAGAL untuk ${failed.join(", ")}`;
    // Such as a database that the backup leaves out. The page says what it is.
    const noted = input.backups.filter((b) => b.warnings > 0).map((b) => b.name);
    lines.push(
      noted.length === 0
        ? result
        : `${result}. Ada catatan untuk ${noted.join(", ")}; lihat halaman Cadangan`,
    );
  }
  lines.push(
    input.openAlerts.length === 0
      ? "Peringatan aktif: tidak ada"
      : `Peringatan aktif (${input.openAlerts.length}): ${input.openAlerts.map((a) => a.title).join("; ")}`,
  );
  if (input.link !== null) lines.push(input.link);
  return lines.join("\n");
}

/** Dibulatkan ke bawah, supaya gangguan sekecil apa pun tidak tampil sebagai 100%. */
export function uptimeText(fraction: number): string {
  if (fraction >= 1) return "100%";
  return `${(Math.floor(fraction * 1000) / 10).toFixed(1)}%`;
}
