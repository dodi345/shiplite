// @ts-check
// Perintah admin cadangan sebagai fungsi yang mengembalikan data, dipakai CLI dan agent. Pertanyaan dan teks terminal
// ada di cli.js. Secret Access Key, kunci privat, dan kunci berkas tidak pernah masuk log atau pesan error.
import path from "node:path";
import {
  BackupError,
  backupPlan,
  isBackupKey,
  listBackups,
  normalizeEndpoint,
  readBackupConfig,
  readBackupState,
  restoreBackup,
  withBackupLock,
  writeBackupConfig,
} from "./backup.js";
import { HEADER_LENGTH, MIN_FILE_LENGTH, parsePublic } from "./backup-crypto.js";
import { APP_LOCK_WAIT_MS, restartUnlocked, withAppLock } from "./deploy.js";
import { DeployError } from "./errors.js";
import { isRegistered, listAppNames, readActiveManifest } from "./registry.js";
import { DEFAULT_RETENTION } from "./retention.js";
import { createS3 } from "./s3.js";
import { installedWorkers, startWorkers } from "./workers.js";

/** @typedef {import("./backup.js").BackupContext} BackupContext */
/** @typedef {import("./backup.js").BackupConfig} BackupConfig */
/** @typedef {import("./backup.js").BackupSecret} BackupSecret */
/** @typedef {{ endpoint: string, bucket: string, accessKeyId: string, secretAccessKey: string, region?: string }} Storage */

/** Lama pemulihan menunggu pencadangan yang sedang berjalan. */
const BACKUP_LOCK_WAIT_MS = 60_000;

// ---- Penyimpanan --------------------------------------------------------------------------

/** "?" tidak lolos pemeriksaan mana pun di bawah. @param {unknown} value */
const text = (value) => (typeof value === "string" ? value.trim() : "?");

/**
 * @param {RegExp} pattern
 * @param {string} message
 * @returns {(value: unknown) => string} melempar DeployError; isian yang salah tidak pernah disebut di pesannya
 */
const matching = (pattern, message) => (value) => {
  const trimmed = text(value);
  if (!pattern.test(trimmed)) throw new DeployError(message);
  return trimmed;
};

const regionName = matching(/^[a-z0-9-]{0,40}$/, "region: huruf kecil, angka, '-' (kosong = auto)");

/** Pemeriksa tiap isian penyimpanan; mengembalikan nilai yang sudah dirapikan. */
export const storageFields = {
  endpoint: (/** @type {unknown} */ value) => normalizeEndpoint(text(value)),
  bucket: matching(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, "nama bucket: huruf kecil, angka, '-' (3–63 karakter)"),
  accessKeyId: matching(/^[A-Za-z0-9]{16,128}$/, "Access Key ID tidak valid"),
  secretAccessKey: matching(/^[A-Za-z0-9/+=]{16,128}$/, "Secret Access Key tidak valid"),
  region: (/** @type {unknown} */ value) => regionName(value) || "auto",
};

/**
 * Isian yang sudah diperiksa. Tanpa region: region lama dipakai lagi kalau endpoint-nya sama, selain itu "auto".
 * @param {Storage} storage
 * @param {BackupConfig | null} previous
 */
function checkStorage(storage, previous) {
  const endpoint = storageFields.endpoint(storage?.endpoint);
  return {
    endpoint,
    bucket: storageFields.bucket(storage?.bucket),
    accessKeyId: storageFields.accessKeyId(storage?.accessKeyId),
    secretAccessKey: storageFields.secretAccessKey(storage?.secretAccessKey),
    region: storageFields.region(storage?.region ?? (previous?.endpoint === endpoint ? previous.region : "auto")),
  };
}

/**
 * Config yang sedang dipakai; null kalau belum ada atau rusak (boleh ditimpa).
 * @param {BackupContext} ctx
 */
export function previousConfig(ctx) {
  try {
    return readBackupConfig(ctx.paths);
  } catch {
    return null;
  }
}

/**
 * Klien untuk penyimpanan yang sudah diatur.
 * @param {BackupContext} ctx
 */
export function openStorage(ctx) {
  const config = readBackupConfig(ctx.paths);
  if (config === null) throw new DeployError("backup belum diatur: sudo shiplite backup-setup");
  return (ctx.s3 ?? createS3)(config);
}

