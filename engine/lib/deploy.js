// @ts-check
// Inti deploy: paket build (tar.gz dari GitHub Actions) → release baru → config Caddy + systemd
// → restart → health check. Gagal di tengah jalan = semua dikembalikan ke kondisi sebelumnya.
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { asAppUser } from "./app-files.js";
import { isRootOnly } from "./backup.js";
import { finishMove } from "./databases.js";
import { spaceModes } from "./dns-modes.js";
import { ensureAppDns, missingCertificates, pruneAppDns } from "./dns.js";
import { envValue, missingEnv } from "./envfile.js";
import { DeployError } from "./errors.js";
import { recordFailure, withoutSecrets } from "./failures.js";
import { withLock } from "./lock.js";
import { isService, ManifestError, parseManifest, suffixProblems } from "./manifest.js";
import { phpFiles } from "./php.js";
import { installedPhp, removeUnusedFranken } from "./php-packages.js";
import { DENIED_FILE, deniesEveryone, isDenied, logStored, MARKER_MAX_BYTES, MARKERS, readDenied, storedInPublic } from "./php-stored.js";
import {
  appPaths,
  currentRelease,
  foldersAbove,
  isRegistered,
  makeSharedParents,
  notAFolder,
  protectReleases,
  MANIFEST_MAX_BYTES,
  movingFrom,
  readActiveManifest,
  readManifestIn,
  readManifestText,
  readState,
  writeState,
} from "./registry.js";
import { renderCaddySite, renderSystemdDropIn } from "./render.js";
import { runtimeHome, runtimeLabel, runtimeOf, serviceArgv } from "./runtime.js";
import { cutText } from "./safe-text.js";
import { foreignConflicts, manifestConflicts } from "./space-domains.js";
import { memoryWarning, measureSoon, requireDiskRoom, writeAppSpace } from "./space-units.js";
import { inFrozenSpace, inSpaceOf, knownFrozen, ownerOf, readSpaces, requireActive, spaceOf, STOPPED_BY_FREEZE } from "./spaces.js";
import { CommandError, must } from "./system.js";
import { journalEnd, startFacts, startLines } from "./unit-start.js";
import {
  applyWorkers,
  installedWorkers,
  restartWorkers,
  restoreWorkers,
  runRelease,
  snapshotWorkers,
  workerHealthy,
  workerUnit,
  writeDatabaseUnits,
} from "./workers.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./registry.js").AppPaths} AppPaths */
/** @typedef {import("./php-stored.js").Reached} Reached */
/** @typedef {import("./manifest.js").Manifest} Manifest */

export const SHA_RE = /^[0-9a-f]{7,40}$/;
/** Release yang disimpan (selain current dan previous). */
export const KEEP_RELEASES = 3;
/** Lama menunggu kunci app (restart, env, rollback, remove, restore, runtime-update). */
export const APP_LOCK_WAIT_MS = 60_000;
/** Work that starts an app, refused in a frozen space. Restoring a backup starts it as well. @type {ReadonlySet<string>} */
const STARTING = new Set(["deploy", "rollback", "restart", "restore"]);
/** Deploy dari GitHub menunggu lebih lama, supaya restart atau restore tidak menggagalkannya. */
const DEPLOY_LOCK_WAIT_MS = 600_000;
/** Berkas di akar paket berisi judul commit (baris pertama), ditulis workflow. */
const TITLE_FILE = ".shiplite-commit";
const TITLE_MAX_BYTES = 4096;
const TITLE_MAX_CHARS = 120;
export { DeployError };

/**
 * @typedef {object} DeployOptions
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {number} [healthTimeoutMs] batas tunggu health check (default 60 detik)
 * @property {number} [stableMs] jeda cek ulang setelah sehat (default 5 detik)
 * @property {number} [releaseTimeoutSec] batas waktu perintah release (default 600 detik)
 * @property {number} [workerStableMs] jeda cek ulang worker setelah start (default 10 detik)
 * @property {boolean} [dns] false = lewati DNS Cloudflare sama sekali (ensure maupun prune); default true
 * @property {(apiToken: string) => import("./cloudflare.js").CloudflareClient} [cloudflare] klien Cloudflare (diganti di test)
 * @property {import("./dns-wait.js").NameServers} [nameServers] (replaced in tests)
 */

/**
 * Nama folder release: waktu UTC + sha, sehingga urutan nama = urutan waktu.
 * @param {Date} date
 * @param {string} sha
 */
export function releaseName(date, sha) {
  const stamp = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${sha.slice(0, 12)}`;
}

/**
 * Pegang kunci app selama fn: deploy, rollback, restart, env, remove, restore, dan runtime-update tidak pernah
 * bersamaan di satu app. App dicek lagi setelah kunci didapat, karena bisa dihapus selama menunggu.
 * @template T
 * @param {{ paths: PlatformPaths, sys: System, space?: string | null }} ctx space: the one the caller was allowed into
 * @param {string} name
 * @param {import("./lock.js").LockKind} kind
 * @param {number} waitMs
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withAppLock(ctx, name, kind, waitMs, fn) {
  const { paths, sys } = ctx;
  // runtime-update mengunci beberapa app sekaligus, jadi pesannya harus menyebut app yang sibuk.
  const label = kind === "runtime" ? `app "${name}"` : "app";
  const unregistered = () => new DeployError(`app "${name}" belum terdaftar`);
  let entered = false;
  try {
    return await withLock(
      appPaths(paths, name).lock,
      kind,
      {
        sys,
        waitMs,
        rejectKinds: kind === "deploy" || kind === "rollback" ? ["deploy", "rollback"] : [],
        busy: (holder) => {
          if (kind === "deploy" && holder === "deploy") return "deploy lain untuk app ini sedang berjalan; coba lagi nanti";
          if (holder === "deploy" || holder === "rollback") return `${label} sedang di-deploy; coba lagi nanti`;
          return `${label} sedang dikerjakan (${holder}); coba lagi nanti`;
        },
      },
      async () => {
        entered = true;
        if (!isRegistered(paths, name)) throw unregistered();
        // Another space's app since: removed and registered again, or moved, during the wait.
        if (typeof ctx.space === "string" && ownerOf(paths, name) !== ctx.space) throw unregistered();
        if (STARTING.has(kind)) requireActive(paths, spaceOf(paths, name));
        return fn();
      },
    );
  } catch (error) {
    // Folder app ikut hilang (remove --purge): berkas kunci tidak bisa dibuat.
    if (!entered && /** @type {NodeJS.ErrnoException} */ (error)?.code === "ENOENT") throw unregistered();
    throw error;
  }
}

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** @param {string} file */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * @param {string} file
 * @param {string | null} content null = hapus
 */
export function writeOrRemove(file, content) {
  if (content === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/**
 * Ganti symlink current secara atomik (null = hapus).
 * @param {AppPaths} app
 * @param {string | null} release
 */
function pointCurrent(app, release) {
  if (release === null) {
    fs.rmSync(app.current, { force: true });
    return;
  }
  const tmp = `${app.current}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(path.join("releases", release), tmp);
  fs.renameSync(tmp, app.current);
}

/** @param {fs.Stats} stat */
function specialKind(stat) {
  if (stat.isBlockDevice()) return "perangkat blok";
  if (stat.isCharacterDevice()) return "perangkat karakter";
  if (stat.isFIFO()) return "FIFO";
  return stat.isSocket() ? "socket" : "jenis lain";
}

/**
 * Buka paket ke folder baru `dir`. Paket dibuat repo pihak lain dan diekstrak sebagai root, jadi tar bisa membuat node
 * perangkat dengan nomor disk server, yang lalu bisa dibaca app. Karena itu diekstrak di folder 700 (app yang sedang
 * jalan tidak bisa masuk), diperiksa, baru dipindah ke `dir`. Selain berkas biasa, folder, dan symlink bernama UTF-8:
 * ditolak. Bit setuid/setgid/sticky dibuang: berkasnya akan jadi milik root.
 * @param {System} sys
 * @param {string} archive
 * @param {string} dir belum ada; dihapus pemanggil kalau gagal
 */
