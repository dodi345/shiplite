// @ts-check
// Baris authorized_keys user "deploy": satu key per app, dikunci ke perintah deploy app itu saja.
import fs from "node:fs";
import path from "node:path";
import { withLock } from "./lock.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */

const KEY_RE = /^(ssh-ed25519) ([A-Za-z0-9+/=]+)(?: .*)?$/;

/**
 * @param {string} name
 * @param {string} publicKey isi file .pub (ssh-ed25519 AAAA... komentar)
 * @param {string} deploySsh path skrip shiplite-deploy-ssh
 */
export function authorizedKeyLine(name, publicKey, deploySsh) {
  const match = KEY_RE.exec(publicKey.trim());
  if (match === null) throw new Error("public key harus ssh-ed25519");
  return `restrict,command="${deploySsh} ${name}" ${match[1]} ${match[2]} deploy-${name}`;
}

/**
 * Isi authorized_keys tanpa key milik app `name`.
 * @param {string} text
 * @param {string} name
 */
export function withoutAppKey(text, name) {
  const marker = ` deploy-${name}`;
  return text
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.endsWith(marker))
    .map((line) => `${line}\n`)
    .join("");
}

/**
 * Ubah authorized_keys user "deploy" secara atomik dan bergantian. Pemiliknya deploy:deploy sebelum menggantikan
 * berkas lama: sshd menolak berkas milik user lain, dan itu mematikan deploy semua app.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {(text: string) => string} change isi sekarang ("" kalau belum ada) → isi baru
 * @param {{ written?: () => void, failed?: () => void }} [hooks] dijalankan masih di dalam kunci: written sesudah
 *   berkas ditulis, failed kalau penulisannya gagal (error aslinya tetap diteruskan)
 */
export async function updateAuthorizedKeys(ctx, change, hooks = {}) {
  const { paths, sys } = ctx;
  const file = paths.deployAuthorizedKeys;
  fs.mkdirSync(path.dirname(paths.keysLock), { recursive: true, mode: 0o700 });
  const busy = () => "authorized_keys sedang diubah proses lain; coba lagi nanti";
  await withLock(paths.keysLock, "keys", { sys, waitMs: 60_000, busy }, async () => {
    const exists = fs.existsSync(file);
    const text = change(exists ? fs.readFileSync(file, "utf8") : "");
    // Belum ada dan tetap kosong: tidak ada yang perlu ditulis.
    if (!exists && text === "") return hooks.written?.();
    const tmp = `${file}.tmp`;
    try {
      // Folder ini milik user deploy, jadi .tmp bisa ditukar menjadi symlink kapan saja: dibuat baru (wx) langsung
      // dengan mode 600, dan chown -h. Tidak ada chmod lewat path, karena chmod mengikuti symlink.
      fs.rmSync(tmp, { force: true });
      fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
      must(sys.run, "chown", ["-h", "deploy:deploy", tmp]);
      fs.renameSync(tmp, file);
    } catch (error) {
      hooks.failed?.();
      throw error;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    hooks.written?.();
  });
}

/**
 * Baris known_hosts untuk GitHub Actions dari public host key server.
 * @param {string} hostKeyPub isi /etc/ssh/ssh_host_ed25519_key.pub
 */
export function hostKeyValue(hostKeyPub) {
  const [type, key] = hostKeyPub.trim().split(/\s+/);
  if (type !== "ssh-ed25519" || key === undefined) throw new Error("host key ed25519 tidak ditemukan");
  return `${type} ${key}`;
}
