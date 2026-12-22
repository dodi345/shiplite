// @ts-check
// Daftar app di /srv/apps: lokasi file per app, manifest aktif, dan state deploy.
import fs from "node:fs";
import path from "node:path";
import { NAME_RE, parseManifest } from "./manifest.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {import("./manifest.js").Manifest} Manifest */

/**
 * @typedef {object} ReleaseRef
 * @property {string} release nama folder di releases/
 * @property {string} sha
 * @property {string} at waktu ISO UTC
 * @property {string} [repository] pemilik/repo GitHub (untuk link commit di panel)
 * @property {string} [title] judul commit (baris pertama, sudah dibersihkan)
 */

/**
 * @typedef {object} AppState
 * @property {string} name
 * @property {ReleaseRef | null} current
 * @property {ReleaseRef | null} previous
 * @property {(ReleaseRef & { result: "ok" | "failed" | "rollback", error?: string })[]} history
 */

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function appPaths(paths, name) {
  const dir = path.join(paths.apps, name);
  const dropInDir = path.join(paths.systemdDir, `app@${name}.service.d`);
  return {
    dir,
    registration: path.join(dir, "app.json"),
    releases: path.join(dir, "releases"),
    current: path.join(dir, "current"),
    shared: path.join(dir, "shared"),
    env: path.join(dir, "shared", ".env"),
    state: path.join(dir, "state.json"),
    lock: path.join(dir, ".deploy.lock"),
    site: path.join(paths.caddySites, `${name}.caddy`),
    dropInDir,
    dropIn: path.join(dropInDir, "10-deploy.conf"),
    unit: `app@${name}.service`,
    user: `app-${name}`,
  };
}

/** @typedef {ReturnType<typeof appPaths>} AppPaths */

const ENV_TEMPLATE = `# .env app ini. Dibaca systemd saat start (EnvironmentFile); hanya root yang bisa membaca.
# Format: NAMA=nilai, satu per baris, tanpa spasi di sekitar "=". Baris diawali # diabaikan.
# Setelah diubah: sudo shiplite restart <nama>
`;

/**
 * Akun app: user sistem app-<nama>, folder releases/ dan shared/ (root:app-<nama> 750), .env dari template (600),
 * dan app.json. Tidak membuat key deploy GitHub (itu `shiplite register`). Folder lama dari app yang dihapus tanpa
 * --purge dipakai lagi (.env, data, riwayat), tapi app dianggap belum pernah di-deploy.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} name nama app yang sudah divalidasi (NAME_RE)
 * @param {{ reservedPort?: number }} [opts] reservedPort: port yang dipesan sampai deploy pertama
 * @returns {boolean} true kalau baru dibuat; false kalau sudah terdaftar (tidak ada yang diubah)
 */