function unpack(sys, archive, dir) {
  const closed = `${dir}.unpack.tmp`;
  fs.rmSync(closed, { recursive: true, force: true });
  try {
    fs.mkdirSync(closed, { mode: 0o700 });
    const inside = path.join(closed, "paket");
    fs.mkdirSync(inside);
    must(sys.run, "tar", ["-xzf", archive, "-C", inside, "--no-same-owner", "--no-same-permissions"]);
    checkEntries(inside);
    fs.renameSync(inside, dir);
  } finally {
    fs.rmSync(closed, { recursive: true, force: true });
  }
}

/**
 * Semua isi folder (tanpa mengikuti symlink). Nama dibaca sebagai byte: sebagai teks, nama yang bukan UTF-8 berubah
 * menjadi U+FFFD, dan yang diperiksa bisa berkas lain yang memang bernama begitu.
 * @param {string} root
 * @returns {Generator<{ file: Buffer, stat: fs.Stats, shown: string, utf8: boolean }>} shown: path relatif untuk pesan
 */
function* entriesIn(root) {
  const slash = Buffer.from("/");
  const pending = [Buffer.from(root)];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const name of fs.readdirSync(dir, { encoding: "buffer" })) {
      const file = Buffer.concat([dir, slash, name]);
      const stat = fs.lstatSync(file);
      const shown = file.toString("utf8").slice(root.length + 1).replace(/\p{Cc}/gu, "?");
      yield { file, stat, shown, utf8: Buffer.from(name.toString("utf8")).equals(name) };
      if (stat.isDirectory()) pending.push(file);
    }
  }
}

/** @param {fs.Stats} stat */
const isOrdinary = (stat) => stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
/** @param {string[]} lines */
const firstTen = (lines) => lines.slice(0, 10).map((line) => `\n  - ${line}`).join("");

/** @param {string} root */
function checkEntries(root) {
  /** @type {string[]} */
  const bad = [];
  for (const { file, stat, shown, utf8 } of entriesIn(root)) {
    if (!isOrdinary(stat)) bad.push(`${shown} (${specialKind(stat)})`);
    // Sebelum symlink dilewati: pemeriksaan lain (mis. checkStaticSymlinks) membaca nama sebagai teks.
    else if (!utf8) bad.push(`${shown} (nama bukan UTF-8)`);
    else if (!stat.isSymbolicLink() && (stat.mode & 0o7000) !== 0) fs.chmodSync(file, stat.mode & 0o777);
  }
  if (bad.length > 0) {
    throw new DeployError(`paket hanya boleh berisi berkas biasa, folder, dan symlink, dengan nama UTF-8; hapus dari "package":${firstTen(bad)}`);
  }
}

/**
 * Release dari Shiplite sebelum 0.4 belum pernah melewati checkEntries. Hanya node perangkat, FIFO, dan socket yang
 * ditolak; bit khusus dan nama yang tidak lazim diabaikan, supaya release lama yang wajar tetap bisa dipakai.
 * @param {string} dir
 * @param {string} release
 */
function checkOldRelease(dir, release) {
  const bad = [];
  for (const { stat, shown } of entriesIn(dir)) if (!isOrdinary(stat)) bad.push(`${shown} (${specialKind(stat)})`);
  if (bad.length > 0) {
    throw new DeployError(`rollback ditolak: release ${release} berisi yang bukan berkas biasa, folder, atau symlink:${firstTen(bad)}`);
  }
}

/**
 * Judul commit dari paket, lalu berkasnya dihapus supaya tidak ikut tersaji. Paket dibuat repo pihak lain dan
 * diekstrak sebagai root: symlink tidak diikuti, hanya file biasa yang dibaca, paling banyak 4 KB. Judul teks
 * tak tepercaya: baris pertama saja, tanpa karakter kontrol dan pembalik arah teks.
 * @param {string} dir folder release (belum aktif)
 * @returns {string} "" = tanpa judul
 */
function takeTitle(dir) {
  const file = path.join(dir, TITLE_FILE);
  let text = "";
  try {
    // O_NONBLOCK: membuka FIFO tanpa penulis tidak boleh menggantung deploy.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (fs.fstatSync(fd).isFile()) {
        const buffer = Buffer.alloc(TITLE_MAX_BYTES);
        text = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Tidak ada atau tidak bisa dibaca: deploy tetap jalan tanpa judul.
  }
  fs.rmSync(file, { recursive: true, force: true });
  let title = (text.split(/[\r\n\u2028\u2029]/)[0] ?? "")
    .replace(/\t/g, " ")
    .replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    // `cut -c` di workflow menghitung byte, jadi huruf terakhir bisa terpotong.
    .replace(/\ufffd+$/, "")
    .trim()
    .slice(0, TITLE_MAX_CHARS);
  if (!title.isWellFormed()) title = title.slice(0, -1);
  return title.trimEnd();
}

/** @param {PlatformPaths} paths those of the app's space @param {Manifest} manifest */
function refuseConflicts(paths, manifest) {
  const suffixes = suffixProblems(manifest.domains);
  if (suffixes.length > 0) throw new DeployError(`deploy.json ditolak:\n  - ${suffixes.join("\n  - ")}`);
  const clash = manifestConflicts(paths, manifest);
  if (clash.length > 0) throw new DeployError(`bentrok dengan app lain:\n  - ${clash.join("\n  - ")}`);
}

/**
 * Siapkan release di folder sementara: cek manifest, bentrok, env, versi Node/Python, folder shared.
 * @param {DeployOptions & { name: string, app: AppPaths, dir: string }} ctx
 * @returns {Manifest}
 */
function prepareRelease(ctx) {
  const { paths, sys, name, app, dir } = ctx;
  const manifestStat = fs.lstatSync(path.join(dir, "deploy.json"), { throwIfNoEntry: false });
  if (manifestStat !== undefined && (!manifestStat.isFile() || manifestStat.size > MANIFEST_MAX_BYTES)) {
    throw new DeployError("deploy.json di paket harus berkas biasa, paling besar 1 MB (bukan symlink atau folder)");
  }
  let manifest;
  try {
    manifest = parseManifest(JSON.parse(readManifestText(dir)));
  } catch (error) {
    if (error instanceof ManifestError) throw new DeployError(error.message);
    throw new DeployError("deploy.json tidak ada atau bukan JSON valid di paket");
  }
  if (manifest.name !== name) {
    throw new DeployError(`deploy.json berisi name "${manifest.name}", padahal key deploy ini untuk app "${name}"`);
  }
  refuseConflicts(paths, manifest);

  if (isService(manifest)) {
    if (fs.existsSync(path.join(dir, paths.platformDir)) || isLink(path.join(dir, paths.platformDir))) {
      throw new DeployError(`"${paths.platformDir}" dipakai platform, tidak boleh ada di paket`);
    }
    /** @type {[string, string[]][]} */
    const commands = [
      ...(manifest.start === null ? [] : [/** @type {[string, string[]]} */ (["start", manifest.start])]),
      ...manifest.workers.map((w) => /** @type {[string, string[]]} */ ([`workers.${w.name}`, w.start])),
      ...(manifest.release === null ? [] : [/** @type {[string, string[]]} */ (["release", manifest.release])]),
    ];
    for (const [label, command] of commands) {
      const problem = entryProblem(dir, manifest, command, label, app.user);
      if (problem !== null) throw new DeployError(problem);
    }
    if (manifest.type === "php") {
      if (manifest.root !== null && !fs.existsSync(path.join(dir, manifest.root, "index.php"))) {
        throw new DeployError(`tidak ada ${manifest.root}/index.php di paket`);
      }
      if (manifest.php_ini !== null && !fs.statSync(path.join(dir, manifest.php_ini), { throwIfNoEntry: false })?.isDirectory()) {
        throw new DeployError(`php_ini "${manifest.php_ini}" tidak ada di paket (harus folder)`);
      }
    }
    const envText = readOrNull(app.env) ?? "";
    const missing = missingEnv(envText, manifest.required_env);
    if (missing.length > 0) {
      throw new DeployError(`env belum diisi: ${missing.join(", ")} (sudo shiplite env ${name})`);
    }
    checkRuntime(paths, sys, manifest);
    refuseWithinActive(manifest.shared, readActiveManifest(paths, name));
    const kept = manifest.shared.map((shared) => keptFolders(dir, shared)); // refuses before anything is made
    const folders = kept.flatMap(({ folders: inside }) => inside);
    const denied = kept.flatMap(({ denied: inside }) => inside);
    if (manifest.type === "php" && manifest.root !== null) {
      const root = path.join(manifest.root, "."); // without ./ and the last slash
      denied.push(...manifest.shared.filter((shared) => isDenied(dir, shared, root)));
    }
    for (const shared of manifest.shared) {
      makeSharedFolder(sys, app, shared);
      linkSharedFolder(dir, shared);
    }
    if (manifest.type === "php" && manifest.shared.includes("storage") && fs.lstatSync(path.join(dir, "artisan"), { throwIfNoEntry: false })?.isFile()) {
      folders.push(...LARAVEL_FOLDERS.map((folder) => `storage/${folder}`));
    }
    createFolders(sys, app, [...new Set(folders)]);
    // After the links, which decide what a visitor can reach, and before the release command, which reads php.ini.
    writePhpFiles({ paths, sys }, dir, manifest, denied);
  } else {
    checkStaticSymlinks(dir);
    const root = manifest.root === "." ? dir : path.join(dir, manifest.root);
    if (!fs.existsSync(path.join(root, "index.html"))) {
      throw new DeployError(`tidak ada ${manifest.root}/index.html di paket`);
    }
  }
  return manifest;
}

