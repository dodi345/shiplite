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
  noteMissed,
  normalizeEndpoint,
  readBackupConfig,
  readBackupState,
  isBackedUp,
  readSettings,
  restoreBackup,
  runSpaceBackup,
  setupCommand,
  storageClient,
  withBackupLock,
  writeBackupConfig,
  writeKeptSettings,
} from "./backup.js";
import { HEADER_LENGTH, MIN_FILE_LENGTH, parsePublic } from "./backup-crypto.js";
import { notInBackup } from "./data-folders.js";
import { connectionsOf, databasesOfApp, readDatabases } from "./databases.js";
import { pruneDatabases, restoreVariables } from "./db-admin.js";
import { databasesOverview } from "./db-backup.js";
import { restorePackets } from "./db-sql.js";
import { APP_LOCK_WAIT_MS, restartUnlocked, withAppLock } from "./deploy.js";
import { DeployError } from "./errors.js";
import { LockBusyError, withLock } from "./lock.js";
import { isService } from "./manifest.js";
import { isRegistered, readActiveManifest } from "./registry.js";
import { DEFAULT_RETENTION } from "./retention.js";
import { S3Error } from "./s3.js";
import { remeasureDisk, requireDiskRoom, trySyncSpaceUnits } from "./space-units.js";
import { appsHere, appsWithoutSpace, inSpace, inSpaceOf, knownFrozen, MAIN_SPACE, readSpaces, spaceOf } from "./spaces.js";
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

const regionName = matching(/^(?:[a-z0-9][a-z0-9-]{0,39})?$/, "region: huruf kecil, angka, '-' (kosong = auto)");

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
  return storageClient(ctx, config);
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
  const s3 = storageClient(ctx, config, { timeoutMs: TEST_TIMEOUT_MS });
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
      if (stored) ctx.sys.log(`! objek tes tidak dapat dihapus (bucket lock?): ${error instanceof Error ? error.message : String(error)}`);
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

// ---- Semua ruang --------------------------------------------------------------------------

/**
 * Spaces in the order of the night. The unit has a time limit, so the last one can be cut off: the space whose last run
 * is oldest goes first, main on a tie. A space that did not finish although it went first had its turn.
 * @param {BackupContext} ctx
 */
function nightOrder({ paths }) {
  const turn = (/** @type {string} */ id) => {
    const { lastRun, firstAt } = readBackupState(inSpace({ paths }, id).paths);
    return Math.max(...[lastRun?.missed ? undefined : lastRun?.at, firstAt].map((at) => Date.parse(at ?? "") || 0));
  };
  return readSpaces(paths)
    .map((space) => ({ space, turn: turn(space.id) }))
    .sort((a, b) => a.turn - b.turn || Number(b.space.id === MAIN_SPACE) - Number(a.space.id === MAIN_SPACE))
    .map(({ space }) => space);
}

/** The databases on this server that count in the quota of a space, by user. @param {Pick<BackupContext, "paths">} ctx */
function madeUsers({ paths }) {
  try {
    return readDatabases(paths).filter(({ origin }) => origin === "created").flatMap(connectionsOf).map(({ user }) => user);
  } catch {
    return []; // pruneDatabases says what is wrong
  }
}

/**
 * Back up every space to its own storage, one after the other. A space without storage is skipped; one that fails does
 * not stop the next.
 * @param {BackupContext} ctx
 * @param {{ waitMs: number }} opts waitMs: for all spaces together, because the systemd unit has a time limit; only the
 *   time spent waiting for another backup or a restore counts
 * @returns {Promise<boolean>} false = something was not backed up; the log says what
 * @throws {Error} the list of spaces cannot be read; or, with one space, what runBackup throws
 */
