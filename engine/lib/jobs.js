// @ts-check
// Pekerjaan panjang dari panel: catatan dan log di /var/lib/shiplite/jobs/<id>/, dikerjakan bin/shiplite-job di unit
// systemd sementara, supaya tidak ikut mati bersama panel atau agent. Satu pekerjaan pada satu waktu.
//
//   job.json   catatan + argumen; ditulis atomik. Satu-satunya sumber status: keluaran perintah hanya masuk log.
//   log.<n>    potongan log 512 KiB; hanya dua terakhir yang disimpan
//   stop       penanda dari stopJob
//
// Kunci berkas cadangan tidak pernah masuk ke sini: lewat /run/shiplite/jobs/<id> (tmpfs), dihapus sebelum kerja dimulai.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removeApp } from "./app-admin.js";
import { splitCommand } from "./argv.js";
import { isBackupKey, removeWork, runBackup, verifyBackup } from "./backup.js";
import { openStorage, restoreAndStart } from "./backup-admin.js";
import { checkFileKey } from "./backup-crypto.js";
import { originMoveLines, readDnsConfig } from "./dns.js";
import { moveOrigins, originPlan, syncDns } from "./dns-admin.js";
import { DeployError } from "./errors.js";
import { API_ENV } from "./github.js";
import { removeRepoSecrets, setupRepo } from "./github-setup.js";
import { withLock } from "./lock.js";
import { isService } from "./manifest.js";
import { PANEL_NAME } from "./panel.js";
import { appPaths, isRegistered, listAppNames, readActiveManifest, readAppOrigin, readSetupRecord } from "./registry.js";
import { parseRuntime, runtimeLabel } from "./runtime.js";
import { addRuntime, removeRuntime, updateRuntime } from "./runtime-install.js";
import { realStream } from "./system.js";
import { appRunArgs, installedWorkers, workerUnit } from "./workers.js";

/** @typedef {"app-remove"|"github-setup"|"app-exec"|"dns-sync"|"dns-origin"|"backup-now"|"backup-verify"|"backup-restore"|"runtime-add"|"runtime-update"|"runtime-remove"} JobType */
/** @typedef {{ id: string, type: JobType, target: string | null, actor: string, startedAt: string, finishedAt: string | null, status: "running"|"ok"|"failed"|"stopped"|"lost", error: string | null }} JobView */
/** @typedef {JobView & { args: any }} JobRecord isi job.json; args bisa memuat perintah app, jadi tidak pernah dikembalikan */
/**
 * @typedef {import("./runtime-install.js").RuntimeContext & import("./backup.js").BackupContext & {
 *   stream?: import("./system.js").Stream,
 * }} JobContext
 */

export const JOB_ID_RE = /^\d{14}-[0-9a-f]{6}$/;

const SEGMENT_BYTES = 512 * 1024;
const KEEP_SEGMENTS = 2;
/** Potongan log terbesar dalam satu jawaban readJob. */
const CHUNK_BYTES = 64 * 1024;
const KEEP_JOBS = 50;
/** Keluaran perintah app bisa memuat rahasia, jadi tidak disimpan lebih lama dari ini. */
const EXEC_LOG_MS = 24 * 3_600_000;
/** Unit yang baru dinyalakan belum tentu sudah terlihat oleh systemctl. */
const START_GRACE_MS = 10_000;
const EXEC_LIMIT_SEC = 600;
const MAX_COMMAND = 2000;
const MAX_ERROR = 2000;
const TIMED_OUT = "melewati batas waktu";
const TERMINATED = "dihentikan sebelum selesai (server dimatikan atau layanannya dihentikan)";
/** SIGTERM paling awal sekian sebelum batas unit masih dianggap karena batas waktu. */
const LIMIT_TOLERANCE_MS = 5_000;
/** Jawaban `systemctl is-active` untuk unit yang sudah tidak ada. `deactivating` masih membereskan pekerjaannya. */
const GONE = new Set(["inactive", "failed", "unknown"]);

const jobUnit = (/** @type {string} */ id) => `shiplite-job-${id}`;
const execUnit = (/** @type {string} */ id) => `shiplite-exec-${id}`;

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
/** @param {unknown} error @param {string} code */
const hasCode = (error, code) => /** @type {NodeJS.ErrnoException} */ (error)?.code === code;
/** Untuk pembersihan: kegagalannya tidak boleh menghalangi langkah berikutnya. @param {() => void} step */
function attempt(step) {
  try {
    step();
  } catch {
    // sengaja diabaikan
  }
}

// ---- Jenis pekerjaan ----------------------------------------------------------------------

const ARG_TYPES = {
  boolean: { js: "boolean", text: "true atau false" },
  flag: { js: "boolean", text: "true atau false" },
  string: { js: "string", text: "teks" },
  version: { js: "string", text: "teks" },
  number: { js: "number", text: "angka" },
  object: { js: "object", text: "objek" },
};

/**
 * Arguments with exactly the known fields.
 * @param {unknown} args
 * @param {Record<string, "boolean" | "string" | "version" | "flag" | "number" | "object">} known version: text, or
 *   absent (Go); flag: true or false, absent = false
 * @returns {Record<string, any>}
 */
