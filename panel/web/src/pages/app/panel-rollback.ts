// Mengembalikan panel ke versi sebelumnya mematikan panel yang menerima permintaannya, jadi hasilnya dibaca dari panel
// yang sudah kembali. Panel yang menjawab lagi belum berarti berhasil: jika versi itu tidak berjalan normal, engine memasang
// kembali versi semula dan panel dimulai ulang sekali lagi.

const EVERY_MS = 2_000;
/** Engine: menunggu giliran sampai 60 detik, memeriksa versi baru sampai 60 detik, lalu memasang kembali yang lama. */
const LIMIT_MS = 200_000;
/** Satu permintaan yang menggantung (proses lama sudah mati) tidak boleh menahan pemeriksaan berikutnya. */
const REQUEST_MS = 5_000;
/** Versi yang sehat dicatat engine beberapa detik setelah panel menjawab; lewat dari ini berarti dibatalkan. */
const SETTLED_MS = 40_000;

/** `startedAt` null = tidak diketahui (versi panel yang belum menyebutnya). */
export type PanelState = { release: string | null; startedAt: string | null };
/** unknown: panel tidak kembali, atau belum pernah dimulai ulang, dalam waktu tunggu. */
export type RollbackResult = "done" | "reverted" | "unknown";

/**
 * `to` = release yang dituju; `startedAt` = waktu mulai panel sebelum permintaannya dikirim. `read` harus berhenti saat
 * sinyalnya dibatalkan.
 */
export async function followPanelRollback({
  to,
  startedAt,
  read,
}: {
  to: string;
  startedAt: string;
  read: (signal: AbortSignal) => Promise<PanelState>;
}): Promise<RollbackResult> {
  const deadline = Date.now() + LIMIT_MS;
  /** Panel yang terakhir menjawab, dan sejak kapan. */
  let seen = { startedAt, since: 0 };
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_MS);
    const now = await read(abort.signal).catch(() => null);
    clearTimeout(timer);
    if (now?.release === to) return "done";
    if (!now?.startedAt || now.startedAt === startedAt) continue;
    if (seen.startedAt !== now.startedAt) seen = { startedAt: now.startedAt, since: Date.now() };
    else if (Date.now() - seen.since >= SETTLED_MS) return "reverted";
  }
  return "unknown";
}