/**
 * Unggah, daftar, unduh, dan hapus satu objek kecil. Tidak menyimpan apa pun di server.
 * @param {BackupContext} ctx
 * @param {Storage} storage
 * @throws {DeployError | BackupError | import("./s3.js").S3Error}
 */
export async function testStorage(ctx, storage) {
  const s3 = (ctx.s3 ?? createS3)({ ...checkStorage(storage, previousConfig(ctx)), publicKey: "", includeEnv: true, retention: DEFAULT_RETENTION });
  const testKey = `_setup-test/${ctx.sys.now().toISOString().replace(/[:.]/g, "-")}.txt`;
  const content = Buffer.from("shiplite backup-setup\n");
  await s3.putObject(testKey, content, "text/plain");
  if (!(await s3.listObjects("_setup-test/")).some((o) => o.key === testKey)) throw new DeployError("objek tes tidak muncul di daftar bucket");
  if (!(await s3.getObject(testKey)).equals(content)) throw new DeployError("isi objek tes berbeda saat diunduh");
  try {
    await s3.deleteObject(testKey);
  } catch (error) {
    ctx.sys.log(`! objek tes tidak bisa dihapus (bucket lock?): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * @param {BackupConfig | null} previous
 * @param {string | null} publicKey
 */
function choosePublicKey(previous, publicKey) {
  if (publicKey === null) {
    if (previous === null) throw new DeployError("belum ada konfigurasi cadangan sebelumnya; kunci publik wajib diisi");
    return previous.publicKey;
  }
  parsePublic(publicKey);
  return publicKey.trim();
}

/**
 * Simpan penyimpanan tanpa tes koneksi: untuk pemanggil yang baru saja menjalankan testStorage. Pengaturan lain dari
 * config lama (.env ikut, retensi) dipertahankan.
 * @param {BackupContext} ctx
 * @param {Storage} storage
 * @param {string | null} publicKey null = pakai yang lama
 */
export function writeStorage(ctx, storage, publicKey) {
  const previous = previousConfig(ctx);
  writeBackupConfig(ctx.paths, {
    ...checkStorage(storage, previous),
    publicKey: choosePublicKey(previous, publicKey),
    includeEnv: previous?.includeEnv ?? true,
    retention: previous?.retention ?? DEFAULT_RETENTION,
  });
}

/**
 * Tes lalu simpan penyimpanan. Tes gagal = config lama tidak berubah.
 * @param {BackupContext} ctx
 * @param {Storage} storage
 * @param {string | null} publicKey null = pakai yang lama
 */
export async function saveStorage(ctx, storage, publicKey) {
  choosePublicKey(previousConfig(ctx), publicKey);
  await testStorage(ctx, storage);
  writeStorage(ctx, storage, publicKey);
}

// ---- Status -------------------------------------------------------------------------------

/**
 * Jadwal cadangan berikutnya dari timer systemd.
 * @param {import("./system.js").System} sys
 * @returns {{ text: string, at: string | null }} text: apa adanya dari systemctl (jam server); at: waktu ISO, null =
 *   tidak diketahui
 */
export function nextRun(sys) {
  const result = sys.run("systemctl", ["show", "shiplite-backup.timer", "-p", "NextElapseUSecRealtime", "--value"]);
  const text = result.stdout.trim();
  // "Wed 2026-12-23 03:00:00 WIB": singkatan zona tidak bisa dibaca Date, tapi zonanya sama dengan proses ini.
  const match = result.status === 0 ? /\b(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\b/.exec(text) : null;
  return { text, at: match && new Date(`${match[1]}T${match[2]}`).toISOString() };
}

/**
 * @typedef {object} BackupOverview
 * @property {true} configured
 * @property {string} endpointHost
 * @property {string} bucket
 * @property {string} region
 * @property {string} publicKey
 * @property {boolean} includeEnv
 * @property {import("./retention.js").RetentionPolicy} retention
 * @property {string | null} nextRunAt waktu ISO
 * @property {{ at: string, ok: boolean } | null} lastRun
 * @property {{ name: string, planned: boolean, reason: "static" | "no-backup" | null, last: import("./backup.js").AppBackupResult | null }[]} apps
 */

/**
 * Pengaturan (tanpa kredensial) dan hasil terakhir tiap app. Tidak menghubungi penyimpanan.
 * @param {BackupContext} ctx
 * @returns {{ configured: false } | BackupOverview}
 */
export function backupOverview(ctx) {
  const { paths, sys } = ctx;
  const config = readBackupConfig(paths);
  if (config === null) return { configured: false };
  const state = readBackupState(paths);
  return {
    configured: true,
    endpointHost: new URL(config.endpoint).host,
    bucket: config.bucket,
    region: config.region,
    publicKey: config.publicKey,
    includeEnv: config.includeEnv,
    retention: config.retention,
    nextRunAt: nextRun(sys).at,
    lastRun: state.lastRun,
    apps: listAppNames(paths).map((name) => {
      const planned = backupPlan(paths, name, config) !== null;
      const reason = planned ? null : readActiveManifest(paths, name)?.type === "static" ? "static" : "no-backup";
      return { name, planned, reason, last: state.apps[name] ?? null };
    }),
  };
}

// ---- Satu cadangan ------------------------------------------------------------------------

/**
 * Kepala satu berkas cadangan (tidak rahasia); peramban menghitung kunci berkas itu darinya. Berkasnya tidak diunduh.
 * @param {BackupContext} ctx
 * @param {string} app
 * @param {string} key kunci objek lengkap
 * @returns {Promise<string>} base64 dari 48 byte
 */
export async function backupHeader(ctx, app, key) {
  if (!isBackupKey(app, key)) throw new BackupError("berkas cadangan ini bukan milik aplikasi tersebut");
  const s3 = openStorage(ctx);
  const found = (await listBackups(s3, app)).find((b) => b.key === key);
  if (!found) throw new BackupError("berkas cadangan tidak ditemukan");
  const header = found.size < MIN_FILE_LENGTH ? null : await s3.getRange(key, 0, HEADER_LENGTH - 1);
  if (header?.length !== HEADER_LENGTH) throw new BackupError("berkas cadangan terlalu pendek atau rusak");
  return header.toString("base64");
}

/**
 * Pulihkan data app, lalu nyalakan lagi sampai sehat (hanya app service yang punya versi aktif). Satu kunci app dari
 * data diganti sampai app sehat: tidak ada deploy atau restart di antaranya. Selama data diganti, kunci pencadangan
 * ikut dipegang.
 * @param {BackupContext & Omit<import("./deploy.js").DeployOptions, "paths" | "sys">} ctx
 * @param {string} app
 * @param {string} which "latest", kunci objek, atau nama berkas; dengan fileKey hanya kunci objek
 * @param {BackupSecret} secret
 * @param {{ withEnv: boolean }} opts
 * @returns {Promise<{ key: string, restored: string[], stamp: string, started: boolean }>}
 */
export async function restoreAndStart(ctx, app, which, secret, opts) {
  const { paths, sys } = ctx;
  if (!isRegistered(paths, app)) throw new DeployError(`app "${app}" belum terdaftar`);
  const s3 = openStorage(ctx);
  return withAppLock(ctx, app, "restore", APP_LOCK_WAIT_MS, async () => {
    const { key, restored, stamp, startNeeded } = await withBackupLock(ctx, "restore", BACKUP_LOCK_WAIT_MS, () =>
      restoreBackup(ctx, s3, app, which, secret, { withEnv: opts.withEnv }),
    );
    sys.log(`✓ Dipulihkan dari ${path.basename(key)}: ${restored.join(", ")}`);
    if (startNeeded) {
      try {
        await restartUnlocked({ ...ctx, name: app });
      } catch (error) {
        // Worker ikut dihentikan selama restore; restart baru menyalakannya setelah app sehat.
        const failed = startWorkers(sys, paths, app);
        const workers =
          installedWorkers(paths, app).length === 0
            ? ""
            : failed.length === 0
              ? "; worker dinyalakan lagi"
              : `; worker ${failed.join(", ")} gagal dinyalakan lagi`;
        const reason = error instanceof Error ? error.message : String(error);
        throw new BackupError(`${reason}\nData sudah dipulihkan, tapi ${app} belum sehat${workers} (sudo shiplite status ${app}).`);
      }
      sys.log(`${app} jalan lagi dan sehat ✅`);
    }
    return { key, restored, stamp, started: startNeeded };
  });
}