function fields(args, known) {
  const given = args ?? {};
  if (typeof given !== "object" || Array.isArray(given)) throw new DeployError("argumen pekerjaan harus berupa objek");
  const raw = /** @type {Record<string, unknown>} */ (given);
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(known, key)) throw new DeployError(`argumen pekerjaan tidak dikenal: ${key.slice(0, 40)}`);
  }
  /** @type {Record<string, any>} */
  const result = {};
  for (const [key, type] of Object.entries(known)) {
    const value = raw[key];
    if (type === "version" && (value === undefined || value === null)) result[key] = null;
    else if (type === "flag" && value === undefined) result[key] = false;
    else if (typeof value === ARG_TYPES[type].js && value !== null && !Array.isArray(value)) result[key] = value;
    else throw new DeployError(`argumen ${key} wajib berupa ${ARG_TYPES[type].text}`);
  }
  return result;
}

/** @param {JobContext} ctx @param {string} name */
function deployedManifest(ctx, name) {
  const manifest = readActiveManifest(ctx.paths, name);
  if (manifest === null) throw new DeployError(`app "${name}" belum pernah di-deploy`);
  return manifest;
}

/** @param {JobContext} ctx @param {string} name */
function commandManifest(ctx, name) {
  const manifest = deployedManifest(ctx, name);
  if (!isService(manifest)) throw new DeployError(`aplikasi "${name}" adalah situs statis; tidak ada perintah yang dapat dijalankan`);
  return manifest;
}

/**
 * @param {unknown} args
 * @param {string} app
 * @param {Record<string, "boolean">} [more]
 */
function backupArgs(args, app, more = {}) {
  const result = fields(args, { key: "string", ...more });
  if (!isBackupKey(app, result.key)) throw new DeployError("berkas cadangan ini bukan milik aplikasi tersebut");
  return result;
}

/** @param {unknown} args @returns {import("./runtime.js").RuntimeSpec} */
function runtimeArgs(args) {
  const { lang, version } = fields(args, { lang: "string", version: "version" });
  if (!/^[a-z]+$/.test(lang)) throw new DeployError("argumen lang tidak valid");
  return parseRuntime(version === null ? lang : `${lang}:${version}`);
}

/**
 * @typedef {object} Work
 * @property {JobContext} ctx sys.log dan keluaran sys.run masuk log pekerjaan
 * @property {import("./system.js").System} sys yang asli: keluarannya tidak masuk log pekerjaan
 * @property {JobRecord} job
 * @property {string} app target sebagai nama app ("" kalau tidak ada)
 * @property {{ fileKey: Buffer }} secret hanya untuk jenis dengan `secret`
 * @property {(data: Buffer) => void} write tulis ke log apa adanya
 */

/**
 * @typedef {object} JobKind
 * @property {"required" | "optional" | null} app target berupa nama app
 * @property {boolean} [noPanel] app panel ditolak
 * @property {boolean} [secret] butuh kunci berkas cadangan
 * @property {number} limitSec batas waktu unit pelaksana
 * @property {boolean} [github] talks to GitHub: its unit gets this process's SHIPLITE_GITHUB_API, when root has set it
 * @property {(args: unknown, app: string) => any} args periksa dan rapikan argumen
 * @property {(ctx: JobContext, app: string) => unknown} [ready] syarat app; diperiksa saat dimulai dan sebelum dikerjakan
 * @property {(args: any) => string} [label] target yang ditampilkan untuk pekerjaan tanpa app
 * @property {(work: Work) => Promise<"stopped" | void>} run melempar = gagal
 */

/** @type {Pick<JobKind, "app" | "limitSec" | "args" | "label">} */
const runtimeJob = { app: null, limitSec: 1800, args: runtimeArgs, label: runtimeLabel };

