// @ts-check
// Perintah admin cadangan sebagai fungsi yang mengembalikan data, dipakai CLI dan agent. Pertanyaan dan teks terminal
// ada di cli.js. Secret Access Key, kunci privat, dan kunci berkas tidak pernah masuk log atau pesan error.
import fs from "node:fs";
import path from "node:path";
import {
  BackupError,
  backupPlan,
  isBackupKey,
  listBackups,
  normalizeEndpoint,
  readBackupConfig,
  readBackupState,
  readSettings,
  restoreBackup,
  setupCommand,
  withBackupLock,
  writeBackupConfig,
  writeKeptSettings,
} from "./backup.js";
import { HEADER_LENGTH, MIN_FILE_LENGTH, parsePublic } from "./backup-crypto.js";
import { APP_LOCK_WAIT_MS, restartUnlocked, withAppLock } from "./deploy.js";
import { DeployError } from "./errors.js";
import { withLock } from "./lock.js";
import { isRegistered, listAppNames, readActiveManifest } from "./registry.js";
import { DEFAULT_RETENTION } from "./retention.js";
import { createS3, S3Error } from "./s3.js";
import { installedWorkers, startWorkers } from "./workers.js";

/** @typedef {import("./backup.js").BackupContext} BackupContext */
/** @typedef {import("./backup.js").BackupConfig} BackupConfig */
/** @typedef {import("./backup.js").BackupSecret} BackupSecret */
/** @typedef {{ endpoint: string, bucket: string, accessKeyId: string, secretAccessKey: string, region?: string }} Storage */

/** Lama pemulihan dan penyimpanan pengaturan menunggu pencadangan yang sedang berjalan. */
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
 * @param {import("./backup.js").KeptSettings | null} previous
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
 * Kunci publik, .env ikut, retensi, dan region yang dipakai lagi saat menghubungkan penyimpanan, juga setelah diputuskan;
 * null = belum pernah diatur.
 * @param {BackupContext} ctx
 */
export const previousSettings = ({ paths }) => readSettings(paths.backupConfig) ?? readSettings(paths.backupKept);

/**
 * Klien untuk penyimpanan yang sudah diatur.
 * @param {BackupContext} ctx
 */
export function openStorage(ctx) {
  const config = readBackupConfig(ctx.paths);
  if (config === null) throw new DeployError(`backup belum diatur: ${setupCommand(ctx.paths)}`);
  return (ctx.s3 ?? createS3)(config);
}

/**
 * Tes isian penyimpanan. Tidak menyimpan apa pun di server.
 * @param {BackupContext} ctx
 * @param {Storage} storage
 * @throws {DeployError | BackupError | S3Error}
 */
export async function testStorage(ctx, storage) {
  await roundTrip(ctx, { ...checkStorage(storage, previousSettings(ctx)), publicKey: "", includeEnv: true, retention: DEFAULT_RETENTION });
}

/** Batas satu permintaan saat pengguna menunggu hasil tes; pencadangan sendiri boleh lebih lama. */
const TEST_TIMEOUT_MS = 15_000;

/**
 * Unggah, daftar, unduh, dan hapus satu objek kecil.
 * @param {BackupContext} ctx
 * @param {BackupConfig} config
 */
