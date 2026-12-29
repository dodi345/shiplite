// @ts-check
// Baris authorized_keys user "deploy": satu key per app, dikunci ke perintah deploy app itu saja.
import fs from "node:fs";
import path from "node:path";
import { DeployError } from "./errors.js";
import { withLock } from "./lock.js";
import { isRegistered } from "./registry.js";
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

/** Lines that pass `keep`; empty lines are dropped. @param {string} text @param {(line: string) => boolean} keep */
const filterLines = (text, keep) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "" && keep(line))
    .map((line) => `${line}\n`)
    .join("");

/**
 * Isi authorized_keys tanpa key milik app `name`.
 * @param {string} text
 * @param {string} name
 */
export function withoutAppKey(text, name) {
  const marker = ` deploy-${name}`;
  return filterLines(text, (line) => !line.endsWith(marker));
}

/**
 * New deployment key. ssh-keygen can only write to a file, so the file goes in a root-only (700) folder on tmpfs and is
 * deleted at once; the private key exists only in the return value.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} name
 */
export function generateAppKey({ paths, sys }, name) {
  // The parent also holds the agent sockets, so their group must still be able to pass through it.
  fs.mkdirSync(path.dirname(paths.jobSecrets), { recursive: true, mode: 0o755 });
  fs.mkdirSync(paths.jobSecrets, { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(path.join(paths.jobSecrets, "key-"));
  try {
    const keyFile = path.join(tmp, "key");
    must(sys.run, "ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `deploy-${name}`, "-f", keyFile]);
    return { privateKey: fs.readFileSync(keyFile, "utf8"), publicKey: fs.readFileSync(`${keyFile}.pub`, "utf8") };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Run fn while holding the authorized_keys lock. Registration, removal, and repository bindings also take turns here.
 * @template T
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withKeysLock({ paths, sys }, fn) {
  fs.mkdirSync(path.dirname(paths.keysLock), { recursive: true, mode: 0o700 });
  const busy = () => "authorized_keys sedang diubah proses lain; coba lagi nanti";
  return withLock(paths.keysLock, "keys", { sys, waitMs: 60_000, busy }, async () => fn());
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
  await withKeysLock(ctx, () => {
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
 * Change the keys of one app that is still registered.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} name
 * @param {string} publicKey
 * @param {(text: string, line: string) => string} change line: the authorized_keys line for publicKey
 */
function changeAppKey(ctx, name, publicKey, change) {
  const line = authorizedKeyLine(name, publicKey, ctx.paths.deploySsh);
  return updateAuthorizedKeys(ctx, (text) => {
    // Removed while waiting for the lock: do not grant a key again.
    if (!isRegistered(ctx.paths, name)) throw new DeployError(`aplikasi "${name}" belum terdaftar`);
    return change(text, line);
  });
}

/** This process's own key was revoked by a newer rotation, so what it stored elsewhere no longer works. */
export class KeyReplacedError extends DeployError {}

/** Add a key; the old ones stay valid. @param {{ paths: PlatformPaths, sys: System }} ctx @param {string} name @param {string} publicKey */
export const addAppKey = (ctx, name, publicKey) =>
  changeAppKey(ctx, name, publicKey, (text, line) => `${filterLines(text, (other) => other !== line)}${line}\n`);

/**
 * Revoke all other keys of this app. A key that is no longer listed is never added back.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} name
 * @param {string} publicKey
 * @returns {Promise<void>}
 * @throws {KeyReplacedError} revoked meanwhile, by a rotation from the terminal
 */
export const keepOnlyAppKey = (ctx, name, publicKey) =>
  changeAppKey(ctx, name, publicKey, (text, line) => {
    if (!text.split("\n").includes(line)) {
      throw new KeyReplacedError(`kunci deployment aplikasi "${name}" baru saja diganti dari terminal, jadi kunci dari proses ini tidak berlaku. Tempelkan kunci dari terminal ke secret DEPLOY_SSH_KEY di GitHub, atau ganti kunci sekali lagi dari panel`);
    }
    return `${withoutAppKey(text, name)}${line}\n`;
  });

/** Revoke a single key. @param {{ paths: PlatformPaths, sys: System }} ctx @param {string} name @param {string} publicKey */
export const dropAppKey = (ctx, name, publicKey) =>
  changeAppKey(ctx, name, publicKey, (text, line) => filterLines(text, (other) => other !== line));

/**
 * Baris known_hosts untuk GitHub Actions dari public host key server.
 * @param {string} hostKeyPub isi /etc/ssh/ssh_host_ed25519_key.pub
 */
export function hostKeyValue(hostKeyPub) {
  const [type, key] = hostKeyPub.trim().split(/\s+/);
  if (type !== "ssh-ed25519" || key === undefined) throw new Error("host key ed25519 tidak ditemukan");
  return `${type} ${key}`;
}
