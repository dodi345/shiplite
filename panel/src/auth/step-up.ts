import type { Store, User } from "../store.js";
import { verifyTotp } from "./totp.js";

// Kode 2FA untuk satu aksi berisiko (di luar login). Hitungan gagal disimpan di database, supaya me-restart panel
// tidak mengosongkannya.

const MAX_FAILURES = 5;

export type StepUp = { ok: true } | { ok: false; status: 400 | 401 | 403 | 429; error: string };

/**
 * Periksa `code` milik pengguna sesi ini. Sengaja sinkron: dari pemeriksaan hitungan sampai pencatatan tidak boleh ada
 * `await`, supaya permintaan bersamaan tidak lolos semua. Baca body permintaan sebelum memanggilnya.
 */
export function createStepUp(deps: {
  store: Store;
  now: () => number;
}): (user: User, sessionToken: string, code: unknown) => StepUp {
  const { store } = deps;
  const wrong: StepUp = { ok: false, status: 403, error: "Kode 2FA salah." };
  const used: StepUp = {
    ok: false,
    status: 403,
    error: "Kode ini sudah digunakan. Tunggu kode berikutnya.",
  };

  return (user, sessionToken, code) => {
    // Sesi bisa berakhir saat body dibaca (logout, gagal kelima dari permintaan lain, 2FA diatur ulang).
    if (store.findSession(sessionToken)?.userId !== user.id)
      return { ok: false, status: 401, error: "Sesi Anda sudah berakhir. Silakan masuk kembali." };
    if (store.countCodeFailures(user.id) >= MAX_FAILURES)
      return {
        ok: false,
        status: 429,
        error: "Terlalu banyak kode 2FA yang salah. Coba lagi dalam 15 menit.",
      };

    // Bukan 6 angka = bukan tebakan: ditolak tanpa dihitung.
    const text = typeof code === "string" ? code.trim() : "";
    if (!/^\d{6}$/.test(text))
      return { ok: false, status: 400, error: "Kode 2FA terdiri dari 6 angka." };
    const step = verifyTotp(user.totpSecret, text, deps.now(), user.totpLastStep);
    // Kode benar tidak mengosongkan hitungan: cookie curian berbagi sesi dengan pemilik yang terus memakai kodenya.
    if (step !== null) return store.consumeTotpStep(user.id, step) ? { ok: true } : used;
    if (verifyTotp(user.totpSecret, text, deps.now(), null) !== null) return used;
    if (store.addCodeFailure(user.id) < MAX_FAILURES) return wrong;
    store.deleteSession(sessionToken);
    return {
      ok: false,
      status: 401,
      error: "Kode 2FA salah 5 kali. Sesi Anda diakhiri; silakan masuk kembali.",
    };
  };
}
