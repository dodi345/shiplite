// @ts-check
// Kunci antarproses lewat berkas: satu pemegang, yang lain menunggu atau ditolak. Isi berkas {pid, start, kind};
// pemegang yang prosesnya sudah mati (atau pid-nya dipakai proses lain) diambil alih.
import crypto from "node:crypto";
import fs from "node:fs";
import { DeployError } from "./errors.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {"deploy"|"rollback"|"restart"|"env"|"remove"|"restore"|"runtime"|"backup"|"keys"|"job"|"dns"|"github"|"space"|"move"|"database"} LockKind */

/** Jeda antara dua percobaan. */
const RETRY_MS = 500;

export class LockBusyError extends DeployError {
  /**
   * @param {string} message
   * @param {LockKind} holder
   */
  constructor(message, holder) {
    super(message);
    this.name = "LockBusyError";
    /** @type {LockKind} */
    this.holder = holder;
  }
}

/** @param {unknown} error @param {string} code */
const hasCode = (error, code) => /** @type {NodeJS.ErrnoException} */ (error)?.code === code;

/** @param {string} file @returns {string | null} null = tidak ada */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/**
 * Waktu mulai proses (kolom 22 /proc/<pid>/stat), null kalau tidak bisa dibaca. Nama proses di kolom 2 bisa berisi
 * spasi dan kurung, jadi kolom dihitung dari ")" terakhir.
 * @param {number} pid
 */
function startOf(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  } catch {
    return null;
  }
}

/** @param {number} pid */
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}

/** This process, for a record that must not outlive it (stillRuns). */
export const thisProcess = () => ({ pid: process.pid, start: startOf(process.pid) });

/**
 * Does the process written down by thisProcess still run? Its number may be in use by another one now.
 * @param {any} owner
 */
export function stillRuns(owner) {
  if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || !pidExists(owner.pid)) return false;
  const start = startOf(owner.pid);
  return typeof owner.start !== "number" || start === null || start === owner.start;
}

/**
 * Jenis pemegang yang masih hidup; null = sisa proses mati atau isi rusak.
 * @param {string} text isi berkas kunci
 * @returns {LockKind | null}
 */
function liveHolder(text) {
  /** @type {any} */
  let holder;
  try {
    holder = JSON.parse(text);
  } catch {
    return null;
  }
  // Shiplite 0.3 hanya menulis pid, dan hanya untuk deploy dan rollback.
  if (typeof holder === "number") holder = { pid: holder, start: null, kind: "deploy" };
  return stillRuns(holder) ? holder.kind : null;
}

/** What the lock is held for now; null = free, or left by a dead process. @param {string} file */
export function lockHolder(file) {
  const text = readOrNull(file);
  return text === null ? null : liveHolder(text);
}

/** Nama berkas di samping kunci yang tidak dipakai proses lain. @param {string} file */
const beside = (file) => `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

/**
 * Buat berkas kunci yang isinya langsung lengkap (tulis di samping, lalu link).
 * @param {string} file
 * @param {string} text
 * @returns {boolean} false = sudah ada pemegangnya
 */
function create(file, text) {
  const tmp = beside(file);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.linkSync(tmp, file);
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Singkirkan sisa proses mati. Hanya satu penunggu yang boleh menyingkirkan satu sisa (berkas klaim, namanya dari isi
 * sisa itu), dan isinya dibaca ulang setelah klaim didapat: tanpa itu, kunci baru milik penunggu yang lebih cepat bisa
 * ikut terambil. Proses yang tidak mengenal klaim (deploy 0.3 yang masih jalan saat update) tetap bisa menyela, jadi
 * yang terambil dicek lagi dan dikembalikan kalau ternyata bukan sisa tadi.
 * @param {string} file
 * @param {string} stale isi yang tadi dinilai basi
 * @param {string} mine isi berkas kunci proses ini
 * @returns {LockKind | null} null = ada kemajuan, kunci bisa dicoba lagi; selain itu jenis proses hidup yang sedang
 *   memegang klaim (sebentar lagi memegang kuncinya)
 */
function removeStale(file, stale, mine) {
  const claim = `${file}.${crypto.createHash("sha256").update(stale).digest("hex").slice(0, 12)}`;
  if (!create(claim, mine)) {
    const text = readOrNull(claim);
    if (text === null) return null;
    return liveHolder(text) ?? removeStale(claim, text, mine);
  }
  const aside = beside(file);
  try {
    if (readOrNull(file) !== stale) return null;
    fs.renameSync(file, aside);
    if (fs.readFileSync(aside, "utf8") !== stale) fs.linkSync(aside, file);
  } catch (error) {
    if (!hasCode(error, "ENOENT") && !hasCode(error, "EEXIST")) throw error;
  } finally {
    fs.rmSync(aside, { force: true });
    fs.rmSync(claim, { force: true });
  }
  return null;
}

/**
 * Jalankan fn sambil memegang kunci. Dicoba tiap 500 ms sampai waitMs habis (0 = sekali); lama tunggu dihitung dari
 * jumlah sleep, bukan jam server. Folder berkas kunci harus sudah ada.
 * @template T
 * @param {string} file
 * @param {LockKind} kind
 * @param {{ sys: System, waitMs: number, rejectKinds?: LockKind[], busy: (holder: LockKind) => string }} opts
 *   rejectKinds: pemegang jenis ini langsung ditolak tanpa menunggu
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withLock(file, kind, opts, fn) {
  const mine = JSON.stringify({ ...thisProcess(), kind });
  let waited = 0;
  for (;;) {
    const text = readOrNull(file);
    if (text === null) {
      if (create(file, mine)) break;
      continue;
    }
    const holder = liveHolder(text) ?? removeStale(file, text, mine);
    if (holder === null) continue;
    if (waited >= opts.waitMs || opts.rejectKinds?.includes(holder)) throw new LockBusyError(opts.busy(holder), holder);
    await opts.sys.sleep(RETRY_MS);
    waited += RETRY_MS;
  }
  try {
    return await fn();
  } finally {
    if (readOrNull(file) === mine) fs.rmSync(file, { force: true });
  }
}