/**
 * A shared folder of the active version belongs to the app. For a folder inside it, it would have to belong to root, and
 * the active version could no longer write to it: now, when this deployment fails, and after a rollback.
 * @param {string[]} shared
 * @param {Manifest | null} active
 */
function refuseWithinActive(shared, active) {
  if (!isService(active)) return;
  for (const folder of shared) {
    const outer = active.shared.find((other) => folder.startsWith(`${other}/`));
    if (outer !== undefined) {
      throw new DeployError(`folder shared "${folder}" berada di dalam "${outer}", folder shared versi yang sedang aktif. Pakai tetap "${outer}", supaya versi itu masih dapat menulis ke sana jika deployment ini dibatalkan`);
    }
  }
}

/** Limits for a shared folder that is in the package. */
const KEPT_MAX_ENTRIES = 1000;
const KEPT_MAX_DEPTH = 10;

/**
 * A shared folder that the package has as well may only be empty: folders and MARKERS.
 * @param {string} dir folder of the release (not active yet)
 * @param {string} shared
 * @returns {{ folders: string[], denied: string[] }} relative to the release: the folders in it, and which of those and of
 *   itself have a .htaccess that denies everything; that file goes with the folder (linkSharedFolder)
 */
function keptFolders(dir, shared) {
  for (const parent of foldersAbove(shared)) {
    const stat = fs.lstatSync(path.join(dir, parent), { throwIfNoEntry: false });
    if (stat === undefined) return { folders: [], denied: [] };
    // A link of the package may lead anywhere on the server.
    if (!stat.isDirectory()) throw new DeployError(`folder shared "${shared}" tidak dapat dipakai: "${parent}" di paket bukan folder biasa`);
  }
  const inRelease = path.join(dir, shared);
  const own = fs.lstatSync(inRelease, { throwIfNoEntry: false });
  if (own === undefined) return { folders: [], denied: [] };
  if (!own.isDirectory()) throw new DeployError(`"${shared}" di paket bukan folder biasa, padahal itu folder shared (data)`);
  /** @type {{ folders: string[], denied: string[] }} */
  const found = { folders: [], denied: [] };
  let count = 0;
  for (const { file, stat, shown } of entriesIn(inRelease)) {
    const rel = file.toString("utf8").slice(inRelease.length + 1);
    if (stat.isDirectory()) found.folders.push(`${shared}/${rel}`);
    else if (!stat.isFile() || !MARKERS.has(path.basename(rel)) || stat.size > MARKER_MAX_BYTES) {
      throw new DeployError(`folder "${shared}" ada di paket, padahal itu folder shared (data). Hapus "${shared}/${shown}" dari repositori atau hasil build, simpan berkas bawaan aplikasi di folder lain, atau keluarkan "${shared}" dari "shared" di deploy.json jika aplikasi tidak menulis ke sana. Yang boleh ada di folder shared hanya berkas penanda seperti .gitkeep`);
    } else if (path.basename(rel) === ".htaccess" && deniesEveryone(fs.readFileSync(file, "utf8"))) found.denied.push(path.dirname(`${shared}/${rel}`));
    count += 1;
    if (count > KEPT_MAX_ENTRIES || rel.split("/").length > KEPT_MAX_DEPTH) {
      throw new DeployError(`folder "${shared}" di paket terlalu dalam atau berisi terlalu banyak folder (paling dalam ${KEPT_MAX_DEPTH} tingkat, paling banyak ${KEPT_MAX_ENTRIES} isi)`);
    }
  }
  return found;
}

/**
 * @param {System} sys
 * @param {AppPaths} app
 * @param {string} shared
 */
function makeSharedFolder(sys, app, shared) {
  makeSharedParents(sys, app, shared);
  const target = path.join(app.shared, shared);
  // Directly in shared/ a link can only come from root, such as one to a larger disk.
  if (shared.includes("/") && fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === false) throw notAFolder(shared);
  fs.mkdirSync(target, { recursive: true });
  giveToApp(sys, app, target);
}

/**
 * Always, also a folder that is there already: it can belong to root, made by a restore before the first deployment, or as
 * the folder above a shared folder of another version (makeSharedParents). A folder directly in it can be one of those as
 * well; not deeper, because a shared folder has at most three levels.
 * @param {System} sys
 * @param {AppPaths} app
 * @param {string} target a shared folder that only root can replace
 */
function giveToApp(sys, app, target) {
  const stat = fs.lstatSync(target);
  // Before the folder around them: after that the app could put a link in their place.
  const inner = isRootOnly(target) ? fs.readdirSync(target).map((name) => path.join(target, name)) : [];
  for (const folder of [...inner.filter((dir) => isRootOnly(dir) && isSameKind(fs.lstatSync(dir), stat)), target]) {
    must(sys.run, "chown", [`${app.user}:${app.user}`, folder]);
    fs.chmodSync(folder, 0o750);
  }
}

/** @param {fs.Stats} a @param {fs.Stats} b */
const isSameKind = (a, b) => a.uid === b.uid && a.gid === b.gid && a.mode === b.mode;

/**
 * Before a rollback: since the version ran, a deployment that failed, or a restore, may have closed its shared folders to
 * make them the folders above another one.
 * @param {System} sys
 * @param {AppPaths} app
 * @param {Manifest} manifest
 */
function giveSharedBack(sys, app, manifest) {
  if (!isService(manifest)) return;
  for (const shared of manifest.shared) {
    // Where the app can write, it could put a link in the place of the folder; it is not locked out there either.
    if (![app.dir, app.shared, ...foldersAbove(shared).map((parent) => path.join(app.shared, parent))].every(isRootOnly)) continue;
    const target = path.join(app.shared, shared);
    // As in makeSharedFolder: a link directly in shared/ comes from root.
    const stat = shared.includes("/") ? fs.lstatSync(target, { throwIfNoEntry: false }) : fs.statSync(target, { throwIfNoEntry: false });
    if (stat?.isDirectory()) giveToApp(sys, app, target);
  }
}

/**
 * Put the link in the release, in the place of the empty folder of the package. keptFolders has seen that the folders
 * above it are no links; nobody but root can change the release.
 * @param {string} dir
 * @param {string} shared
 */
function linkSharedFolder(dir, shared) {
  const parents = foldersAbove(shared);
  for (const parent of parents) {
    const folder = path.join(dir, parent);
    if (fs.existsSync(folder)) continue;
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o755);
  }
  const link = path.join(dir, shared);
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(path.join("..", "..", ...parents.map(() => ".."), "shared", shared), link);
}

/**
 * The files a PHP app runs with (php.js), in its own release: all of them in "root" mode, only php.ini in "start" mode.
 * Every release needs them before activate(), also one that is there already: from before 0.6.1 it does not have them.
 * Each file is replaced in one step, because a running php-serve still reads the old one. Releases belong to root, so the
 * app cannot change them.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} releaseDir
 * @param {Manifest} manifest
 * @param {string[]} [denied] shared folders that the package closes; not given = a release that is there already
 */
