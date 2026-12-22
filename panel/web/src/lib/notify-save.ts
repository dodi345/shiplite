import type { Notifications } from "../api";

// Menyimpan notifikasi memulai ulang panel, jadi hasilnya dibaca dari panel yang sudah kembali (`lastSave`), bukan dari
// jawaban permintaannya. Koneksi yang putus selama menunggu bukan kegagalan.

const EVERY_MS = 2_000;

export type SaveResult = {
  /** unsent: permintaannya tidak pernah diterima panel. unknown: panel tidak kembali dalam waktu tunggu. */
  state: "saved" | "failed" | "unsent" | "unknown";
  error: string | null;
};

/**
 * `previousAt` = waktu simpan sebelumnya (`lastSave.at`) sebelum yang ini dikirim. `wait` = waitForPanel. Kegagalan
 * sebelum panel sempat dimulai ulang langsung diketahui tanpa menunggu `wait` habis.
 */
export async function followSave(
  previousAt: string | null,
  { read, wait }: { read: () => Promise<Notifications>; wait: () => Promise<unknown> },
): Promise<SaveResult> {
  let waiting = true;
  void wait().then(() => {
    waiting = false;
  });
  while (true) {
    const last = !waiting;
    await new Promise((resolve) => setTimeout(resolve, EVERY_MS));
    const answer = await read().catch(() => null);
    if (answer) {
      const save = answer.lastSave;
      if (save === null || save.at === previousAt) return { state: "unsent", error: null };
      if (save.state === "applied") return { state: "saved", error: null };
      if (save.state === "failed") return { state: "failed", error: save.error };
    }
    if (last) return { state: "unknown", error: null };
  }
}

/** Kegagalan lama tidak perlu terus tampil; catatannya tetap ada di Riwayat. */
const SHOWN_MS = 24 * 3_600_000;

export type SaveNotice =
  | { state: "pending" | "unsent" | "unknown" }
  /** at null = baru saja, dan catatannya belum dimuat ulang. */
  | { state: "failed"; at: string | null; error: string | null };

/**
 * Yang ditampilkan setelah menyimpan. Hasil simpan dari halaman ini didahulukan; `last` (catatan di server) dipakai
 * jika halaman ini tidak menyimpan, atau jika sudah ada catatan yang lebih baru untuk hasil yang belum pasti: yang
 * tidak diketahui, dan yang tersimpan (engine masih dapat mengembalikan nilai lama sesudahnya).
 */
export function saveNotice(
  result: (SaveResult & { previousAt: string | null }) | null,
  last: Notifications["lastSave"],
  now: number,
): SaveNotice | null {
  const recorded = last !== null && last.at !== result?.previousAt;
  const open = result?.state === "unknown" || result?.state === "saved";
  if (result !== null && !(open && recorded)) {
    if (result.state === "saved") return null;
    if (result.state !== "failed") return { state: result.state };
    return { state: "failed", at: recorded ? last.at : null, error: result.error };
  }
  if (last === null || last.state === "applied") return null;
  if (last.state === "pending") return { state: "pending" };
  if (now - Date.parse(last.at) >= SHOWN_MS) return null;
  return { state: "failed", at: last.at, error: last.error };
}
