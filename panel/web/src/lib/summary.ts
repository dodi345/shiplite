import type { Notifications, NotificationValues } from "../api";

// Ringkasan harian: jam dan zona yang tersimpan menjadi kalimat, pilihan, dan perubahan yang dikirim.

type Stored = Pick<Notifications, "summaryTime" | "timezone">;

const ZONES: [zone: string, label: string, short: string][] = [
  ["Asia/Jakarta", "WIB (Jakarta)", "WIB"],
  ["Asia/Makassar", "WITA (Makassar)", "WITA"],
  ["Asia/Jayapura", "WIT (Jayapura)", "WIT"],
];

export function summaryText({ summaryTime, timezone }: Stored): string {
  if (summaryTime === null) return "Tidak dikirim. Peringatan tetap dikirim seperti biasa.";
  const zone = ZONES.find(([name]) => name === timezone)?.[2] ?? `(${timezone})`;
  return `Satu pesan setiap hari pukul ${summaryTime.replace(":", ".")} ${zone} tentang aplikasi, cadangan, dan sertifikat.`;
}

/** Zona Indonesia, lalu zona yang tersimpan dan zona peramban jika belum ada di daftar. */
export function zoneOptions(stored: string, here: string): [zone: string, label: string][] {
  const usual = ZONES.map(([zone, label]): [string, string] => [zone, label]);
  const others = [...new Set([stored, here])].filter(
    (zone) => !usual.some(([known]) => known === zone),
  );
  return [...usual, ...others.map((zone): [string, string] => [zone, zone])];
}

/** Hanya yang berubah; kosong = tidak ada yang perlu disimpan. */
export function summaryChanges(
  { summaryTime, timezone }: Stored,
  { off, time, zone }: { off: boolean; time: string; zone: string },
): NotificationValues {
  if (off) return summaryTime === null ? {} : { DAILY_SUMMARY_TIME: "off" };
  return {
    ...(time !== summaryTime && { DAILY_SUMMARY_TIME: time }),
    ...(zone !== timezone && { ALERT_TIMEZONE: zone }),
  };
}