export function writePhpFiles({ paths, sys }, releaseDir, manifest, denied) {
  if (manifest.type !== "php") return;
  const folder = path.join(releaseDir, paths.platformDir);
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (stat === undefined) fs.mkdirSync(folder);
  else if (!stat.isDirectory()) throw new DeployError(`"${paths.platformDir}" di release ${path.basename(releaseDir)} bukan folder`);
  fs.chmodSync(folder, 0o755);
  const app = appPaths(paths, manifest.name);
  /** @type {Reached | null} */
  let reached = { open: new Map(), closed: new Map() };
  if (manifest.root !== null) {
    reached = storedInPublic(app, releaseDir, manifest, denied ?? readDenied(sys, folder, manifest.shared), denied !== undefined);
    if (reached !== null) logStored(sys, reached);
    else if (denied !== undefined) throw new DeployError(`folder root "${manifest.root}" di paket menunjuk ke luar paket; pakai folder biasa di dalam paket`);
    // 0.6.0 accepted it, and going back is often urgent.
    else sys.log(`[deploy] peringatan: folder root "${manifest.root}" di versi ini menunjuk ke luar paket, sehingga berkas yang disimpan aplikasi di sana tidak dapat dilindungi dari pengunjung. Pakai folder biasa di dalam paket, lalu deploy ulang.`);
  }
  const files = phpFiles(manifest, app.current, { open: [...(reached?.open.keys() ?? [])].sort(), closed: [...(reached?.closed.keys() ?? [])].sort() });
  if (denied !== undefined && denied.length > 0) files.push({ name: DENIED_FILE, content: `${JSON.stringify([...new Set(denied)])}\n`, mode: 0o644 });
  for (const { name, content, mode } of files) {
    if (manifest.root === null && name !== "php.ini") continue;
    const file = path.join(folder, name);
    const tmp = `${file}.tmp`;
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, content, { flag: "wx" });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  }
}

/** Subfolder storage bawaan Laravel. Tanpa framework/views, setiap halaman gagal "Please provide a valid cache path". */
const LARAVEL_FOLDERS = ["framework/views", "framework/cache/data", "framework/sessions", "logs", "app/public"];

/**
 * Make folders inside the shared folders; what is there already is not changed. The app owns the shared folders and may
 * have put links in them, so this is done with its rights and not as root. A failure is only a warning: the health check
 * decides.
 * @param {System} sys
 * @param {AppPaths} app
 * @param {string[]} folders relative to shared/
 */
function createFolders(sys, app, folders) {
  if (folders.length === 0) return;
  /** @param {string} what @param {unknown} reason */
  const warn = (what, reason) => {
    // Alasannya bisa ditulis proses user app: satu baris saja.
    const text = String(reason instanceof Error ? reason.message : reason).slice(0, 300);
    sys.log(`[deploy] peringatan: ${what} tidak dapat dibuat: ${text}`.replace(/\p{Cc}+/gu, " "));
  };
  try {
    const failed = new Map(asAppUser(sys, app).call("mkdirs", { base: app.shared, folders }));
    for (const folder of folders) if (failed.has(folder)) warn(`folder ${folder}`, failed.get(folder));
  } catch (error) {
    warn("subfolder di folder shared", error);
  }
}

/**
 * Situs statis: setiap symlink di paket harus menunjuk ke dalam release. Caddy file_server mengikuti
 * symlink, jadi symlink ke luar bisa menyajikan file apa pun yang bisa dibaca user caddy (mis.
 * private key TLS semua domain). Dicek dengan path asli (realpath), karena symlink berantai bisa
 * keluar lewat ".." walau teks path-nya terlihat di dalam. Pakai realpath native (libc), bukan
 * fs.realpathSync versi JS yang menormalkan ".." di target symlink secara tekstual. Symlink rusak
 * juga ditolak.
 * @param {string} dir folder release (belum aktif)
 */
function checkStaticSymlinks(dir) {
  const root = fs.realpathSync.native(dir);
  /** @type {string[]} */
  const bad = [];
  /** @param {string} rel */
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const relPath = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        let target = null;
        try {
          target = fs.realpathSync.native(path.join(dir, relPath));
        } catch {
          target = null;
        }
        if (target === null || (target !== root && !target.startsWith(`${root}${path.sep}`))) bad.push(relPath);
      } else if (entry.isDirectory()) {
        walk(relPath);
      }
    }
  };
  walk("");
  if (bad.length > 0) {
    const shown = bad.slice(0, 10).join("\n  - ");
    throw new DeployError(`symlink ke luar paket (atau rusak) tidak diizinkan di situs statis:\n  - ${shown}`);
  }
}

/**
 * Opsi Node (dan flag V8) yang menerima nilai sebagai argumen terpisah ("--require ./pre.js"). Diambil dari
 * `node --help` Node 24: semua opsi bernilai, bukan hanya yang umum. Node menerima bentuk spasi untuk semuanya.
 */
const NODE_VALUE_OPTIONS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "-e", "--eval", "-p", "--print",
  "--env-file", "--env-file-if-exists", "-C", "--conditions", "--input-type", "--experimental-default-type",
  "--watch-path", "--watch-kill-signal", "--title", "--disable-warning", "--run", "--config-file",
  "--experimental-config-file", "--experimental-default-config-file", "--experimental-package-map",
  "--experimental-sea-config", "--build-snapshot-config", "--snapshot-blob", "--allow-fs-read", "--allow-fs-write",
  "--cpu-prof-dir", "--cpu-prof-interval", "--cpu-prof-name", "--heap-prof-dir", "--heap-prof-interval",
  "--heap-prof-name", "--heapsnapshot-near-heap-limit", "--heapsnapshot-signal", "--diagnostic-dir",
  "--report-dir", "--report-directory", "--report-filename", "--report-signal", "--redirect-warnings",
  "--disable-proto", "--dns-result-order", "--icu-data-dir", "--localstorage-file", "--max-http-header-size",
  "--max-old-space-size-percentage", "--network-family-autoselection-attempt-timeout", "--openssl-config",
  "--secure-heap", "--secure-heap-min", "--tls-cipher-list", "--tls-keylog", "--trace-event-categories",
  "--trace-event-file-pattern", "--unhandled-rejections", "--v8-pool-size", "--debug-port", "--inspect-port",
  "--inspect-publish-uid", "--experimental-test-isolation", "--experimental-test-tag-filter", "--test-isolation",
  "--test-concurrency", "--test-coverage-branches", "--test-coverage-exclude", "--test-coverage-functions",
  "--test-coverage-include", "--test-coverage-lines", "--test-global-setup", "--test-name-pattern",
  "--test-random-seed", "--test-reporter", "--test-reporter-destination", "--test-rerun-failures", "--test-shard",
  "--test-skip-pattern", "--test-timeout",
  // Flag V8 yang juga diterima Node dengan nilai terpisah.
  "--max-old-space-size", "--max-semi-space-size", "--stack-size", "--stack-trace-limit",
]);

