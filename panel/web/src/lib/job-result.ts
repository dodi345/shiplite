import type { JobView } from "../api";
import { followed, jobTitle, sentence } from "../format";
import type { ToastInput } from "../toast";
import type { Status } from "../ui/controls";
import {
  appsDown,
  appsToCheck,
  databaseChangeFailure,
  interrupted,
  restoreFailure,
  unfinishedChange,
  verifyFailure,
} from "./backup-outcome";
import { moveRefusal } from "./move-words";
import { joinWords } from "./runtime-rules";

// Hasil pekerjaan dalam kata-kata, untuk notifikasi, log, dan daftar. "gagal" hanya jika tidak ada yang berubah; selain itu disebut keadaan yang sebenarnya.
// Engine hanya mengirim teks: tests/web/job-result.test.ts memastikan teks yang dikenali memang ditulis engine.

/** Kegagalan sebelum ada yang diubah, untuk jenis pekerjaan yang dapat berhenti di tengah. */
const NOTHING_CHANGED = [
  // Kunci yang diminta paling awal. Kunci lain (authorized_keys saat menghapus aplikasi) baru diminta di tengah jalan.
  /^(?:aplikasi|app)( "[^"]*")? sedang (di-deploy|dikerjakan \([^)]*\)); coba lagi nanti$/,
  /^(pemulihan|pencadangan) (lain )?sedang berjalan; coba lagi nanti$/,
  /^pencadangan lain sedang berjalan$/,
  /^pekerjaan tidak dapat dinyalakan: /,
  /^(?:aplikasi|app) "[^"]*" belum terdaftar$/,
  /^DNS otomatis belum diatur/,
  /^aplikasi ini memakai zona yang akan dipindahkan, tetapi belum di-deploy/,
  /^server ini belum memiliki sertifikat untuk: /,
  / (tidak dapat|tidak bisa|gagal) diunduh/,
  /; tidak dipasang$/,
  / belum terpasang\. Pasang: /,
  /; tidak ada yang diubah, coba lagi$/,
  / masih dipakai: /,
  / tidak terpasang$/,
];

/** The app is in its new space, but its restart or its domains did not get done. */
const MOVED = "aplikasi sudah pindah, tetapi penyelesaiannya gagal";
const FINISH_MOVE =
  "Jika Selesaikan pemindahan ditampilkan di Pengaturan aplikasi, pilih tombol itu. Pengelola server juga dapat memilihnya di halaman ruang tujuan.";

/** Akibat yang mungkin sudah terjadi pada pekerjaan yang berhenti di tengah. */
const PARTLY: Record<string, string> = {
  "app-remove":
    "Penghapusan mungkin sudah berjalan sebagian, dan aplikasi mungkin sudah berhenti. Baca log sebelum mencoba lagi.",
  "github-setup":
    "Penyiapan aman diulang: secret dan pull request yang sudah ada tidak digandakan.",
  "app-move": `Aplikasi mungkin sudah pindah. ${FINISH_MOVE}`,
  "dns-origin": "Sebagian domain mungkin sudah dipindahkan. Baca log sebelum mencoba lagi.",
  "db-install": "Layanan database belum dianggap terpasang; pemasangan aman diulang.",
  "db-uninstall":
    "Layanan database mungkin sudah berhenti. Data database tidak ikut dihapus. Baca log sebelum mencoba lagi.",
  "db-remove":
    "Jika database masih tercantum di halaman Database, penghapusannya belum selesai dan dapat diulang dari sana.",
  "db-backup":
    "Cadangan mungkin belum tersimpan. Periksa daftar cadangan database itu sebelum mencoba lagi.",
  "db-restore":
    "Database yang dipakai mungkin sudah diganti. Periksa halaman database itu dan baca log sebelum mencoba lagi.",
  "db-import":
    "Database yang dipakai mungkin sudah diganti. Periksa halaman database itu dan baca log sebelum mencoba lagi.",
  "db-switch":
    "Database yang dipakai mungkin sudah diganti. Periksa halaman database itu dan baca log sebelum mencoba lagi.",
  "db-password":
    "Kata sandi database mungkin sudah diganti. Periksa aplikasi yang memakainya dan baca log sebelum mencoba lagi.",
};

/** Jobs that put another connection behind the apps of a database, and what stays when they fail. */
const DATABASE_CHANGES: Record<string, string> = {
  // Not "yang ada": a connected target can be partly filled. As a new database it is true too: no app uses one.
  "db-restore": "database yang dipakai aplikasi",
  "db-import": "database yang dipakai",
  "db-switch": "database yang dipakai",
  "db-password": "kata sandi",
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

const STOPPED_BY_FREEZE = "dihentikan karena ruang dibekukan";
/** Work on a space that was cut off: after the reason the engine says whether something was deleted. */
const CUT_OFF =
  /^(?:melewati batas waktu|(?:dihentikan sebelum selesai|pekerjaan terhenti tanpa hasil) \([^)]*\))\. (.+)$/s;
