import { ApiError } from "../api";
import { joinWords } from "./runtime-rules";

// Apa yang benar-benar diketahui setelah sebuah tindakan cadangan gagal. Engine hanya mengirim teks, jadi teksnya
// dikenali di sini; tests/web/backup-outcome.test.ts memastikan teks itu memang ditulis engine. Yang tidak dikenali
// dianggap belum diketahui, bukan ditebak. "bisa", "tapi" and "app" are the wording of engines up to 0.9.0-rc.2: their
// results are still in the list of jobs.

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
  // 424 = penolakan engine yang diteruskan panel.
  if (error.status === 424) return AGENT_SILENT.includes(error.message);
  return error.status >= 500;
}

/** Panjang terbesar pesan kegagalan pekerjaan di engine; lebih dari itu dipotong. */
export const MAX_ERROR = 2000;

const DAMAGED = [
  "cadangan bermasalah:",
  "backup rusak, restore dibatalkan:",
  "daftar isi backup rusak",
  "isi backup milik aplikasi",
  "isi backup milik app",
  "arsip berisi ",
  "arsip tidak dapat dibaca: ",
  "file backup terlalu pendek",
  "bukan file backup",
  "berkas cadangan terlalu pendek",
  "isi cadangan tidak lengkap",
];

/** closed = tidak terbuka dengan kunci ini; damaged = isinya bermasalah; unfinished = cadangannya belum dinilai. */
export function verifyFailure(error: string | null): "closed" | "damaged" | "unfinished" {
  if (/^tidak (?:dapat|bisa) dibuka: /.test(error ?? "")) return "closed";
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
  if (/^Data sudah dipulihkan, (?:tetapi|tapi)/.test(end))
    return { data: "replaced", appDown: true };
  const appDown = end.includes("gagal dinyalakan lagi");
  if (error.startsWith("restore gagal: ")) {
    if (/^Data (tidak diubah|lama dikembalikan)/.test(end)) return { data: "same", appDown };
    if (/^Sebagian data lama TIDAK (?:dapat|bisa) dikembalikan/.test(end))
      return { data: "mixed", appDown };
    return unknown;
  }
  // Tanpa penanda di atas, kegagalannya terjadi sebelum data disentuh, kecuali penandanya ikut terpotong.
  return error.length >= MAX_ERROR ? unknown : { data: "same", appDown: false };
}

/** Written by engine/lib/db-switch.js when not everything is back; it goes on with it at night. */
const NOT_ALL_BACK = [
  "Belum selesai: ",
  "nilai lama belum dapat dikembalikan",
  "memakai nilai yang baru",
];
/** The way back could not be written down, so that work at night goes on to the new values instead. */
const GOES_FORWARD = /juga di (\S+) yang tidak sehat dengannya/;

/**
 * After a restore, a switch or a new password of a database that failed. same = the apps use what they used before;
 * mixed = an app may have the new values, or keep them; unknown = it was cut off.
 */
export function databaseChangeFailure(error: string | null): "same" | "mixed" | "unknown" {
  if (error === null || interrupted(error) || error.length >= MAX_ERROR) return "unknown";
  return NOT_ALL_BACK.some((text) => error.includes(text)) ? "mixed" : "same";
}

/** For a "mixed" failure: which apps to look at. */
export function appsToCheck(error: string): string {
  const names = [
    ...[...error.matchAll(/\.env aplikasi (\S+) tidak dapat di(?:tulis|baca)/g)].map(
      ([, app]) => app,
    ),
    /^(\S+): .*Aplikasi ini tidak sehat, dan nilai lama/s.exec(error)?.[1],
    GOES_FORWARD.exec(error)?.[1],
  ].filter((name) => name !== undefined);
  return names.length === 0
    ? "Periksa aplikasi yang memakai database ini."
    : `Periksa aplikasi ${joinWords([...new Set(names)])}.`;
}

/** The same, and what happens next without anybody doing something. */
export const unfinishedChange = (error: string): string =>
  `${appsToCheck(error)} ${
    GOES_FORWARD.test(error)
      ? "Pada perapian setiap malam, Shiplite memasang nilai yang baru di semua aplikasi."
      : "Shiplite melanjutkan penyelesaiannya setiap malam."
  }`;

/** Apps that did not start again, although they have their old values back. */
export function appsDown(error: string): string[] {
  const own = /Nilai lama dikembalikan, (?:tetapi|tapi) (\S+) tetap tidak sehat: /.exec(error)?.[1];
  const others = error.split("Aplikasi lain yang belum sehat setelah kembali: ")[1] ?? "";
  const names = others.split("; ").map((part) => /^([a-z0-9][a-z0-9-]*): /.exec(part)?.[1]);
  return [own, ...names].filter((name) => name !== undefined);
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