export function createAppAccount(ctx, name, opts = {}) {
  const { paths, sys } = ctx;
  if (!NAME_RE.test(name)) throw new Error(`nama app tidak valid: ${name}`);
  const app = appPaths(paths, name);
  if (fs.existsSync(app.registration)) return false;
  if (sys.run("id", ["-u", app.user]).status !== 0) {
    must(sys.run, "useradd", [
      "--system",
      "--user-group",
      "--no-create-home",
      "--home-dir",
      "/nonexistent",
      "--shell",
      "/usr/sbin/nologin",
      app.user,
    ]);
  }
  fs.mkdirSync(app.releases, { recursive: true });
  fs.mkdirSync(app.shared, { recursive: true });
  fs.chmodSync(app.dir, 0o755);
  must(sys.run, "chown", [`root:${app.user}`, app.shared]);
  fs.chmodSync(app.shared, 0o750);
  if (!fs.existsSync(app.env)) {
    const tmp = `${app.env}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, ENV_TEMPLATE.replace("<nama>", name), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, app.env);
  }
  // Layanan release lama sudah dihapus bersama registrasinya; tanpa ini app tampak aktif padahal tidak jalan.
  fs.rmSync(app.current, { force: true });
  if (fs.existsSync(app.state)) writeState(app, { ...readState(app, name), current: null, previous: null });
  const registration = { name, created_at: sys.now().toISOString(), reserved_port: opts.reservedPort };
  fs.writeFileSync(app.registration, `${JSON.stringify(registration, null, 2)}\n`);
  return true;
}

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function isRegistered(paths, name) {
  return NAME_RE.test(name) && fs.existsSync(appPaths(paths, name).registration);
}

/** @param {PlatformPaths} paths */
export function listAppNames(paths) {
  if (!fs.existsSync(paths.apps)) return [];
  return fs
    .readdirSync(paths.apps)
    .filter((name) => isRegistered(paths, name))
    .sort();
}

/**
 * Port yang dipesan saat mendaftar (berlaku sampai deploy pertama); null = tidak ada.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {number | null}
 */
export function reservedPort(paths, name) {
  try {
    const port = JSON.parse(fs.readFileSync(appPaths(paths, name).registration, "utf8")).reserved_port;
    return Number.isInteger(port) ? port : null;
  } catch {
    return null;
  }
}

/**
 * Manifest release yang sedang aktif; null kalau belum pernah deploy atau rusak.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {Manifest | null}
 */
export function readActiveManifest(paths, name) {
  return readManifestIn(path.join(appPaths(paths, name).current), name);
}

/** Batas ukuran deploy.json. */
export const MANIFEST_MAX_BYTES = 1024 * 1024;

/**
 * Isi deploy.json satu release. Dibaca root, sedangkan release dari Shiplite sebelum 0.4 bisa berisi symlink ke data
 * app, yang isinya bisa ditukar app kapan saja (JSON lain, FIFO yang menggantung pembacanya). Jadi symlink tidak
 * diikuti, FIFO tidak ditunggu, dan hanya berkas biasa berukuran wajar yang dibaca.
 * @param {string} releaseDir
 * @returns {string}
 */
export function readManifestText(releaseDir) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(path.join(releaseDir, "deploy.json"), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MANIFEST_MAX_BYTES) throw new Error("deploy.json bukan berkas biasa atau terlalu besar");
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} releaseDir
 * @param {string} name app pemilik release; manifest atas nama app lain dianggap rusak
 * @returns {Manifest | null}
 */
export function readManifestIn(releaseDir, name) {
  try {
    const manifest = parseManifest(JSON.parse(readManifestText(releaseDir)));
    return manifest.name === name ? manifest : null;
  } catch {
    return null;
  }
}

/**
 * Release yang ditunjuk symlink current (nama folder), atau null.
 * @param {AppPaths} app
 */
export function currentRelease(app) {
  try {
    return path.basename(fs.readlinkSync(app.current));
  } catch {
    return null;
  }
}

const RESULTS = new Set(["ok", "failed", "rollback"]);

/**
 * Satu catatan versi dari state.json; null kalau field wajibnya tidak ada atau salah jenis. Field tambahan yang salah
 * jenis dibuang. Berkas yang rusak di satu app tidak boleh menggagalkan daftar semua app.
 * @param {any} raw
 */
function releaseRef(raw) {
  if (["release", "sha", "at"].some((field) => typeof raw?.[field] !== "string")) return null;
  const ref = { ...raw };
  for (const field of ["repository", "title", "error"]) if (typeof ref[field] !== "string") delete ref[field];
  return ref;
}

/**
 * @param {AppPaths} app
 * @param {string} name
 * @returns {AppState}
 */
export function readState(app, name) {
  /** @type {any} */
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(app.state, "utf8"));
  } catch {
    // belum pernah di-deploy, atau bukan JSON
  }
  /** @type {any[]} */
  const history = Array.isArray(state?.history) ? state.history : [];
  return {
    name,
    current: releaseRef(state?.current),
    previous: releaseRef(state?.previous),
    history: history.filter((entry) => RESULTS.has(entry?.result)).map(releaseRef).filter((entry) => entry !== null),
  };
}

/**
 * Hanya root yang boleh membaca (600): riwayat dan judul commit satu app bukan urusan app lain.
 * @param {AppPaths} app
 * @param {AppState} state
 */
export function writeState(app, state) {
  const tmp = `${app.state}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, `${JSON.stringify({ ...state, history: state.history.slice(-20) }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, app.state);
}