export async function backupAllSpaces(ctx, { waitMs }) {
  const { log } = ctx.sys;
  const spaces = nightOrder(ctx);
  const several = spaces.length > 1;
  // Heals a change of the limits that was cut off, or that systemd did not take.
  await trySyncSpaceUnits(ctx);
  // The nightly measurement; first, because the backups may use up the time limit of the unit.
  for (const { id } of spaces) await remeasureDisk(ctx, id);
  // Also in a space without storage.
  for (const { id } of spaces) {
    const own = inSpace(ctx, id);
    const before = madeUsers(own);
    try {
      await pruneDatabases(own);
    } catch (error) {
      log(`! Database ruang ${id} belum dapat dirapikan: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The panel shows this measurement until the next night.
    const after = madeUsers(own);
    if (before.some((user) => !after.includes(user))) await remeasureDisk(ctx, id);
  }
  restorePackets(ctx);
  let left = waitMs;
  // Once a space has the lock, it only sleeps between two attempts to reach its storage.
  let isWaiting = false;
  /** @type {import("./system.js").System} */
  const sys = {
    ...ctx.sys,
    sleep: (ms) => {
      if (isWaiting) left -= ms;
      return ctx.sys.sleep(ms);
    },
  };
  // Only a space that really starts has its turn: one with broken settings would otherwise keep it from the next, always.
  let taken = !several;
  const takeTurn = () => {
    isWaiting = false;
    const isFirst = !taken;
    taken = true;
    return isFirst;
  };
  let ok = true;
  for (const space of spaces) {
    // Removed since the night began.
    if (!readSpaces(ctx.paths).some(({ id }) => id === space.id)) continue;
    const own = inSpace({ ...ctx, sys }, space.id);
    const title = `Ruang "${space.name}"`;
    const skipped = () => {
      // For main an unreadable file has always counted as not set up.
      if (readBackupConfig(own.paths) !== null || (space.id !== MAIN_SPACE && fs.existsSync(own.paths.backupConfig))) return false;
      log(`${several ? `${title}: ` : ""}Backup belum diatur (${setupCommand(own.paths)}); dilewati.`);
      return true;
    };
    try {
      if (skipped()) continue;
      if (several) log(`${title}:`);
      isWaiting = true;
      const done = await backupSpace(own, { waitMs: Math.max(0, left), takeTurn }).catch((error) => {
        // Penyimpanan bisa diputuskan selagi menunggu backup lain: bukan kegagalan.
        if (skipped()) return true;
        throw error;
      });
      if (!done) ok = false;
    } catch (error) {
      if (error instanceof LockBusyError) {
        try {
          noteMissed(own);
        } catch (second) {
          log(`! Malam yang terlewat di ruang ${space.id} tidak dapat dicatat: ${second instanceof Error ? second.message : String(second)}`);
        }
      }
      if (!several) throw error;
      ok = false;
      log(`✗ ${title}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return reportWithoutSpace(ctx) && ok;
}

/**
 * Back up the space whose connections ctx.paths has.
 * @param {BackupContext} ctx
 * @param {{ waitMs: number, takeTurn?: () => boolean }} opts of runBackup
 * @returns {Promise<boolean>} false = an app or a database was not backed up; the log says which
 */
export async function backupSpace(ctx, opts) {
  const results = await runSpaceBackup(ctx, opts);
  const { apps, databases, problem } = results;
  if (problem === null && Object.keys(apps).length + Object.keys(databases).length === 0) ctx.sys.log('Tidak ada yang dicadangkan. Isi "backup" di deploy.json aplikasi.');
  return isBackedUp(results);
}

/** Log the apps nobody backs up because their space is unknown. @param {BackupContext} ctx @returns {boolean} true = none */
export function reportWithoutSpace(ctx) {
  const lost = appsWithoutSpace(ctx.paths);
  for (const { app, problem } of lost) ctx.sys.log(`✗ ${app}: tidak dicadangkan, ${problem}`);
  return lost.length === 0;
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
 * @property {{ name: string, planned: boolean, reason: "static" | "no-backup" | null, last: import("./backup.js").AppBackupResult | null, unlisted: string[] }[]} apps
 *   unlisted: shared folders with data that "backup" does not name
 * @property {ReturnType<typeof databasesOverview>["databases"]} [databases] absent without databases, like `removed`
 * @property {ReturnType<typeof databasesOverview>["removed"]} [removed] databases that were removed and can be restored
 */

/**
 * Pengaturan (tanpa kredensial) dan hasil terakhir tiap app di ruang ini. Tidak menghubungi penyimpanan.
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
  /** @type {ReturnType<typeof databasesOverview>} */
  let ofDatabases = { databases: [], removed: [] };
  try {
    ofDatabases = databasesOverview(paths);
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    sys.log(`! daftar database tidak dapat dibaca: ${error.message}`); // the backups of the apps are shown all the same
  }
  return {
    configured: true,
    endpointHost: new URL(config.endpoint).host,
    bucket: config.bucket,
    region: config.region,
    publicKey: config.publicKey,
    includeEnv: config.includeEnv,
    retention: config.retention,
    nextRunAt: nextRun(sys).at,
    lastRun: state.lastRun && { at: state.lastRun.at, ok: state.lastRun.ok },
    apps: appsHere(paths).map((name) => {
      const planned = backupPlan(paths, name, config) !== null;
      const manifest = readActiveManifest(paths, name);
      const reason = planned ? null : manifest?.type === "static" ? "static" : "no-backup";
      return { name, planned, reason, last: state.apps[name] ?? null, unlisted: isService(manifest) ? notInBackup(manifest.shared, manifest.backup) : [] };
    }),
    ...(ofDatabases.databases.length > 0 && { databases: ofDatabases.databases }),
    ...(ofDatabases.removed.length > 0 && { removed: ofDatabases.removed }),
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
  // Not registered (any more): the storage the caller chose with ctx.
  const s3 = openStorage(isRegistered(ctx.paths, app) ? inSpaceOf(ctx, app) : ctx);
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
  if (!isRegistered(paths, app)) throw new DeployError(`aplikasi "${app}" belum terdaftar`);
  openStorage(inSpaceOf(ctx, app)); // belum diatur = ditolak sebelum menunggu kunci
  /** Set once the data was replaced. A restore that fails puts the old data back. @type {string | null} */
  let space = null;
  const work = async () => {
    const s3 = openStorage(inSpaceOf(ctx, app));
    const owner = spaceOf(paths, app);
    await requireDiskRoom(ctx, owner);
    databasesOfApp(inSpace(ctx, owner).paths, app); // a list that cannot be read stops this while the old data is still there
    const { key, restored, stamp, startNeeded } = await withBackupLock(ctx, "restore", BACKUP_LOCK_WAIT_MS, () =>
      restoreBackup(ctx, s3, app, which, secret, { withEnv: opts.withEnv }),
    );
    space = owner;
    sys.log(`✓ Dipulihkan dari ${path.basename(key)}: ${restored.join(", ")}`);
    // An old .env has the address and password its databases had then.
    let variables;
    try {
      variables = restoreVariables(ctx, app);
    } catch (error) {
      throw new BackupError(`Data sudah dipulihkan, tetapi ${app} tidak dijalankan karena variabel databasenya tidak dapat dipasang lagi: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (variables.length > 0) sys.log(`Variabel database dipasang lagi menurut database yang tertaut sekarang: ${variables.join(", ")}`);
    if (startNeeded) {
      try {
        await restartUnlocked({ ...ctx, name: app });
      } catch (error) {
        // "Data sudah dipulihkan, tapi": how the panel knows that the data was replaced (backup-outcome.ts).
        if (knownFrozen(paths, app)) throw new BackupError(`Data sudah dipulihkan, tetapi ${app} tidak dijalankan karena ruang dibekukan. Aplikasi ini berjalan lagi setelah ruangnya dicairkan.`);
        // Worker ikut dihentikan selama restore; restart baru menyalakannya setelah app sehat.
        const failed = startWorkers(sys, paths, app);
        const workers =
          installedWorkers(paths, app).length === 0
            ? ""
            : failed.length === 0
              ? "; worker dinyalakan lagi"
              : `; worker ${failed.join(", ")} gagal dinyalakan lagi`;
        const reason = error instanceof Error ? error.message : String(error);
        throw new BackupError(`${reason}\nData sudah dipulihkan, tetapi ${app} belum sehat${workers} (sudo shiplite status ${app}).`);
      }
      sys.log(`${app} berjalan lagi dan sehat ✅`);
    }
    return { key, restored, stamp, started: startNeeded };
  };
  try {
    return await withAppLock(ctx, app, "restore", APP_LOCK_WAIT_MS, work);
  } finally {
    // Also when the app does not start: the old data is still there, next to the restored data.
    if (space !== null) await remeasureDisk(ctx, space);
  }
}
