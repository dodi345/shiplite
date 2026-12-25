import type { AuditEntry } from "../api";

// Aksi di Riwayat dengan kata yang sama seperti tombolnya. Kuncinya dari audit() di panel/src/http.

const ACTIONS = new Map([
  ["login", "Masuk"],
  ["logout", "Keluar"],
  ["setup", "Siapkan akun"],
  ["unlock", "Buka akses variabel dan perintah"],
  ["app-register", "Tambah aplikasi"],
  ["app-rotate-key", "Buat kunci deployment baru"],
  ["app-remove", "Hapus aplikasi"],
  ["app-exec", "Jalankan perintah"],
  ["restart", "Mulai ulang"],
  ["rollback", "Kembalikan versi sebelumnya"],
  ["env-set", "Ubah variabel"],
  ["env-unset", "Hapus variabel"],
  ["job-stop", "Hentikan proses"],
  ["dns-setup", "Ganti token Cloudflare"],
  ["dns-sync", "Sinkronkan DNS"],
  ["dns-origin", "Pindahkan domain ke server ini"],
  ["backup-setup", "Ubah penyimpanan cadangan"],
  ["backup-now", "Cadangkan"],
  ["backup-verify", "Periksa cadangan"],
  ["backup-restore", "Pulihkan cadangan"],
  ["domain-mode", "Ubah mode domain"],
  ["github-start", "Mulai menghubungkan GitHub"],
  ["github-finish", "Hubungkan GitHub"],
  ["github-setup", "Siapkan repositori"],
  ["github-disconnect", "Putuskan GitHub"],
  ["dns-disconnect", "Putuskan Cloudflare"],
  ["backup-disconnect", "Putuskan penyimpanan cadangan"],
  ["runtime-add", "Pasang runtime"],
  ["runtime-update", "Perbarui runtime"],
  ["runtime-remove", "Hapus runtime"],
  ["user-add", "Tambah pengguna"],
  ["user-reset", "Atur ulang pengguna"],
  ["user-remove", "Hapus pengguna"],
  ["user-role", "Ubah peran pengguna"],
  ["space-create", "Buat ruang"],
  ["space-update", "Ganti nama ruang"],
  ["space-limits", "Ubah jatah ruang"],
  ["space-member-add", "Tambah anggota ruang"],
  ["space-member-remove", "Keluarkan anggota ruang"],
  ["space-domain-allow", "Izinkan domain untuk ruang"],
  ["space-domain-disallow", "Cabut izin domain dari ruang"],
  ["space-freeze", "Bekukan ruang"],
  ["space-unfreeze", "Cairkan ruang"],
  ["space-remove", "Hapus ruang"],
  ["app-move", "Pindahkan aplikasi ke ruang lain"],
  ["db-install", "Pasang layanan database"],
  ["db-uninstall", "Lepas layanan database"],
  ["db-tools", "Pasang alat database"],
  ["db-create", "Buat database"],
  ["db-connect", "Hubungkan database"],
  ["db-link", "Tautkan database ke aplikasi"],
  ["db-unlink", "Lepas tautan database"],
  ["db-update", "Ubah database"],
  ["db-limit", "Ubah batas koneksi database"],
  ["db-reveal", "Tampilkan alamat database"],
  ["db-forget", "Lepaskan database"],
  ["db-remove", "Hapus database"],
  ["db-backup", "Cadangkan database"],
  ["db-verify", "Periksa cadangan database"],
  ["db-restore", "Pulihkan database"],
  ["db-import", "Impor ke database"],
  ["db-switch", "Pakai kembali database sebelumnya"],
  ["db-password", "Ganti kata sandi database"],
  ["notifications", "Ubah notifikasi"],
  ["telegram-test", "Kirim pesan uji ke Telegram"],
  ["discord-test", "Kirim pesan uji ke Discord"],
  ["pintu", "Akses panel berubah"],
  ["pintu-domain", "Ubah domain panel"],
  ["pintu-access", "Ubah Cloudflare Access"],
  ["pintu-ip", "Ubah akses melalui alamat IP"],
  ["pintu-tunnel", "Ubah alamat sementara"],
]);

export const auditTitle = (action: string): string => ACTIONS.get(action) ?? action;

/** Cari di semua yang tampil di barisnya; `failedOnly` = hanya yang gagal. */
export function searchAudit<Row extends Omit<AuditEntry, "at" | "id">>(
  rows: Row[],
  text: string,
  failedOnly: boolean,
): Row[] {
  const wanted = text.trim().toLowerCase();
  return rows.filter((row) => {
    if (failedOnly && row.ok) return false;
    return [auditTitle(row.action), row.target, row.username, row.cfEmail, row.ip, row.detail].some(
      (value) => (value ?? "").toLowerCase().includes(wanted),
    );
  });
}