/** @type {Record<JobType, JobKind>} */
const KINDS = {
  "app-remove": {
    app: "required",
    noPanel: true,
    limitSec: 1800,
    github: true,
    args: (args) => fields(args, { purge: "boolean", removeSecrets: "flag" }),
    run: runRemove,
  },
  "github-setup": {
    app: "required",
    noPanel: true,
    limitSec: 300,
    github: true,
    args: (args) => fields(args, { repo: "number", manifest: "object" }),
    // Its commands only query the system or create a key, so their output stays out of the log.
    run: ({ ctx, sys, app, job }) =>
      setupRepo({ ctx: { ...ctx, sys: { ...ctx.sys, run: sys.run } }, opened: (repo) => auditRepo(sys, job, repo) }, app, job.args),
  },
  "app-exec": {
    app: "required",
    noPanel: true,
    // Sedikit di atas batas unit perintahnya sendiri (EXEC_LIMIT_SEC + 30 detik berhenti).
    limitSec: 660,
    args: (args) => {
      const { command } = fields(args, { command: "string" });
      if (command.length > MAX_COMMAND) throw new DeployError(`perintah paling panjang ${MAX_COMMAND} karakter`);
      splitCommand(command);
      return { command };
    },
    ready: commandManifest,
    run: runCommand,
  },
  "dns-sync": {
    app: "optional",
    limitSec: 1800,
    args: (args) => fields(args, {}),
    ready: deployedManifest,
    run: async ({ ctx, app }) => {
      if (readDnsConfig(ctx.paths) === null) throw new DeployError("DNS otomatis belum diatur");
      if (!(await syncDns(ctx, app === "" ? listAppNames(ctx.paths) : [app]))) throw new DeployError("sebagian DNS tidak dapat diterapkan; lihat log");
    },
  },
  "dns-origin": {
    app: null,
    limitSec: 1800,
    args: (args) => fields(args, { force: "boolean" }),
    run: ({ ctx, job }) => runOrigin(ctx, job.args.force),
  },
  "backup-now": {
    app: "optional",
    limitSec: 1800,
    args: (args) => fields(args, {}),
    run: async ({ ctx, app }) => {
      // Tidak memegang kunci app: pemulihan mengambil kunci app dulu, baru kunci pencadangan (lib/backup.js).
      const results = Object.entries(await runBackup(ctx, app === "" ? {} : { app }));
      if (results.length === 0) ctx.sys.log('Tidak ada yang dicadangkan. Isi "backup" di deploy.json aplikasi.');
      const failed = results.filter(([, result]) => !result.ok).map(([name]) => name);
      if (failed.length > 0) throw new DeployError(`pencadangan gagal: ${failed.join(", ")}; lihat log`);
    },
  },
  "backup-verify": {
    app: "required",
    secret: true,
    limitSec: 1800,
    args: (args, app) => backupArgs(args, app),
    run: runVerify,
  },
  "backup-restore": {
    app: "required",
    noPanel: true,
    secret: true,
    // Dihentikan di tengah berarti data setengah pulih, jadi batasnya jauh lebih longgar.
    limitSec: 7200,
    args: (args, app) => backupArgs(args, app, { withEnv: "boolean" }),
    run: async ({ ctx, app, job, secret }) => {
      await restoreAndStart(ctx, app, job.args.key, secret, { withEnv: job.args.withEnv });
    },
  },
  "runtime-add": {
    ...runtimeJob,
    run: async ({ ctx, job }) => {
      const spec = job.args;
      const { full, already } = await addRuntime(ctx, spec);
      if (spec.version === null) ctx.sys.log(`✓ ${runtimeLabel(spec)} dicatat (tidak membutuhkan runtime di server)`);
      else ctx.sys.log(`✓ ${runtimeLabel({ lang: spec.lang, version: full })} ${already ? "sudah terpasang" : "terpasang"}`);
    },
  },
  "runtime-update": {
    ...runtimeJob,
    run: async ({ ctx, job }) => {
      const { from, to, restarted } = await updateRuntime(ctx, job.args);
      if (from === to) ctx.sys.log(`✓ ${runtimeLabel(job.args)} sudah versi terbaru yang tersedia (${to})`);
      else ctx.sys.log(`✓ ${runtimeLabel(job.args)}: ${from} → ${to}${restarted.length > 0 ? `; dimulai ulang: ${restarted.join(", ")}` : ""}`);
    },
  },
  "runtime-remove": {
    ...runtimeJob,
    run: async ({ ctx, job }) => {
      removeRuntime(ctx, job.args);
      ctx.sys.log(`✓ ${runtimeLabel(job.args)} dihapus`);
    },
  },
};

/**
 * The repository a job is about to change, in the journal: job logs are pruned, and the panel only sends an id.
 * @param {import("./system.js").System} sys the job's original one
 * @param {JobRecord} job
 * @param {import("./registry.js").AppRepo} repo
 * @param {string} [what]
 */
function auditRepo(sys, { id, type, target, actor }, repo, what = "") {
  sys.log(`[job] ${id} ${type} ${target}: ${what}repositori ${repo.id} ${repo.fullName} oleh ${actor}`);
}

/** @param {Work} work */
async function runRemove({ ctx, sys, app, job }) {
  const { purge, removeSecrets } = job.args;
  const { repo } = readAppOrigin(ctx.paths, app);
  const stored = repo === null ? [] : readSetupRecord(ctx.paths, app, repo.id).stored;
  await removeApp(ctx, app, { purge });
  if (!removeSecrets || repo === null) return;
  // The app is gone and its key revoked, so secrets left behind are useless.
  try {
    const { deleted, kept } = await removeRepoSecrets(ctx, repo, stored, (found, names) => auditRepo(sys, job, found, `menghapus secret ${names.join(", ")} di `));
    ctx.sys.log(deleted.length > 0 ? `✓ Secret ${deleted.join(", ")} di ${repo.fullName} dihapus` : `Tidak ada secret DEPLOY_* yang dihapus di ${repo.fullName}.`);
    if (kept.length > 0) ctx.sys.log(`! Secret ${kept.join(", ")} di ${repo.fullName} dibiarkan, karena tidak diisi oleh Shiplite atau kini dipakai aplikasi lain`);
  } catch (error) {
    ctx.sys.log(`! Secret DEPLOY_* di ${repo.fullName} tidak dapat dihapus: ${messageOf(error)}. Hapus di GitHub: Settings → Secrets and variables → Actions.`);
  }
}

/**
 * @param {JobContext} ctx
 * @param {boolean} force lanjut walau ada app yang belum di sini atau sertifikat yang belum ada
 */
async function runOrigin(ctx, force) {
  const { moves, notHere, missingCertificates } = await originPlan(ctx);
  if (moves.length === 0) {
    ctx.sys.log("Semua origin sudah mengarah ke server ini.");
    return;
  }
  if (!force && notHere.length > 0) {
    throw new DeployError(`aplikasi ini memakai zona yang akan dipindahkan, tetapi belum di-deploy di server ini: ${notHere.join(", ")}`);
  }
  if (!force && missingCertificates.length > 0) {
    throw new DeployError(`server ini belum memiliki sertifikat untuk: ${missingCertificates.join(", ")}`);
  }
  for (const line of originMoveLines(moves)) ctx.sys.log(line);
  await moveOrigins(ctx, moves);
}