/** @param {string} file */
function isLink(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * Cek file yang dijalankan perintah (start, worker, release). `label` dipakai di pesan:
 * "start", "workers.<nama>", atau "release". Mengembalikan pesan masalah, null = lolos.
 * @param {string} dir folder release (belum aktif)
 * @param {import("./manifest.js").ServiceManifest} manifest
 * @param {string[]} command
 * @param {string} label
 * @param {string} user user app (app-<nama>) yang menjalankan perintah
 * @returns {string | null}
 */
function entryProblem(dir, manifest, command, label, user) {
  if (manifest.type === "binary") {
    const file = command[0] ?? "";
    const stat = fs.statSync(path.join(dir, file), { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      return `file ${label} "${file}" tidak bisa dijalankan (bukan file executable di paket)`;
    }
    const root = fs.realpathSync.native(dir);
    const real = fs.realpathSync.native(path.join(dir, file));
    if (!real.startsWith(`${root}${path.sep}`)) return `file ${label} "${file}" menunjuk ke luar paket`;
    // Release milik root:root (chown -R saat deploy), jadi user app hanya mendapat izin "lainnya". Skrip #! juga
    // dibaca interpreternya, jadi butuh r selain x.
    const mode = stat.mode & 0o777;
    const script = startsWithShebang(real);
    const need = script ? 0o005 : 0o001;
    if ((mode & need) !== need) {
      const rule = script ? "skrip #! harus bisa dibaca dan dijalankan" : "file harus bisa dijalankan";
      return (
        `file ${label} "${file}" tidak bisa dijalankan user ${user} (izin ${mode.toString(8).padStart(3, "0")}): ` +
        `release milik root, jadi ${rule} semua user; tambahkan "chmod 755 ${file}" di build`
      );
    }
    return null;
  }
  // node [--opsi …] <file>: opsi Node di depan (mis. --disable-warning=…) dilewati; yang dicek file skripnya.
  let entry = command[1] ?? "";
  if (manifest.type === "node") {
    // Hanya argumen SEBELUM file skrip yang dibaca Node sebagai opsi; yang sesudahnya milik app (mis. "-p 3000").
    // Opsi dengan nilai terpisah ("--require ./pre.js") ditolak: nilainya bisa disangka file skrip.
    for (const arg of command.slice(1)) {
      if (!arg.startsWith("-")) break;
      if (NODE_VALUE_OPTIONS.has(arg)) {
        return `${label}: opsi "${arg}" dengan nilai terpisah tidak didukung di ${label}; tulis --opsi=<nilai>`;
      }
    }
    entry = command.slice(1).find((arg) => !arg.startsWith("-")) ?? "";
    if (entry === "") return `${label} tidak punya file skrip (hanya opsi Node): tulis node [--opsi=nilai] <file>`;
  }
  // python -m <modul>: modul dicari Python di vendor/ dan folder release, tidak dicek di sini.
  if (manifest.type === "python" && entry === "-m") return null;
  if (!fs.existsSync(path.join(dir, entry))) {
    return `file ${label} "${entry}" tidak ada di paket (cek "package" di deploy.json)`;
  }
  return null;
}

/** @param {string} file */
function startsWithShebang(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(2);
    return fs.readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") === "#!";
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The server must have the runtime of deploy.json (Node: major; PHP and Python: major.minor, because the wheels in vendor/
 * are built for one version of Python). PHP: all of its packages, because the CLI alone answers as well when PHP-FPM or an
 * extension is missing. Binary apps need no runtime.
 * @param {PlatformPaths} paths
 * @param {System} sys
 * @param {import("./manifest.js").ServiceManifest} manifest
 */
function checkRuntime(paths, sys, manifest) {
  const spec = runtimeOf(manifest);
  if (spec === null || spec.version === null) return;
  const home = runtimeHome(paths, spec.lang, spec.version);
  /** @type {string} */
  let found = "";
  if (spec.lang === "node") {
    const version = sys.run(`${home}/bin/node`, ["--version"]).stdout.trim();
    found = /^v(\d+)\./.exec(version)?.[1] ?? "";
  } else if (spec.lang === "php") {
    if (installedPhp({ paths, sys }, spec.version) !== null) found = spec.version;
  } else {
    const version = sys.run(`${paths.pythonPrefix}${spec.version}`, ["--version"]).stdout.trim();
    found = /^Python (\d+\.\d+)\./.exec(version)?.[1] ?? "";
  }
  if (found !== spec.version) {
    throw new DeployError(`server belum punya ${runtimeLabel(spec)}. Jalankan: sudo shiplite runtime add ${spec.lang} ${spec.version}`);
  }
}

/**
 * PORT di shared/.env menimpa PORT dari deploy.json, jadi app bisa mendengarkan di port lain daripada yang dicek.
 * Nilai itu hanya disebut kalau berupa angka: isi .env lain tidak boleh masuk log atau riwayat.
 * @param {AppPaths} app
 * @param {import("./manifest.js").ServiceManifest} manifest
 * @returns {string} tambahan untuk pesan health check yang gagal; "" = PORT bukan penyebabnya
 */
function portHint(app, manifest) {
  const value = envValue(readOrNull(app.env) ?? "", "PORT");
  if (value === undefined || value === String(manifest.port)) return "";
  const fix = `(hapus baris PORT: sudo shiplite env ${manifest.name})`;
  if (value === "") return `; PORT di shared/.env kosong, padahal port di deploy.json ${manifest.port} ${fix}`;
  const what = /^\d{1,5}$/.test(value) ? `PORT=${value} di shared/.env` : "PORT di shared/.env bukan nomor port dan";
  return `; ${what} berbeda dari port ${manifest.port} di deploy.json ${fix}`;
}

/**
 * What the health check saw, for the record of a deployment that fails.
 * @typedef {Partial<import("./failure-rules.js").Facts> & { healthStatus?: number | null }} SeenFacts healthStatus: the last
 *   HTTP status, of the health path itself and not of where it redirects to; null = it did not answer, or not any more
 */

/**
 * Health check; kalau gagal, pesannya juga menyebut PORT di .env yang tidak cocok.
 * @param {DeployOptions & { app: AppPaths, facts?: SeenFacts }} ctx
 * @param {import("./manifest.js").ServiceManifest} manifest
 */
async function waitHealthy(ctx, manifest) {
  try {
    await waitAnswering(ctx, manifest);
  } catch (error) {
    if (error instanceof DeployError) error.message += portHint(ctx.app, manifest);
    throw error;
  }
}

/**
 * Tunggu aplikasi menjawab health check, lalu pastikan masih hidup beberapa detik kemudian
 * (menangkap error yang datang belakangan, mis. 409 dari Telegram).
 * @param {DeployOptions & { app: AppPaths, facts?: SeenFacts }} ctx
 * @param {import("./manifest.js").ServiceManifest} manifest
 */
async function waitAnswering(ctx, manifest) {
  const { sys, app, facts = {} } = ctx;
  const url = `http://127.0.0.1:${manifest.port}${manifest.health}`;
  const timeoutMs = ctx.healthTimeoutMs ?? 60_000;
  const deadline = sys.monotonic() + timeoutMs;
  const ok = (/** @type {number} */ status) => status >= 200 && status < 400;
  const active = () => sys.run("systemctl", ["is-active", app.unit]).stdout.trim();
  // Restart otomatis oleh systemd = proses crash (systemd menahan state "activating" di antaranya).
  const restarts = () => Number(sys.run("systemctl", ["show", "-p", "NRestarts", "--value", app.unit]).stdout.trim()) || 0;

  facts.healthStatus = null;
  let silent = 0;
  const check = async () => {
    const status = await sys.httpStatus(url, 3_000);
    silent = status === 0 ? silent + 1 : 0;
    // One that hangs for some time does not answer, whatever it said before.
    if (status !== 0) facts.healthStatus = status;
    else if (silent >= 3) facts.healthStatus = null;
    return status;
  };
  const wrong = (/** @type {number} */ status) => `${url} menjawab HTTP ${status}, bukan 200 sampai 399`;

  let wasInactive = false;
  while (sys.monotonic() < deadline) {
    const state = active();
    if (state === "failed" || restarts() > 0) throw new DeployError(`${app.unit} crash saat start`);
    // The program ended without an error, so systemd does not start it again. Seen twice: a restart by somebody else also
    // has a moment in which the service is inactive.
    if (state === "inactive" && wasInactive) throw new DeployError(`${app.unit} berhenti tanpa kesalahan sebelum sehat`);
    wasInactive = state === "inactive";
    if (ok(await check())) {
      await sys.sleep(ctx.stableMs ?? 5_000);
      if (active() !== "active" || restarts() > 0) throw new DeployError(`${app.unit} berhenti setelah sempat sehat`);
      const again = await check();
      if (!ok(again)) throw new DeployError(again === 0 ? `${url} berhenti menjawab` : `${wrong(again)}, setelah sempat sehat`);
      sys.log(`[deploy] sehat: ${url}`);
      return;
    }
    await sys.sleep(1_000);
  }
  if (facts.healthStatus !== null) throw new DeployError(wrong(facts.healthStatus));
  throw new DeployError(`${url} tidak menjawab dalam ${Math.round(timeoutMs / 1000)} detik`);
}

/** One space on this server? No, when nobody can say. @param {PlatformPaths} paths */
function isSingleSpace(paths) {
  try {
    return readSpaces(paths).length === 1;
  } catch (error) {
    if (error instanceof DeployError) return false;
    throw error;
  }
}

/**
 * Let Caddy check the config of all sites. Its answer can be about the site of any app on the server, and the error goes
 * to a log that the members of one space read: with several spaces it has only the lines about the site of this app, and
 * all of the answer goes to the journal.
 * @param {{ paths: PlatformPaths, sys: System }} ctx
 * @param {string} site the file of this app
 */
export function validateCaddy({ paths, sys }, site) {
  const args = ["validate", "--config", paths.caddyfile, "--adapter", "caddyfile"];
  if (isSingleSpace(paths)) {
    must(sys.run, "caddy", args);
    return;
  }
  const { status, stdout, stderr } = sys.run("caddy", args);
  if (status === 0) return;
  const answer = (stderr || stdout).trim();
  sys.run("logger", ["-t", "shiplite"], { input: `[caddy] ${path.basename(site, ".caddy")}: caddy validate (${status})\n${answer}\n` });
  const own = answer.split("\n").filter((line) => line.includes(site) && !line.replaceAll(site, "").includes(paths.caddySites));
  throw new CommandError(
    `caddy validate gagal (kode ${status})${own.length > 0 ? `:\n${own.join("\n").slice(-800)}` : "; Caddy tidak menyebut situs aplikasi ini, jadi hubungi pengelola server (journalctl -t shiplite)"}`,
  );
}

/**
 * Tulis config Caddy app, validasi seluruh config, lalu reload Caddy tanpa downtime.
 * @param {{ paths: PlatformPaths, sys: System, app: AppPaths }} ctx
 * @param {string | null} site null = tanpa situs
 */
export function applyCaddy({ paths, sys, app }, site) {
  writeOrRemove(app.site, site);
  validateCaddy({ paths, sys }, app.site);
  must(sys.run, "systemctl", ["reload", "caddy"]);
}

/**
 * Jadikan release aktif: symlink current, systemd (node/python), health check, Caddy.
 * @param {DeployOptions & { app: AppPaths, name: string, facts?: SeenFacts }} ctx
 * @param {Manifest} manifest
 * @param {string} release
 */
async function activate(ctx, manifest, release) {
  const { paths, sys, app } = ctx;
  pointCurrent(app, release);
  // Before Caddy reloads: a static site's folder must be readable, a service's must be closed.
  protectReleases(sys, app, !isService(manifest));
  if (isService(manifest)) {
    writeOrRemove(app.dropIn, renderSystemdDropIn(manifest, serviceArgv(paths, app.current, manifest), app, paths));
    writeAppSpace(paths, ctx.name);
    writeDatabaseUnits(ctx, ctx.name);
    must(sys.run, "systemctl", ["daemon-reload"]);
    must(sys.run, "systemctl", ["enable", "--quiet", app.unit]);
    sys.log(`[deploy] restart ${app.unit}`);
    // Batas start systemd (5x/5 menit) dari crash sebelumnya tidak boleh memblokir versi ini.
    sys.run("systemctl", ["reset-failed", app.unit]);
    requireActive(paths, spaceOf(paths, ctx.name));
    must(sys.run, "systemctl", ["restart", app.unit]);
    await waitHealthy(ctx, manifest);
  } else {
    // Situs statis tidak punya service; kalau sebelumnya app node/python, matikan service-nya.
    if (fs.existsSync(app.dropIn)) {
      sys.run("systemctl", ["disable", "--now", "--quiet", app.unit]);
      writeOrRemove(app.dropIn, null);
      writeDatabaseUnits(ctx, ctx.name);
      must(sys.run, "systemctl", ["daemon-reload"]);
    }
  }
  // The health check took a while.
  requireActive(paths, spaceOf(paths, ctx.name));
  applyCaddy(ctx, renderCaddySite(manifest, app.current));
  await applyWorkers(ctx, manifest);
}

/**
 * Why a deployment failed: a freeze stops what it started, which looks like any other failure. What went wrong itself is
 * logged then, because it may have been something else.
 * @param {DeployOptions & { name: string }} ctx
 * @param {unknown} error
 */
function failureOf({ paths, sys, name }, error) {
  const failure = error instanceof DeployError ? error : new DeployError(error instanceof Error ? error.message : String(error));
  if (!knownFrozen(paths, name)) return failure;
  sys.log(`[deploy] penyebab: ${failure.message}`);
  return new DeployError(STOPPED_BY_FREEZE);
}

/**
 * @typedef {object} Snapshot
 * @property {string | null} release
 * @property {Manifest | null} manifest
 * @property {string | null} dropIn
 * @property {Record<string, import("./workers.js").SavedWorker>} workers
 * @property {string | null} site
 */

/**
 * @param {PlatformPaths} paths
 * @param {string} name
 * @param {AppPaths} app
 * @returns {Snapshot}
 */
function snapshot(paths, name, app) {
  const release = currentRelease(app);
  return {
    release,
    manifest: release === null ? null : readManifestIn(path.join(app.releases, release), name),
    dropIn: readOrNull(app.dropIn),
    workers: snapshotWorkers(paths, name),
    site: readOrNull(app.site),
  };
}

/**
 * The log of a deployment for its record when it fails.
 * @typedef {object} KeptLog
 * @property {string[]} lines the last ones
 * @property {(more: string[]) => void} add
 * @property {System} shown logs without keeping
 * @property {string | null} since end of the journal before the services were started
 */

/** A step in a stack trace of PHP, not a numbered line of the app itself. */
const TRACE_LINE_RE = /^\s*#\d+ (?:\/|\[internal function\]|\{main\}|phar:\/\/)/;

/**
 * What a unit wrote last, in the log of the deployment. One error of a PHP framework has more lines of stack trace
 * ("#12 /srv/…") than are printed here, and the message is above them: those lines are left out.
 * The record of a deployment gets other lines: only those since this version was started, because the lines of an attempt
 * before would explain the wrong failure.
 * @param {{ sys: System, kept?: KeptLog }} ctx
 * @param {string} unit
 * @param {boolean} isPhp
 * @param {string} command shows the whole log
 */
function logLastLines({ sys, kept }, unit, isPhp, command) {
  sys.log(`[deploy] log terakhir ${unit}:`);
  kept?.add(startLines(sys, unit, kept.since, (line) => !isPhp || !TRACE_LINE_RE.test(line)));
  const { stdout } = sys.run("journalctl", ["-u", unit, "-n", "400", "--no-pager", "-o", "cat"]);
  if (stdout.trim() === "") return;
  const all = stdout.trimEnd().split("\n");
  const lines = isPhp ? all.filter((line) => !TRACE_LINE_RE.test(line)) : all;
  if (lines.length > 0) (kept?.shown ?? sys).log(lines.slice(-40).join("\n"));
  if (lines.length < all.length) sys.log(`[deploy] Baris jejak PHP (#0, #1, dan seterusnya) tidak ditampilkan. Log lengkapnya ada di halaman Log aplikasi ini di panel, atau: ${command}`);
}

/**
 * Kembalikan kondisi sebelum activate(). Error di sini hanya dicatat, supaya error aslinya
 * tetap yang dilaporkan. In a frozen space nothing is started: the units are only enabled, by which freezing knows that
 * they belong to the version that is current again (stopApp in space-freeze.js).
 * @param {DeployOptions & { app: AppPaths, name: string, kept?: KeptLog }} ctx
 * @param {Snapshot} before
 * @param {Manifest} failed of the version that did not work
 */
async function restore(ctx, before, failed) {
  const { sys, app, paths, name } = ctx;
  const isPhp = failed.type === "php";
  const frozen = knownFrozen(paths, name);
  const attempt = async (/** @type {string} */ label, /** @type {() => unknown} */ fn) => {
    try {
      await fn();
    } catch (error) {
      sys.log(`[deploy] pemulihan (${label}) gagal: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  if (isService(before.manifest) || fs.existsSync(app.dropIn)) {
    logLastLines(ctx, app.unit, isPhp, `sudo shiplite logs ${name}`);
  }
  await attempt("current", () => pointCurrent(app, before.release));
  // Back to what the restored version needs: a service that was briefly a static site is closed again, and the other way.
  // Decided from the snapshot, not the manifest: a live static site whose deploy.json cannot be read (before.manifest
  // null) must still be opened for Caddy, so a deployed version with no service drop-in is served.
  await attempt("izin folder", () => protectReleases(sys, app, before.release !== null && before.dropIn === null));
  await attempt("systemd", () => {
    writeOrRemove(app.dropIn, before.dropIn);
    writeDatabaseUnits(ctx, name);
    must(sys.run, "systemctl", ["daemon-reload"]);
    if (before.dropIn !== null && before.release !== null) {
      sys.run("systemctl", ["enable", "--quiet", app.unit]);
      if (frozen) return must(sys.run, "systemctl", ["stop", app.unit]);
      sys.run("systemctl", ["reset-failed", app.unit]);
      must(sys.run, "systemctl", ["restart", app.unit]);
    } else {
      sys.run("systemctl", ["disable", "--now", "--quiet", app.unit]);
    }
  });
  // Worker: log yang gagal dicetak dulu (sebelum drop-in-nya diganti), lalu daftar lama dikembalikan.
  for (const worker of installedWorkers(paths, name)) {
    const unit = workerUnit(name, worker);
    if (workerHealthy(sys, unit)) continue;
    logLastLines(ctx, unit, isPhp, `sudo shiplite logs ${name} --worker ${worker}`);
  }
  await attempt("worker", async () => {
    await restoreWorkers(ctx, name, before.workers, before.release !== null && !frozen);
    if (before.release === null || !frozen) return;
    for (const worker of Object.keys(before.workers)) sys.run("systemctl", ["enable", "--quiet", workerUnit(name, worker)]);
  });
  await attempt("caddy", () => {
    writeOrRemove(app.site, before.site);
    validateCaddy(ctx, app.site);
    must(sys.run, "systemctl", ["reload", "caddy"]);
  });
  sys.log(before.release === null ? "[deploy] dikembalikan: app tidak aktif (deploy pertama gagal)" : `[deploy] dikembalikan ke release ${before.release}`);
}

/**
 * Hapus release lama; current, previous, dan KEEP_RELEASES terbaru tetap ada.
 * @param {AppPaths} app
 * @param {string[]} protect
 */
function pruneReleases(app, protect) {
  const releases = fs
    .readdirSync(app.releases)
    .filter((entry) => !entry.endsWith(".tmp"))
    .sort();
  const keep = new Set([...releases.slice(-KEEP_RELEASES), ...protect]);
  for (const entry of releases) {
    if (!keep.has(entry)) fs.rmSync(path.join(app.releases, entry), { recursive: true, force: true });
  }
}

const KEPT_LOG_LINES = 400;

/**
 * The same system, that also keeps the last lines it logged.
 * @param {System} shown
 * @returns {{ sys: System, kept: KeptLog }}
 */
export function keepLog(shown) {
  /** @type {string[]} */
  const lines = [];
  const add = (/** @type {string[]} */ more) => {
    lines.push(...more.slice(-KEPT_LOG_LINES));
    lines.splice(0, lines.length - KEPT_LOG_LINES);
  };
  const log = (/** @type {string} */ message) => {
    add(message.split("\n"));
    shown.log(message);
  };
  return { sys: Object.create(shown, { log: { value: log, enumerable: true } }), kept: { lines, add, shown, since: null } };
}

/** What is known of a deployment when it fails. @typedef {{ at: string | null, title: string, facts: SeenFacts }} Attempt */

/**
 * Record a deployment that failed. In a frozen space nothing changes when the work did not even begin.
 * @param {{ paths: PlatformPaths, sys: System, name: string, sha: string }} given
 * @param {unknown} error
 * @param {string[]} [lines] of its log
 * @param {Attempt} [attempt] at null = it did not begin
 */
async function recordAttempt({ paths, sys, name, sha }, error, lines = [], { at, title, facts } = { at: null, title: "", facts: {} }) {
  if (at === null && knownFrozen(paths, name)) return;
  const reason = messageOf(error);
  await recordFailure({ paths, sys }, name, {
    source: "server",
    sha,
    title: title || null,
    branch: null,
    run: null,
    step: null,
    at: at ?? sys.now().toISOString(),
    text: [...lines, reason].join("\n"),
    facts: { ...facts, error: reason },
  });
}

const PACKAGE_MAX_BYTES = 1024 ** 3;

/**
 * Write the package that arrives to a file. When that fails, the file goes, and the deployment is recorded as failed: only
 * in failures.json, because the lock of the app is not held here.
 * @param {{ paths: PlatformPaths, sys: System, name: string, sha: string, archive: string, source: NodeJS.ReadableStream, maxBytes?: number }} given
 */
export async function receivePackage(given) {
  const { sys, archive, source, maxBytes = PACKAGE_MAX_BYTES } = given;
  let received = 0;
  const limit = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.length;
      done(received > maxBytes ? new DeployError("paket lebih dari 1 GB") : null, chunk);
    },
  });
  try {
    await pipeline(source, limit, fs.createWriteStream(archive, { mode: 0o600 }));
  } catch (error) {
    fs.rmSync(archive, { force: true }); // first: the disk can be full
    await recordAttempt(given, error);
    throw error;
  }
  sys.log(`[deploy] paket diterima: ${(received / 1024 / 1024).toFixed(1)} MB`);
}

/**
 * Deploy paket build untuk app terdaftar. One that fails is recorded (failures.js), whatever the reason.
 * @param {DeployOptions & { name: string, sha: string, archive: string, repository?: string }} given
 */
export async function deploy(given) {
  const { paths, name, sha, archive } = given;
  if (!isRegistered(paths, name)) throw new DeployError(`app "${name}" belum terdaftar (sudo shiplite register ${name})`);
  if (!SHA_RE.test(sha)) throw new DeployError("commit sha tidak valid");
  const app = appPaths(paths, name);
  const { sys, kept } = keepLog(given.sys);
  const opts = { ...given, sys };
  /** @type {Attempt} */
  const attempt = { at: null, title: "", facts: {} };
  let isActive = false;

  const work = async () => {
    const ctx = { ...inSpaceOf(opts, name), app, kept, facts: attempt.facts };
    const owner = spaceOf(paths, name);
    const release = releaseName(sys.now(), sha);
    const dir = path.join(app.releases, release);
    const tmp = `${dir}.tmp`;
    const newRef = () => ({
      release,
      sha,
      at: sys.now().toISOString(),
      ...(opts.repository ? { repository: opts.repository } : {}),
      ...(attempt.title ? { title: attempt.title } : {}),
    });
    /** Put it in the history, which older panels read as well. Why it failed matters more than an error here. @param {ReturnType<typeof newRef>} ref @param {string} error */
    const addFailed = (ref, error) => {
      attempt.at = ref.at;
      try {
        const state = readState(app, name);
        const reason = cutText(withoutSecrets(ctx, name, error), 300);
        writeState(app, { ...state, history: [...state.history, { ...ref, result: "failed", error: reason }] });
      } catch (problem) {
        sys.run("logger", ["-t", "shiplite"], { input: `[deploy] ${name}: riwayat tidak dapat ditulis: ${messageOf(problem)}\n` });
      }
    };
    /** @type {Manifest} */
    let manifest;
    try {
      await requireDiskRoom(ctx, owner);
      fs.mkdirSync(app.releases, { recursive: true });
      fs.rmSync(tmp, { recursive: true, force: true });
      unpack(sys, archive, tmp);
      attempt.title = takeTitle(tmp);
      manifest = prepareRelease({ ...ctx, dir: tmp });
      const warning = memoryWarning(paths, name, manifest);
      if (warning !== null) sys.log(`[deploy] peringatan: ${warning}`);
      // DNS sebelum app disentuh: bentrok = deploy ditolak; Cloudflare bermasalah = peringatan saja.
      // It waits for new records: Caddy asks for a certificate as soon as it hears of a domain, and must not be too early.
      if (opts.dns !== false) await ensureAppDns(ctx, name, manifest.domains, { wait: true });
      must(sys.run, "chown", ["-R", "-h", "root:root", tmp]);
      fs.renameSync(tmp, dir);
    } catch (error) {
      fs.rmSync(tmp, { recursive: true, force: true });
      addFailed(newRef(), messageOf(error));
      throw error;
    }
    sys.log(`[deploy] ${name}: release ${release} (${manifest.type}, ${manifest.domains.length > 0 ? manifest.domains.join(", ") : "tanpa domain"})`);

    const state = readState(app, name);
    const ref = newRef();
    if (isService(manifest)) attempt.facts.port = manifest.port;
    // Perintah release (mis. migrasi) jalan di folder release baru sebelum versi lama disentuh.
    try {
      requireActive(paths, owner); // unpacking and DNS took a while
      runRelease(ctx, manifest, dir);
      requireActive(paths, owner); // a command that a freeze stopped can still answer 0
      // That can take minutes: another app may have taken the domain or port since.
      refuseConflicts(ctx.paths, manifest);
    } catch (error) {
      const failure = failureOf(ctx, error);
      sys.log(`[deploy] GAGAL: ${failure.message}`);
      fs.rmSync(dir, { recursive: true, force: true });
      addFailed(ref, failure.message);
      throw failure;
    }
    const before = snapshot(paths, name, app);
    const domainsBefore = readActiveManifest(paths, name)?.domains ?? [];
    const uncertified = missingCertificates(paths, manifest.domains);
    if (isService(manifest)) kept.since = journalEnd(sys);
    try {
      await activate(ctx, manifest, release);
    } catch (error) {
      // The old version is about to take its place.
      if (isService(manifest)) Object.assign(attempt.facts, startFacts(sys, app.unit, { since: kept.since, root: paths.root }));
      const failure = failureOf(ctx, error);
      sys.log(`[deploy] GAGAL: ${failure.message}`);
      await restore(ctx, before, manifest);
      fs.rmSync(dir, { recursive: true, force: true });
      addFailed(ref, failure.message);
      throw failure;
    }

    writeState(app, {
      name,
      current: ref,
      previous: before.release === null ? state.previous : state.current,
      history: [...state.history, { ...ref, result: "ok", doneAt: sys.now().toISOString() }],
    });
    isActive = true;
    // It runs, in the slice of its new space: nothing is left of a move that stopped halfway.
    if (movingFrom(paths, name) !== null) {
      await finishMove(ctx, name).catch((error) => {
        // The cause can name a file of the space it came from.
        sys.run("logger", ["-t", "shiplite"], { input: `[deploy] ${name}: pemindahan belum selesai dicatat: ${error.message}\n` });
        sys.log("[deploy] ! Pemindahan ke ruang ini belum selesai dicatat. Jalankan pemindahan sekali lagi.");
      });
    }
    if (opts.dns !== false) await pruneAppDns(ctx, name, manifest.domains, domainsBefore);
    const after = readState(app, name);
    pruneReleases(app, [release, after.previous?.release ?? ""].filter(Boolean));
    for (const domain of uncertified) {
      sys.log(`[deploy] Sertifikat HTTPS untuk ${domain} sedang disiapkan; situs dapat dibuka setelah selesai, biasanya kurang dari satu menit.`);
    }
    sys.log(`[deploy] ${name} ${sha.slice(0, 7)} aktif ✅`);
    return owner;
  };

  let space;
  try {
    space = await withAppLock(opts, name, "deploy", DEPLOY_LOCK_WAIT_MS, work);
  } catch (error) {
    // Without the lock of the app, which another process can have: state.json is not written from here.
    if (!isActive) await recordAttempt(given, error, kept.lines, attempt);
    throw error;
  }
  removeUnusedFranken(opts);
  measureSoon(opts, space);
}

/**
 * Restart app aktif lalu tunggu sehat (setelah env diubah). Situs statis: cukup reload Caddy.
 * @param {DeployOptions & { name: string }} opts
 */
export async function restartApp(opts) {
  return withAppLock(opts, opts.name, "restart", APP_LOCK_WAIT_MS, () => restartUnlocked(opts));
}

/**
 * Isi restartApp tanpa mengambil kunci: untuk pemanggil yang sudah memegang kunci app ini.
 * @param {DeployOptions & { name: string, units?: string[] }} opts units: only these of the app's services and workers;
 *   for unfreezing (space-freeze.js), which starts them while the space is still frozen
 */
export async function restartUnlocked(opts) {
  const { paths, sys, name } = opts;
  if (!isRegistered(paths, name)) throw new DeployError(`app "${name}" belum terdaftar`);
  const app = appPaths(paths, name);
  const manifest = readActiveManifest(paths, name);
  if (manifest === null) throw new DeployError(`app "${name}" belum pernah di-deploy`);
  if (manifest.type === "static") {
    must(sys.run, "systemctl", ["reload", "caddy"]);
    return;
  }
  const { units } = opts;
  const allowed = () => {
    if (units === undefined && inFrozenSpace(paths, name)) requireActive(paths, spaceOf(paths, name));
  };
  allowed();
  if (units === undefined || units.includes(app.unit)) {
    sys.run("systemctl", ["reset-failed", app.unit]);
    must(sys.run, "systemctl", ["restart", app.unit]);
    await waitHealthy({ ...opts, app }, manifest);
  }
  allowed(); // the health check took a while
  await restartWorkers(opts, manifest, units);
}

/**
 * Kembali ke release sebelumnya (state.previous).
 * @param {DeployOptions & { name: string }} opts
 */
export async function rollback(opts) {
  const { paths, sys, name } = opts;
  if (!isRegistered(paths, name)) throw new DeployError(`app "${name}" belum terdaftar`);
  const app = appPaths(paths, name);
  return withAppLock(opts, name, "rollback", APP_LOCK_WAIT_MS, async () => {
    const ctx = { ...inSpaceOf(opts, name), app };
    const state = readState(app, name);
    const target = state.previous;
    if (target === null || !fs.existsSync(path.join(app.releases, target.release))) {
      throw new DeployError("tidak ada release sebelumnya untuk rollback");
    }
    const manifest = readManifestIn(path.join(app.releases, target.release), name);
    if (manifest === null) throw new DeployError(`deploy.json release ${target.release} rusak`);
    checkOldRelease(path.join(app.releases, target.release), target.release);
    // A release from before 0.6.1 ran without the PHP packages, so nothing says that they are there.
    if (manifest.type === "php") checkRuntime(paths, sys, manifest);
    // Another space may have taken a domain or the port since. Within the space the health check and Caddy decide, as before.
    const taken = [...suffixProblems(manifest.domains), ...foreignConflicts(ctx.paths, manifest)];
    if (taken.length > 0) throw new DeployError(`rollback ditolak:\n  - ${taken.join("\n  - ")}`);
    // Before activate(): what fails here has not touched the running version, so that one is not restarted.
    try {
      writePhpFiles({ paths, sys }, path.join(app.releases, target.release), manifest);
      giveSharedBack(sys, app, manifest);
    } catch (error) {
      throw failureOf(ctx, error);
    }
    const current = readActiveManifest(paths, name);
    const before = snapshot(paths, name, app);
    try {
      await activate(ctx, manifest, target.release);
    } catch (error) {
      const failure = failureOf(ctx, error);
      await restore(ctx, before, manifest);
      throw failure;
    }
    const ref = { ...target, at: sys.now().toISOString() };
    writeState(app, {
      name,
      current: ref,
      previous: state.current,
      history: [...state.history, { ...ref, result: "rollback" }],
    });
    sys.log(`[rollback] ${name} kembali ke ${target.release} ✅`);
    // Rollback tidak memanggil Cloudflare (juga dipakai panel lewat agent); cukup beri saran.
    /** @type {ReturnType<typeof spaceModes>} */
    let modes = {};
    try {
      modes = spaceModes(ctx);
    } catch {
      // Rollback sudah berhasil dan ini hanya saran: dns-sync sendiri yang menolak berkas rusak.
    }
    const back = manifest.domains.filter((d) => !(current?.domains ?? []).includes(d) && modes[d] !== "manual");
    if (back.length > 0 && fs.existsSync(ctx.paths.dnsConfig)) {
      sys.log(`[dns] domain ${back.join(", ")} kembali dipakai; jalankan sudo shiplite dns-sync ${name} kalau record-nya sudah terhapus`);
    }
  });
}