async function roundTrip(ctx, config) {
  const s3 = ctx.s3?.(config) ?? createS3(config, { timeoutMs: TEST_TIMEOUT_MS });
  const testKey = `_setup-test/${ctx.sys.now().toISOString().replace(/[:.]/g, "-")}.txt`;
  const content = Buffer.from("shiplite backup-setup\n");
  let stored = false;
  try {
    await s3.putObject(testKey, content, "text/plain");
    stored = true;
    if (!(await s3.listObjects("_setup-test/")).some((o) => o.key === testKey)) throw new DeployError("objek tes tidak muncul di daftar bucket");
    if (!(await s3.getObject(testKey)).equals(content)) throw new DeployError("isi objek tes berbeda saat diunduh");
  } finally {
    try {
      await s3.deleteObject(testKey);
    } catch (error) {
      // Unggahan yang gagal tetap dicoba dihapus (jawabannya bisa hilang), tetapi kegagalannya tidak berarti apa-apa.
      if (stored) ctx.sys.log(`! objek tes tidak bisa dihapus (bucket lock?): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Masalah penyimpanan dengan kalimat tetap: pesan dari penyimpanan tidak diteruskan. @param {S3Error | DeployError} error */
function storageProblem(error) {
  if (!(error instanceof S3Error)) return "Berkas uji tidak dapat dibaca kembali dari penyimpanan.";
  const { status, code } = error;
  if (status === 0) return "Penyimpanan tidak dapat dihubungi dari server ini. Coba lagi nanti.";
  if (status === 404) return "Bucket tidak ditemukan. Periksa nama bucket.";
  if (status === 401 || status === 403 || code === "InvalidAccessKeyId") return "Penyimpanan menolak kunci akses. Periksa kunci dan izinnya (Object Read & Write).";
  return `Penyimpanan menjawab dengan galat (kode ${status}). Coba lagi nanti.`;
}

/**
 * Tes penyimpanan yang tersimpan, seperti saat menghubungkannya.
 * @param {BackupContext} ctx
 * @returns {Promise<{ ok: boolean, problem: string | null }>}
 */
export async function testStoredStorage(ctx) {
  let config;
  try {
    config = readBackupConfig(ctx.paths);
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    return { ok: false, problem: "Pengaturan penyimpanan di server ini rusak. Hubungkan lagi penyimpanan cadangan." };
  }
  if (config === null) return { ok: false, problem: "Penyimpanan cadangan belum dihubungkan." };
  try {
    await roundTrip(ctx, config);
    return { ok: true, problem: null };
  } catch (error) {
    if (!(error instanceof S3Error || error instanceof DeployError)) throw error;
    return { ok: false, problem: storageProblem(error) };
  }
}

/**
 * Ubah pengaturan penyimpanan sambil memegang kunci pencadangan: tidak bersamaan dengan pencadangan, pemulihan, atau
 * perubahan lain.
 * @param {BackupContext} ctx
 * @param {number} waitMs
 * @param {() => void} change
 */
function changeStorage({ paths, sys }, waitMs, change) {
  fs.mkdirSync(path.dirname(paths.backupLock), { recursive: true, mode: 0o700 });
  const busy = (/** @type {string} */ holder) => `${holder === "restore" ? "pemulihan" : "pencadangan"} sedang berjalan; coba lagi nanti`;
  return withLock(paths.backupLock, "backup", { sys, waitMs, busy }, async () => change());
}

/**
 * Hapus kredensial penyimpanan dari server ini; cadangan yang tersimpan tidak disentuh. Kunci publiknya tetap: dengan
 * kunci baru, cadangan sebelum dan sesudahnya membutuhkan kunci pemulihan yang berbeda. Ditolak selama pencadangan atau
 * pemulihan berjalan.
 * @param {BackupContext} ctx
 */
export async function disconnectStorage(ctx) {
  await changeStorage(ctx, 0, () => {
    const settings = readSettings(ctx.paths.backupConfig);
    if (settings !== null) writeKeptSettings(ctx.paths, settings);
    fs.rmSync(ctx.paths.backupConfig, { force: true });
  });
}

/**
 * @param {import("./backup.js").KeptSettings | null} previous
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
export async function writeStorage(ctx, storage, publicKey) {
  await changeStorage(ctx, BACKUP_LOCK_WAIT_MS, () => {
    const previous = previousSettings(ctx);
    writeBackupConfig(ctx.paths, {
      ...checkStorage(storage, previous),
      publicKey: choosePublicKey(previous, publicKey),
      includeEnv: previous?.includeEnv ?? true,
      retention: previous?.retention ?? DEFAULT_RETENTION,
    });
    fs.rmSync(ctx.paths.backupKept, { force: true });
  });
}

/**
 * Tes lalu simpan penyimpanan. Tes gagal = config lama tidak berubah.
 * @param {BackupContext} ctx
 * @param {Storage} storage
 * @param {string | null} publicKey null = pakai yang lama
 */
export async function saveStorage(ctx, storage, publicKey) {
  choosePublicKey(previousSettings(ctx), publicKey);
  await testStorage(ctx, storage);
  await writeStorage(ctx, storage, publicKey);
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
 * @returns {{ configured: false, publicKey?: string } | BackupOverview} publicKey: kunci dari penyimpanan yang diputuskan,
 *   dipakai lagi oleh saveStorage dengan publicKey null
 */
export function backupOverview(ctx) {
  const { paths, sys } = ctx;
  const config = readBackupConfig(paths);
  if (config === null) {
    const kept = readSettings(paths.backupKept);
    return kept === null ? { configured: false } : { configured: false, publicKey: kept.publicKey };
  }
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