/** @param {Work} work */
async function runVerify({ ctx, app, job, secret }) {
  const { key, manifest, problems } = await verifyBackup(ctx, openStorage(ctx), app, job.args.key, secret);
  ctx.sys.log(`${path.basename(key)}: dibuat ${manifest.createdAt}`);
  for (const file of manifest.files) ctx.sys.log(`  ${file.path}${file.sqlite ? " (SQLite)" : ""}`);
  if (manifest.env) ctx.sys.log("  .env");
  if (problems.length > 0) throw new DeployError(`cadangan bermasalah:\n  - ${problems.join("\n  - ")}`);
  ctx.sys.log("✓ Cadangan dapat dibuka dan isinya utuh.");
}

/** "300M" → 300, "1.5G" → 1536 (bentuknya sudah diperiksa parseManifest). @param {string} memory */
const megabytes = (memory) => Math.round(Number.parseFloat(memory) * (memory.endsWith("G") ? 1024 : 1));

/**
 * Perintah sekali jalan sebagai user app, di unit sendiri supaya bisa dihentikan tanpa membunuh pelaksananya.
 * @param {Work} work
 */
async function runCommand({ ctx, sys, app, job, write }) {
  const { paths } = ctx;
  const manifest = commandManifest(ctx, app);
  const { current } = appPaths(paths, app);
  const [program = "", ...rest] = splitCommand(job.args.command);
  // systemd-run mencari path relatif dari foldernya sendiri, bukan dari folder kerja unit.
  const command = [program.includes("/") ? path.resolve(current, program) : program, ...rest];
  const unit = execUnit(job.id);
  const args = appRunArgs(paths, app, manifest, current, command, {
    tty: false,
    exec: true,
    unit,
    memory: manifest.memory,
    timeoutSec: EXEC_LIMIT_SEC,
  });
  const stopRequested = () => fs.existsSync(stopFile(ctx, job.id));
  if (stopRequested()) return "stopped";
  // Sisa perintah yang gagal setelah pelaksananya sendiri mati; tidak ada perintah lain yang sedang berjalan.
  sys.run("systemctl", ["reset-failed", execUnit("*")]);
  // Penanda bisa ditulis sesaat sebelum unitnya ada; systemctl stop dari stopJob saat itu tidak menemukan apa pun.
  const watch = setInterval(() => {
    if (stopRequested()) sys.run("systemctl", ["stop", "--no-block", unit]);
  }, 1000);
  let code;
  try {
    code = await (ctx.stream ?? realStream)("systemd-run", args, write);
  } finally {
    clearInterval(watch);
  }
  let cause = "";
  if (code !== 0) {
    // Unit yang gagal tetap ada sampai reset-failed, supaya penyebabnya bisa ditanyakan (kode keluarnya hanya 1).
    cause = sys.run("systemctl", ["show", "-p", "Result", "--value", unit]).stdout.trim();
    // systemd-run bisa berakhir lebih dulu daripada perintahnya (mis. koneksi ke systemd putus).
    sys.run("systemctl", ["stop", unit]);
    sys.run("systemctl", ["reset-failed", unit]);
  }
  if (stopRequested()) return "stopped";
  if (code === 0) return;
  if (cause === "timeout") throw new DeployError(TIMED_OUT);
  if (cause === "oom-kill") throw new DeployError(`kehabisan memori (batas ${megabytes(manifest.memory)} MB)`);
  throw new DeployError(`kode keluar ${code}`);
}

/**
 * Nama app target yang sah untuk jenis ini ("" = tanpa app). Dipanggil saat dimulai dan lagi sebelum dikerjakan.
 * @param {JobContext} ctx
 * @param {JobKind} kind
 * @param {unknown} target
 */
function checkApp(ctx, kind, target) {
  if (target === null || target === undefined) {
    if (kind.app === "required") throw new DeployError("nama aplikasi wajib diisi");
    return "";
  }
  if (kind.app === null) throw new DeployError("pekerjaan ini tidak memakai nama aplikasi");
  if (kind.noPanel && target === PANEL_NAME) throw new DeployError(`aplikasi "${PANEL_NAME}" tidak dapat diubah dengan pekerjaan ini`);
  if (typeof target !== "string" || !isRegistered(ctx.paths, target)) {
    throw new DeployError(`app ${JSON.stringify(String(target).slice(0, 40))} belum terdaftar`);
  }
  kind.ready?.(ctx, target);
  return target;
}

// ---- Catatan ------------------------------------------------------------------------------

/** @param {JobContext} ctx @param {string} id */
const jobDir = (ctx, id) => path.join(ctx.paths.jobs, id);
/** @param {JobContext} ctx @param {string} id */
const stopFile = (ctx, id) => path.join(jobDir(ctx, id), "stop");
/** @param {JobContext} ctx @param {string} id */
const secretFile = (ctx, id) => path.join(ctx.paths.jobSecrets, id);

const STATUSES = ["running", "ok", "failed", "stopped", "lost"];

