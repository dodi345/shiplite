import type { JobView } from "../api";
import { jobTitle, sentence } from "../format";
import type { ToastInput } from "../toast";
import type { Status } from "../ui/controls";
import { interrupted, restoreFailure, verifyFailure } from "./backup-outcome";

// Hasil pekerjaan dalam kata-kata, untuk notifikasi, log, dan daftar. "gagal" hanya jika tidak ada yang berubah; selain itu disebut keadaan yang sebenarnya.
// Engine hanya mengirim teks: tests/web/job-result.test.ts memastikan teks yang dikenali memang ditulis engine.

/** Kegagalan sebelum ada yang diubah, untuk jenis pekerjaan yang dapat berhenti di tengah. */
const NOTHING_CHANGED = [
  // Kunci yang diminta paling awal. Kunci lain (authorized_keys saat menghapus aplikasi) baru diminta di tengah jalan.
  /^app( "[^"]*")? sedang (di-deploy|dikerjakan \([^)]*\)); coba lagi nanti$/,
  /^(pemulihan|pencadangan) (lain )?sedang berjalan; coba lagi nanti$/,
  /^pencadangan lain sedang berjalan$/,
  /^pekerjaan tidak dapat dinyalakan: /,
  /^app "[^"]*" belum terdaftar$/,
  /^DNS otomatis belum diatur/,
  /^aplikasi ini memakai zona yang akan dipindahkan, tetapi belum di-deploy/,
  /^server ini belum memiliki sertifikat untuk: /,
  / (tidak bisa|gagal) diunduh/,
  /; tidak dipasang$/,
  / belum terpasang\. Pasang: /,
  /; tidak ada yang diubah, coba lagi$/,
  / masih dipakai: /,
  / tidak terpasang$/,
];

/** Akibat yang mungkin sudah terjadi pada pekerjaan yang berhenti di tengah. */
const PARTLY: Record<string, string> = {
  "app-remove":
    "Penghapusan mungkin sudah berjalan sebagian, dan aplikasi mungkin sudah berhenti. Baca log sebelum mencoba lagi.",
  "dns-origin": "Sebagian domain mungkin sudah dipindahkan. Baca log sebelum mencoba lagi.",
};

const NOT_UNDONE = "Yang sudah dikerjakan perintah itu tidak dibatalkan.";

/** Bagian judul setelah titik dua, dan keterangannya. */
type Result = { tone: ToastInput["tone"]; state: string; description?: string };

function verifyResult(error: string | null): Result {
  const description = sentence(error);
  switch (verifyFailure(error)) {
    case "closed":
      return { tone: "bad", state: "cadangan tidak dapat dibuka", description };
    case "damaged":
      return { tone: "bad", state: "cadangan bermasalah", description };
    default:
      return { tone: "warn", state: "tidak selesai", description };
  }
}

function restoreResult(error: string | null): Result {
  const description = sentence(error);
  switch (restoreFailure(error).data) {
    case "replaced":
      return { tone: "warn", state: "data telah dipulihkan, aplikasi belum sehat", description };
    case "same":
      return { tone: "bad", state: "tidak selesai, data tidak berubah", description };
    case "mixed":
      return { tone: "bad", state: "gagal di tengah", description };
    default:
      return {
        tone: "bad",
        state: "terhenti",
        description:
          "Data mungkin sudah diganti sebagian, dan aplikasi mungkin berhenti. Baca log sebelum mencoba lagi.",
      };
  }
}

/** Hasil yang dikenali untuk satu jenis pekerjaan; null = pakai aturan umum. */
function knownResult(type: string, target: string | null, error: string): Result | null {
  if (type === "app-exec") {
    if (/^kode keluar \d+$/.test(error))
      return { tone: "bad", state: `berakhir dengan ${error}`, description: NOT_UNDONE };
    if (error.startsWith("kehabisan memori"))
      return {
        tone: "bad",
        state: "dihentikan karena kehabisan memori",
        description: `${sentence(error)} ${NOT_UNDONE}`,
      };
  }
  if (type === "dns-sync" && error.startsWith("sebagian DNS tidak dapat diterapkan"))
    return {
      tone: "warn",
      state: "tidak semua diterapkan",
      description: "Baca log untuk mengetahui domain yang belum diterapkan.",
    };
  if (type === "backup-now") {
    const names = /^pencadangan gagal: (.+); lihat log$/.exec(error)?.[1];
    if (names === undefined) return null;
    if (target !== null)
      return { tone: "bad", state: "gagal", description: "Baca log untuk mengetahui penyebabnya." };
    const count = names.split(", ").length;
    return {
      tone: "warn",
      state: `gagal untuk ${count > 3 ? `${count} aplikasi` : names}`,
      description: `${count > 3 ? `Gagal: ${names}. ` : ""}Cadangan aplikasi lain yang dijadwalkan, jika ada, berhasil dibuat.`,
    };
  }
  if (type === "runtime-update") {
    const [, label, app, from] = /^(.+) gagal di app (.+); dikembalikan ke (.+)$/.exec(error) ?? [];
    if (label === undefined) return null;
    return {
      tone: "bad",
      state: `dikembalikan ke ${from}`,
      description: `${label} gagal dijalankan di ${app}, jadi versi sebelumnya dipakai kembali. Baca log untuk memastikan semua aplikasi berjalan lagi.`,
    };
  }
  return null;
}

function failure({ type, target, status, error }: JobView): Result {
  if (type === "backup-verify") return verifyResult(error);
  if (type === "backup-restore") return restoreResult(status === "lost" ? null : error);
  if (status === "lost" || error === null || interrupted(error)) {
    if (type === "app-exec" && error === "melewati batas waktu")
      return { tone: "bad", state: `dihentikan karena ${error}`, description: NOT_UNDONE };
    return {
      tone: "warn",
      state: "terhenti",
      description: `Hasilnya belum pasti. ${PARTLY[type] ?? "Sebagian pekerjaan mungkin sudah dilakukan. Baca log sebelum mencoba lagi."}`,
    };
  }
  const known = knownResult(type, target, error);
  if (known) return known;
  // Runtime yang gagal dipasang tidak pernah dicatat atau dipakai.
  if (type === "runtime-add" || NOTHING_CHANGED.some((text) => text.test(error)))
    return { tone: "bad", state: "gagal", description: sentence(error) };
  return {
    tone: "bad",
    state: "tidak selesai",
    description: [sentence(error), PARTLY[type]].filter(Boolean).join(" "),
  };
}

function result(job: JobView): Result {
  if (job.status === "ok") return { tone: "ok", state: "selesai" };
  if (job.status === "stopped")
    return { tone: "info", state: "dihentikan", description: NOT_UNDONE };
  return failure(job);
}

export function jobResult(job: JobView): ToastInput {
  const { state, ...rest } = result(job);
  return { ...rest, title: `${jobTitle(job)}: ${state}` };
}

/** Hasil yang sama untuk log dan daftar, tanpa nama pekerjaannya. Hanya untuk pekerjaan yang sudah berakhir. */
export function jobEnd(job: JobView): { status: Status; state: string; description?: string } {
  const { tone, state, ...rest } = result(job);
  const status = tone === "ok" || tone === "warn" || tone === "bad" ? tone : "off";
  return { ...rest, status, state: state.charAt(0).toUpperCase() + state.slice(1) };
}
