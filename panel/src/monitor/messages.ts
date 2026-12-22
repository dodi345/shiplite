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

export function alertText(
  alert: Pick<Alert, "level" | "title" | "detail">,
  link: string | null,
): string {
  return [`${ICON[alert.level]} ${alert.title}`, alert.detail, link].filter(Boolean).join("\n");
}

export function resolvedText(alert: Alert): string {
  const after =
    alert.resolvedAt === null
      ? ""
      : ` (setelah ${durationText(alert.resolvedAt - alert.openedAt)})`;
  return `✅ Pulih: ${alert.title}${after}`;
}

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
  apps: { name: string; uptime: number | null }[] | null;
  certs: CertRow[];
  /** App dengan backup off-site; null = daftar app tidak terbaca, [] = backup belum diatur. */
  backups?: { name: string; ok: boolean | null; bytes: number | null }[] | null;
  openAlerts: Alert[];
  link: string | null;
};

export function summaryText(input: SummaryInput): string {
  const { memory, swap, disk } = input;
  const lines = [`📋 Ringkasan ${dateText(input.now, input.timeZone)} · ${input.hostname}`];
  lines.push(
    `RAM ${bytes(memory.totalBytes - memory.availableBytes)} / ${bytes(memory.totalBytes)} · swap ${bytes(swap.totalBytes - swap.freeBytes)} · disk ${percent(1 - disk.availableBytes / (disk.totalBytes || 1))} (sisa ${bytes(disk.availableBytes)})`,
  );
  if (input.apps === null) {
    lines.push("App: daftar tidak bisa diambil (agent bermasalah)");
  } else if (input.apps.length > 0) {
    const apps = input.apps.map((app) =>
      app.uptime === null ? `${app.name} -` : `${app.name} ${uptimeText(app.uptime)}`,
    );
    lines.push(`Uptime 24 jam: ${apps.join(", ")}`);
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
      ? "jumlah update tidak diketahui"
      : input.updatesPending === 0
        ? "tidak ada update"
        : `${input.updatesPending} update menunggu`;
  lines.push(`Sistem: ${updates}${input.rebootRequired ? " · perlu reboot" : ""}`);
  if (input.backups && input.backups.length > 0) {
    const failed = input.backups.filter((b) => b.ok === false).map((b) => b.name);
    const total = input.backups.reduce((sum, b) => sum + (b.bytes ?? 0), 0);
    lines.push(
      failed.length === 0
        ? `Backup R2: ${input.backups.length} app OK (${bytes(total)})`
        : `Backup R2: GAGAL untuk ${failed.join(", ")}`,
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