/** @param {JobContext} ctx @param {JobRecord} record */
function writeRecord(ctx, record) {
  const file = path.join(jobDir(ctx, record.id), "job.json");
  const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** @param {JobContext} ctx @param {string} id @returns {JobRecord | null} null = tidak ada atau bukan catatan pekerjaan ini */
function readRecord(ctx, id) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(jobDir(ctx, id), "job.json"), "utf8"));
  } catch {
    return null;
  }
  const valid = raw?.id === id && typeof raw.type === "string" && typeof raw.startedAt === "string" && STATUSES.includes(raw.status);
  return valid ? raw : null;
}

/** @param {JobRecord} record @returns {JobView} */
function viewOf({ id, type, target, actor, startedAt, finishedAt, status, error }) {
  return { id, type, target, actor, startedAt, finishedAt, status, error };
}

/**
 * Catatan pekerjaan; yang tercatat berjalan tetapi unitnya sudah tidak ada ditetapkan `lost`.
 * @param {JobContext} ctx
 * @param {string} id
 * @returns {JobRecord | null}
 */
function loadJob(ctx, id) {
  const record = readRecord(ctx, id);
  if (record?.status !== "running") return record;
  const age = ctx.sys.now().getTime() - Date.parse(record.startedAt);
  if (age >= 0 && age <= START_GRACE_MS) return record;
  const state = ctx.sys.run("systemctl", ["is-active", jobUnit(id)]).stdout.trim();
  if (!GONE.has(state)) return record;
  // Bisa saja selesai di antara dua pemeriksaan tadi: hasil yang sudah ditulis pelaksana tidak boleh ditimpa.
  const latest = readRecord(ctx, id);
  if (latest?.status !== "running") return latest;
  /** @type {JobRecord} */
  const lost = {
    ...latest,
    status: "lost",
    finishedAt: ctx.sys.now().toISOString(),
    error: "pekerjaan terhenti tanpa hasil (server mati atau prosesnya dihentikan)",
  };
  // Gagal disimpan (disk penuh): tetap dilaporkan lost, dan dicoba lagi pada pembacaan berikutnya.
  attempt(() => writeRecord(ctx, lost));
  attempt(() => fs.rmSync(secretFile(ctx, id), { force: true }));
  // Unit perintah app tidak ikut mati bersama pelaksananya.
  if (lost.type === "app-exec") ctx.sys.run("systemctl", ["stop", "--no-block", execUnit(id)]);
  return lost;
}

/** @param {JobContext} ctx @param {unknown} id @returns {JobRecord} */
function requireJob(ctx, id) {
  const record = typeof id === "string" && JOB_ID_RE.test(id) ? loadJob(ctx, id) : null;
  if (record === null) throw new DeployError("pekerjaan tidak ditemukan");
  return record;
}