const afterCutOff = (type: string, error: string | null): string | null =>
  ((type.startsWith("space-") || type in DATABASE_CHANGES) && CUT_OFF.exec(error ?? "")?.[1]) ||
  null;

function databaseChangeResult(type: string, error: string): Result | null {
  switch (databaseChangeFailure(error)) {
    case "same": {
      const down = appsDown(error);
      const state =
        down.length > 0
          ? `${joinWords(down)} belum sehat`
          : `${DATABASE_CHANGES[type]} tidak berubah`;
      return { tone: "bad", state: `tidak selesai, ${state}`, description: sentence(error) };
    }
    case "mixed": {
      // Most of these errors say themselves that it goes on at night.
      const isTold = /setiap malam|perapian berikutnya/.test(error);
      const next = isTold ? appsToCheck(error) : unfinishedChange(error);
      return { tone: "bad", state: "belum selesai", description: followed(error, next) };
    }
    default:
      return null;
  }
}

/** Hasil yang dikenali untuk satu jenis pekerjaan; null = pakai aturan umum. */
function knownResult(type: string, target: string | null, error: string): Result | null {
  if (type === "app-exec") {
    if (error === STOPPED_BY_FREEZE)
      return { tone: "info", state: STOPPED_BY_FREEZE, description: NOT_UNDONE };
    if (/^kode keluar \d+$/.test(error))
      return { tone: "bad", state: `berakhir dengan ${error}`, description: NOT_UNDONE };
    if (error.startsWith("kehabisan memori"))
      return {
        tone: "bad",
        state: "dihentikan karena kehabisan memori",
        description: followed(error, NOT_UNDONE),
      };
  }
  if (type === "app-move")
    return error.startsWith(MOVED)
      ? { tone: "warn", state: "sudah pindah, tetapi belum selesai", description: FINISH_MOVE }
      : { tone: "bad", state: "gagal", description: moveRefusal(error) };
  // A backup only reads the database: what failed changed nothing.
  if (type === "db-backup") return { tone: "bad", state: "gagal", description: sentence(error) };
  if (type in DATABASE_CHANGES) return databaseChangeResult(type, error);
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
      state: count > 3 ? `${count} cadangan gagal` : `gagal untuk ${names}`,
      description: `${count > 3 ? `Gagal: ${names}. ` : ""}Cadangan lain yang dijadwalkan, jika ada, berhasil dibuat.`,
    };
  }
  if (type === "runtime-update") {
    const [, label, app, from] =
      /^(.+) gagal di (?:aplikasi|app) (.+); dikembalikan ke (.+)$/.exec(error) ?? [];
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
  if (type === "backup-verify" || type === "db-verify") return verifyResult(error);
  if (type === "backup-restore") return restoreResult(status === "lost" ? null : error);
  const told = afterCutOff(type, error);
  if (told !== null) return { tone: "warn", state: "terhenti", description: sentence(told) };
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
  // The engine says it itself after a temporary failure of GitHub.
  const partly = /\. Aman dijalankan lagi: /.test(error) ? undefined : PARTLY[type];
  return {
    tone: "bad",
    state: "tidak selesai",
    description: partly === undefined ? sentence(error) : followed(error, partly),
  };
}

/** Lines of the log that ask for attention although the job goes on. */
export const jobNotes = (log: string): string[] =>
  log.split("\n").flatMap((line) => (line.startsWith("! ") ? [line.slice(2)] : []));

/** Jobs that succeed even if a part of what was promised did not happen; only their log tells. */
export const hasNotes = ({ type, status }: Pick<JobView, "type" | "status">): boolean =>
  status === "ok" && (type === "app-remove" || type === "github-setup");

function result(job: JobView, log = ""): Result {
  const notes = hasNotes(job) ? jobNotes(log) : [];
  if (notes.length > 0)
    return {
      tone: "warn",
      state: "selesai, dengan catatan",
      description: notes.map(sentence).join("\n"),
    };
  if (job.status === "ok") return { tone: "ok", state: "selesai" };
  if (job.status === "stopped")
    return { tone: "info", state: "dihentikan", description: NOT_UNDONE };
  return failure(job);
}

/** `log` = its log, if already read. */
export function jobResult(job: JobView, log?: string): ToastInput {
  const { state, ...rest } = result(job, log);
  return { ...rest, title: `${jobTitle(job)}: ${state}` };
}

/** Hasil yang sama untuk log dan daftar, tanpa nama pekerjaannya. Hanya untuk pekerjaan yang sudah berakhir. */
export function jobEnd(
  job: JobView,
  log?: string,
): { status: Status; state: string; description?: string } {
  const { tone, state, ...rest } = result(job, log);
  const status = tone === "ok" || tone === "warn" || tone === "bad" ? tone : "off";
  return { ...rest, status, state: state.charAt(0).toUpperCase() + state.slice(1) };
}
