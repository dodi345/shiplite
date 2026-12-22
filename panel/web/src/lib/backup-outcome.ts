import { ApiError } from "../api";

// Apa yang benar-benar diketahui setelah sebuah tindakan cadangan gagal. Engine hanya mengirim teks, jadi teksnya
// dikenali di sini; tests/web/backup-outcome.test.ts memastikan teks itu memang ditulis engine. Yang tidak dikenali
// dianggap belum diketahui, bukan ditebak.

/** Pesan panel (src/agent.ts) saat jawaban agent tidak diterima: perintahnya bisa saja tetap dikerjakan. */
const AGENT_SILENT = [
  "agent tidak menjawab",
  "agent tidak dapat dihubungi",
  "jawaban agent tidak dapat dibaca",
  "koneksi agent tertutup tanpa jawaban",
];

/** true = kegagalannya tidak membuktikan bahwa server menolak; perubahannya mungkin sudah atau akan tersimpan. */
export function answerLost(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.dropped) return true;
  if (error.status < 500) return false;
  // 502 = penolakan engine yang diteruskan panel.
  return error.status !== 502 || AGENT_SILENT.includes(error.message);
}

/** Panjang terbesar pesan kegagalan pekerjaan di engine; lebih dari itu dipotong. */
export const MAX_ERROR = 2000;

const DAMAGED = [
  "cadangan bermasalah:",
  "backup rusak, restore dibatalkan:",
  "daftar isi backup rusak",
  "isi backup milik app",
  "arsip berisi ",
  "file backup terlalu pendek",
  "bukan file backup",
];

/** closed = tidak terbuka dengan kunci ini; damaged = isinya bermasalah; unfinished = cadangannya belum dinilai. */
export function verifyFailure(error: string | null): "closed" | "damaged" | "unfinished" {
  if (error?.startsWith("tidak bisa dibuka: ")) return "closed";
  if (DAMAGED.some((text) => error?.startsWith(text))) return "damaged";
  return "unfinished";
}

export type RestoreFailure = {
  /** replaced = sudah diganti dengan isi cadangan; same = tetap yang lama; mixed = sebagian; unknown = tidak pasti. */
  data: "replaced" | "same" | "mixed" | "unknown";
  /** Aplikasi atau worker-nya dilaporkan tidak menyala atau belum sehat. */
  appDown: boolean;
};

const INTERRUPTED = [
  "melewati batas waktu",
  "dihentikan sebelum selesai",
  "pekerjaan terhenti tanpa hasil",
];

/** Pekerjaannya berhenti di tengah (batas waktu, server mati), sehingga hasilnya tidak diketahui. */
export const interrupted = (error: string): boolean =>
  INTERRUPTED.some((text) => error.startsWith(text));

export function restoreFailure(error: string | null): RestoreFailure {
  const unknown: RestoreFailure = { data: "unknown", appDown: false };
  if (error === null || interrupted(error)) return unknown;
  // Keadaan akhir selalu di baris terakhir; baris sebelumnya memuat penyebab dari program lain.
  const end = error.slice(error.lastIndexOf("\n") + 1);
  if (end.startsWith("Data sudah dipulihkan, tapi")) return { data: "replaced", appDown: true };
  const appDown = end.includes("gagal dinyalakan lagi");
  if (error.startsWith("restore gagal: ")) {
    if (/^Data (tidak diubah|lama dikembalikan)/.test(end)) return { data: "same", appDown };
    if (end.startsWith("Sebagian data lama TIDAK bisa dikembalikan"))
      return { data: "mixed", appDown };
    return unknown;
  }
  // Tanpa penanda di atas, kegagalannya terjadi sebelum data disentuh, kecuali penandanya ikut terpotong.
  return error.length >= MAX_ERROR ? unknown : { data: "same", appDown: false };
}

/** Nama host penyimpanan seperti yang disimpan engine (normalizeEndpoint); null = tidak dapat dibaca. */
export function endpointHost(text: string): string | null {
  const value = text.trim().replace(/\/+$/, "");
  if (/^[0-9a-f]{32}$/i.test(value)) return `${value.toLowerCase()}.r2.cloudflarestorage.com`;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}