/** Terbaru dulu. @param {JobContext} ctx */
function jobIds(ctx) {
  try {
    return fs.readdirSync(ctx.paths.jobs).filter((name) => JOB_ID_RE.test(name)).sort().reverse();
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
}

/**
 * Semua pekerjaan yang tercatat, terbaru dulu.
 * @param {JobContext} ctx
 * @returns {JobView[]}
 */
export function listJobs(ctx) {
  return jobIds(ctx)
    .map((id) => loadJob(ctx, id))
    .filter((record) => record !== null)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    .map(viewOf);
}

/**
 * Simpan 50 pekerjaan terakhir dan buang log perintah app yang selesai lebih dari 24 jam lalu.
 * @param {JobContext} ctx
 */
export function pruneJobs(ctx) {
  const now = ctx.sys.now().getTime();
  jobIds(ctx).forEach((id, index) => {
    try {
      const record = loadJob(ctx, id);
      if (record?.status === "running") return;
      if (index >= KEEP_JOBS) fs.rmSync(jobDir(ctx, id), { recursive: true, force: true });
      else if (record?.type === "app-exec" && now - Date.parse(record.finishedAt ?? record.startedAt) > EXEC_LOG_MS) {
        for (const n of segments(jobDir(ctx, id))) fs.rmSync(segmentFile(jobDir(ctx, id), n), { force: true });
      }
    } catch (error) {
      ctx.sys.log(`[job] ${id} tidak dapat dibersihkan: ${messageOf(error)}`);
    }
  });
}

// ---- Log ----------------------------------------------------------------------------------

/** Potongan ke-n berisi byte n × 512 KiB sampai sebelum (n + 1) × 512 KiB. @param {string} dir @param {number} n */
const segmentFile = (dir, n) => path.join(dir, `log.${n}`);

/** @param {string} dir @returns {number[]} urut */
function segments(dir) {
  return fs
    .readdirSync(dir)
    .map((name) => /^log\.(\d+)$/.exec(name)?.[1])
    .filter((n) => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/**
 * Penulis log. Tidak pernah melempar: log yang gagal ditulis (disk penuh) tidak boleh menghentikan pemulihan di tengah.
 * @param {string} dir
 */
function openLog(dir) {
  let position = 0;
  /** @type {number | null} */
  let fd = null;
  let lineOpen = false;

  /** @param {Buffer} data */
  const write = (data) => {
    let rest = data;
    try {
      while (rest.length > 0) {
        const inSegment = position % SEGMENT_BYTES;
        if (fd === null) {
          const n = Math.floor(position / SEGMENT_BYTES);
          fd = fs.openSync(segmentFile(dir, n), "a", 0o600);
          if (n >= KEEP_SEGMENTS) fs.rmSync(segmentFile(dir, n - KEEP_SEGMENTS), { force: true });
        }
        const written = fs.writeSync(fd, rest, 0, Math.min(rest.length, SEGMENT_BYTES - inSegment));
        lineOpen = rest[written - 1] !== 0x0a;
        position += written;
        rest = rest.subarray(written);
        if (position % SEGMENT_BYTES === 0) {
          const full = fd;
          fd = null;
          fs.closeSync(full);
        }
      }
    } catch {
      // sisa potongan ini hilang; yang berikutnya dicoba lagi
    }
  };
  /** Satu catatan sendiri, selalu mulai di baris baru. @param {string} text */
  const line = (text) => write(Buffer.from(`${lineOpen ? "\n" : ""}${text}\n`));
  return { write, line };
}

/** Jumlah byte karakter UTF-8 yang belum lengkap di akhir. @param {Buffer} data */
function incompleteTail(data) {
  for (let back = 1; back <= Math.min(3, data.length); back += 1) {
    const byte = data[data.length - back] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
}

/**
 * Paling banyak 64 KB mulai dari `offset`; hanya bagian itu yang dibaca dari disk.
 * @param {string} dir
 * @param {number} offset
 * @param {boolean} ended tidak ada tulisan lagi
 */
function readLog(dir, offset, ended) {
  const parts = segments(dir);
  const first = parts[0] ?? 0;
  const last = parts.at(-1) ?? 0;
  const end = parts.length === 0 ? 0 : last * SEGMENT_BYTES + fs.statSync(segmentFile(dir, last)).size;
  const truncated = offset < first * SEGMENT_BYTES;
  const from = truncated ? first * SEGMENT_BYTES : Math.min(offset, end);

  const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, end - from));
  let filled = 0;
  while (filled < buffer.length) {
    const position = from + filled;
    const inSegment = position % SEGMENT_BYTES;
    const fd = fs.openSync(segmentFile(dir, Math.floor(position / SEGMENT_BYTES)), "r");
    try {
      const read = fs.readSync(fd, buffer, filled, Math.min(buffer.length - filled, SEGMENT_BYTES - inSegment), inSegment);
      if (read === 0) break;
      filled += read;
    } finally {
      fs.closeSync(fd);
    }
  }
  let data = buffer.subarray(0, filled);
  const next = from + filled;
  if (!ended || next < end) data = data.subarray(0, data.length - incompleteTail(data));
  const offsetAfter = from + data.length;
  // Bagian awal yang dibuang bisa berakhir di tengah karakter.
  let skip = 0;
  while (truncated && skip < 3 && ((data[skip] ?? 0) & 0xc0) === 0x80) skip += 1;
  return { text: data.toString("utf8", skip), offset: offsetAfter, truncated };
}

/**
 * Log pekerjaan mulai dari `offset` (jumlah byte sejak awal pekerjaan). offset jawaban dipakai untuk permintaan
 * berikutnya; truncated = bagian yang diminta sudah dibuang, jadi dimulai dari bagian tertua yang masih ada.
 * @param {JobContext} ctx
 * @param {string} id
 * @param {number} [offset]
 * @returns {{ job: JobView, text: string, offset: number, truncated: boolean }}
 */
export function readJob(ctx, id, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new DeployError("offset tidak valid");
  // Status dulu, baru log: status selesai menjamin log di bawah ini sudah lengkap.
  const record = requireJob(ctx, id);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { job: viewOf(record), ...readLog(jobDir(ctx, id), offset, record.status !== "running") };
    } catch (error) {
      // Potongan tertua dibuang pelaksana di antara dua langkah pembacaan.
      if (!hasCode(error, "ENOENT")) throw error;
      if (attempt >= 5) throw new DeployError("log pekerjaan tidak dapat dibaca; coba lagi");
    }
  }
}

// ---- Mulai dan hentikan -------------------------------------------------------------------

/** @param {JobContext} ctx @param {string} id @param {Buffer} secret */
function writeSecret(ctx, id, secret) {
  // /run kosong setelah server menyala. Induknya juga tempat socket agent, jadi harus tetap bisa dilewati grupnya.
  fs.mkdirSync(path.dirname(ctx.paths.jobSecrets), { recursive: true, mode: 0o755 });
  fs.mkdirSync(ctx.paths.jobSecrets, { recursive: true, mode: 0o700 });
  fs.writeFileSync(secretFile(ctx, id), secret, { mode: 0o600, flag: "wx" });
}

/**
 * Jalankan fn selama tidak ada pekerjaan yang berjalan; pekerjaan baru menunggu sampai fn selesai.
 * @template T
 * @param {JobContext} ctx
 * @param {JobType[] | null} types hanya jenis ini yang menghalangi; null = semua
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @throws {DeployError} ada pekerjaan yang berjalan
 */
export async function whileIdle(ctx, types, fn) {
  const { paths, sys } = ctx;
  fs.mkdirSync(paths.jobs, { recursive: true, mode: 0o700 });
  const busy = () => "pekerjaan lain sedang dinyalakan; coba lagi";
  return withLock(path.join(paths.jobs, ".lock"), "job", { sys, waitMs: 30_000, busy }, async () => {
    const running = listJobs(ctx).find((job) => job.status === "running" && (types === null || types.includes(job.type)));
    if (running) throw new DeployError(`Pekerjaan lain sedang berjalan: ${[running.type, running.target].filter(Boolean).join(" ")}`);
    return fn();
  });
}

