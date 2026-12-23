import { createHash } from "node:crypto";
import {
  type NotificationConfig,
  type NotificationValues,
  notificationValues,
  withNotifications,
} from "../config.js";
import type { PanelDeps } from "./context.js";

// Hasil simpan notifikasi terakhir. Menyimpan memulai ulang panel, jadi hasilnya sering baru diketahui oleh proses
// berikutnya: ia membandingkan sidik jari nilai yang dikirim dengan pengaturannya sendiri.

const KEY = "notifications-save";
const REVERTED = "Panel tidak dapat dijalankan dengan nilai baru. Nilai lama telah dikembalikan.";
/**
 * Selama agent masih bisa mengembalikan nilai lama (RuntimeMaxSec 900 detik, dengan kelonggaran), hasil dinilai ulang
 * setiap panel menyala: panel sempat hidup dengan nilai baru sebelum pengembalian. Sesudahnya hasil tetap, supaya
 * perubahan .env dari terminal tidak dianggap kegagalan.
 */
const SETTLE_MS = 20 * 60_000;

type Row = {
  at: number;
  keys: string[];
  /** SHA-256 dari nilai yang dikirim; nilainya sendiri tidak pernah disimpan. */
  fingerprint: string;
  state: "pending" | "applied" | "failed";
  error: string | null;
  /** Yang menyimpan, untuk audit jika kegagalannya baru diketahui setelah panel dimulai ulang. */
  username: string;
};

/** Dihitung dari pengaturan jadi, sehingga "" dan nilai bawaan yang sama tidak dianggap berbeda. */
function fingerprintOf(config: NotificationConfig, keys: string[]): string {
  const values = notificationValues(config);
  const picked = [...keys].sort().map((key) => [key, values[key as keyof NotificationValues]]);
  return createHash("sha256").update(JSON.stringify(picked)).digest("hex");
}

/** Dibuat sekali saat panel menyala; saat itu juga hasil simpan dari proses sebelumnya dinilai. */
export function createLastSave({ metrics, store, config, now }: PanelDeps) {
  const read = (): Row | null => {
    const text = metrics.getValue(KEY);
    return text === null ? null : (JSON.parse(text) as Row);
  };
  const write = (row: Row) => metrics.setValue(KEY, JSON.stringify(row));

  const previous = read();
  if (
    previous !== null &&
    (previous.state === "pending" || Math.abs(now() - previous.at) < SETTLE_MS)
  ) {
    const applied = fingerprintOf(config, previous.keys) === previous.fingerprint;
    write({
      ...previous,
      state: applied ? "applied" : "failed",
      error: applied ? null : (previous.error ?? REVERTED),
    });
    // Hanya saat baru diketahui gagal: yang sudah `failed` sudah tercatat.
    if (!applied && previous.state !== "failed")
      store.audit({
        username: previous.username,
        cfEmail: null,
        ip: null,
        action: "notifications",
        target: null,
        ok: false,
        detail: REVERTED,
        space: null,
      });
  }

  return {
    /** Baris yang masih pending selalu milik proses ini: milik proses lama sudah dinilai saat panel menyala. */
    pending: () => read()?.state === "pending",

    start(values: NotificationValues, username: string): void {
      const keys = Object.keys(values);
      const fingerprint = fingerprintOf(withNotifications(config, values), keys);
      write({ at: now(), keys, fingerprint, state: "pending", error: null, username });
    },

    /** Agent menjawab saat proses ini masih hidup; `error` null = berhasil. */
    finish(error: string | null): void {
      const row = read();
      if (row !== null) write({ ...row, state: error === null ? "applied" : "failed", error });
    },

    view() {
      const row = read();
      if (row === null) return null;
      return { at: new Date(row.at).toISOString(), state: row.state, error: row.error };
    },
  };
}