/**
 * Periksa, catat, lalu nyalakan satu pekerjaan. Tidak menunggu pekerjaannya selesai.
 * @param {JobContext} ctx
 * @param {{ type: JobType, target: string | null, actor: string, args?: unknown, secret?: Buffer | null }} request
 *   secret: kunci berkas cadangan (32 byte), hanya untuk backup-verify dan backup-restore
 * @returns {Promise<JobView>} status "failed" kalau unitnya tidak bisa dinyalakan
 * @throws {DeployError} permintaan ditolak; tidak ada yang ditulis
 */
export async function startJob(ctx, request) {
  const { sys } = ctx;
  const { type, actor, secret = null } = request;
  if (!Object.hasOwn(KINDS, type)) throw new DeployError("jenis pekerjaan tidak dikenal");
  const kind = KINDS[type];
  if (typeof actor !== "string" || !/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]{1,80}$/u.test(actor)) throw new DeployError("nama pelaku tidak valid");
  const app = checkApp(ctx, kind, request.target);
  const args = kind.args(request.args, app);
  if (kind.secret) checkFileKey(secret);
  else if (secret !== null) throw new DeployError("pekerjaan ini tidak menerima rahasia");
  const target = app === "" ? (kind.label?.(args) ?? null) : app;

  try {
    return await whileIdle(ctx, null, async () => {
      const startedAt = sys.now().toISOString();
      const id = `${startedAt.replace(/\D/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
      return launch(ctx, { id, type, target, actor, startedAt, finishedAt: null, status: "running", error: null, args }, secret);
    });
  } catch (error) {
    if (error instanceof DeployError) throw error;
    throw new DeployError(`pekerjaan tidak dapat dicatat: ${messageOf(error)}`); // mis. disk penuh
  }
}

/**
 * Catat pekerjaan baru lalu nyalakan unitnya; dipanggil sambil memegang jobs/.lock.
 * @param {JobContext} ctx
 * @param {JobRecord} record
 * @param {Buffer | null} secret
 * @returns {JobView}
 */
function launch(ctx, record, secret) {
  const { paths, sys } = ctx;
  const { id, type, target, actor, args } = record;
  try {
    fs.mkdirSync(jobDir(ctx, id), { mode: 0o700 });
    writeRecord(ctx, record);
  } catch (error) {
    attempt(() => fs.rmSync(jobDir(ctx, id), { recursive: true, force: true }));
    throw error;
  }
  // JSON: baris baru di dalam perintah tidak boleh menjadi baris journald sendiri.
  let detail = "";
  if (type === "app-exec") detail = `: ${JSON.stringify(args.command)}`;
  if (type === "github-setup") detail = `: repositori ${args.repo}`; // its name follows once GitHub has given it (auditRepo)
  sys.log(`[job] ${id} ${[type, target].filter(Boolean).join(" ")} oleh ${actor}${detail}`);
  try {
    if (secret !== null) writeSecret(ctx, id, secret);
    // Unit Type=simple dianggap menyala begitu prosesnya dibuat, jadi systemd-run langsung kembali tanpa --no-block
    // dan kegagalan menyalakannya tetap terlihat di sini.
    const apiUrl = KINDS[type].github ? process.env[API_ENV] : undefined;
    const result = sys.run("systemd-run", [
      "--quiet",
      "--collect",
      `--unit=${jobUnit(id)}`,
      `--property=RuntimeMaxSec=${KINDS[type].limitSec}`,
      "--property=TimeoutStopSec=60",
      ...(apiUrl ? [`--setenv=${API_ENV}=${apiUrl}`] : []),
      "--",
      paths.jobBin,
      id,
    ]);
    if (result.status !== 0) throw new DeployError(result.stderr.trim().slice(-300) || `kode ${result.status}`);
    return viewOf(record);
  } catch (error) {
    attempt(() => fs.rmSync(secretFile(ctx, id), { force: true }));
    /** @type {JobRecord} */
    const failed = { ...record, status: "failed", finishedAt: sys.now().toISOString(), error: `pekerjaan tidak dapat dinyalakan: ${messageOf(error)}` };
    // Gagal disimpan: catatannya tetap "running" dan menjadi lost, karena unitnya tidak pernah ada.
    attempt(() => writeRecord(ctx, failed));
    return viewOf(failed);
  }
}

/**
 * Hentikan perintah app yang sedang berjalan. Status akhirnya ("stopped") ditulis pelaksana sesaat kemudian.
 * @param {JobContext} ctx
 * @param {string} id
 * @returns {JobView}
 */
export function stopJob(ctx, id) {
  const record = requireJob(ctx, id);
  if (record.type !== "app-exec") throw new DeployError("hanya perintah aplikasi yang dapat dihentikan");
  if (record.status !== "running") throw new DeployError("pekerjaan sudah selesai");
  fs.writeFileSync(stopFile(ctx, id), "", { mode: 0o600 });
  ctx.sys.run("systemctl", ["stop", execUnit(id)]);
  return viewOf(readRecord(ctx, id) ?? record);
}

// ---- Pelaksana ----------------------------------------------------------------------------

/** Perintah yang hanya bertanya: jawabannya ("active", "998", "v24.11.1") tidak berarti apa-apa di log. */
const isQuery = (/** @type {string} */ cmd, /** @type {string[]} */ [first = ""]) =>
  cmd === "id" ||
  (cmd === "systemctl" && ["is-active", "show"].includes(first)) ||
  first === "--version" ||
  (cmd.endsWith("/php") && first === "-r");

/**
 * Baca lalu hapus rahasia pekerjaan.
 * @param {JobContext} ctx
 * @param {string} id
 */
function takeSecret(ctx, id) {
  const file = secretFile(ctx, id);
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (hasCode(error, "ENOENT")) throw new DeployError("kunci berkas cadangan sudah tidak ada; mulai lagi pekerjaan ini");
    throw error;
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * Tambahan pesan untuk pemulihan yang dihentikan selagi app atau worker-nya belum menyala lagi.
 * @param {JobContext} ctx
 * @param {JobRecord} record
 */
function stoppedAppHint(ctx, { type, target }) {
  if (type !== "backup-restore" || target === null || !isService(readActiveManifest(ctx.paths, target))) return "";
  const units = [appPaths(ctx.paths, target).unit, ...installedWorkers(ctx.paths, target).map((worker) => workerUnit(target, worker))];
  if (units.every((unit) => ctx.sys.run("systemctl", ["is-active", unit]).stdout.trim() === "active")) return "";
  return `; aplikasi atau worker-nya mungkin berhenti, nyalakan lagi dengan sudo shiplite restart ${target} atau tombol Mulai ulang`;
}

/** Satu putaran event loop. */
const turn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Kerjakan satu pekerjaan yang dicatat startJob (dipanggil bin/shiplite-job di unitnya sendiri). Kegagalan kerja tidak
 * dilempar, tetapi dicatat di job.json. SIGTERM (batas waktu unit, server dimatikan) mencatat kegagalan lalu
 * mengakhiri proses.
 * @param {JobContext} ctx
 * @param {string} id
 * @returns {Promise<JobView>}
 */
export async function runJob(ctx, id) {
  const record = JOB_ID_RE.test(id) ? readRecord(ctx, id) : null;
  if (record === null) throw new DeployError("pekerjaan tidak ditemukan");
  if (record.status !== "running") throw new DeployError(`pekerjaan ${id} sudah selesai (${record.status})`);
  const kind = KINDS[record.type];
  const log = openLog(jobDir(ctx, id));
  /** @param {"ok" | "failed" | "stopped"} status @param {string | null} error */
  const finish = (status, error) => {
    if (error !== null) log.line(`✗ ${error}`);
    /** @type {JobRecord} */
    const done = { ...record, status, error: error?.slice(0, MAX_ERROR) ?? null, finishedAt: ctx.sys.now().toISOString() };
    writeRecord(ctx, done);
    return viewOf(done);
  };
  // Folder kerja cadangan milik pekerjaan ini sendiri: isinya data app yang tidak terenkripsi. Kalau proses ini mati
  // sebelum menghapusnya, pencadangan berikutnya yang membuangnya (namanya cocok dengan isWorkDir di lib/backup.js).
  const work = path.join(ctx.paths.backupTmp, `job-${id}`);
  const cleanUp = () => removeWork(ctx.sys, work);
  /** Kegagalan langkah yang terputus oleh SIGTERM yang sama. @type {string | null} */
  let failure = null;
  const onTerminate = () => {
    // Bisa memuat hasil pengembalian data pada pemulihan, jadi tidak boleh hilang di balik alasan berhentinya.
    if (failure !== null) log.line(`✗ ${failure}`);
    const elapsed = ctx.sys.now().getTime() - Date.parse(record.startedAt);
    const reason = elapsed >= kind.limitSec * 1000 - LIMIT_TOLERANCE_MS ? TIMED_OUT : TERMINATED;
    attempt(() => finish("failed", `${reason}${stoppedAppHint(ctx, record)}`));
    attempt(cleanUp);
    if (record.type === "app-exec") attempt(() => ctx.sys.run("systemctl", ["stop", "--no-block", execUnit(id)]));
    process.exit(1);
  };
  process.on("SIGTERM", onTerminate);

  /** @type {JobContext} */
  const jobCtx = {
    ...ctx,
    paths: { ...ctx.paths, backupTmp: work },
    sys: {
      ...ctx.sys,
      log: log.line,
      run: (cmd, args, opts) => {
        const result = ctx.sys.run(cmd, args, opts);
        if (!isQuery(cmd, args)) {
          for (const output of [result.stdout, result.stderr]) if (output.trim() !== "") log.line(output.trimEnd());
        }
        return result;
      },
    },
  };
  try {
    const secret = { fileKey: kind.secret ? takeSecret(ctx, id) : Buffer.alloc(0) };
    try {
      pruneJobs(ctx);
    } catch (error) {
      ctx.sys.log(`[job] pekerjaan lama tidak dapat dibersihkan: ${messageOf(error)}`);
    }
    const app = checkApp(ctx, kind, kind.app === null ? null : record.target);
    const result = await kind.run({ ctx: jobCtx, sys: ctx.sys, job: record, app, secret, write: log.write });
    return finish(result ?? "ok", null);
  } catch (error) {
    failure = messageOf(error);
    // Unit yang dihentikan mengirim SIGTERM ke seluruh unit, jadi perintah anak bisa gagal lebih dulu. Beri Node kesempatan
    // memproses sinyalnya (terjadi di antara dua putaran), supaya yang dicatat adalah penyebab sebenarnya.
    await turn();
    await turn();
    return finish("failed", failure);
  } finally {
    attempt(cleanUp);
    process.off("SIGTERM", onTerminate);
  }
}
