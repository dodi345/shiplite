// @ts-check
// Runtimes of apps (`shiplite runtime …`). Node: /opt/runtimes/node/<full version> and a link per version; the sha256 of
// every download is compared before it is used, and after a failure no file is left and setup.json is unchanged. Python
// and PHP (lib/php-packages.js) come from apt.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { APP_LOCK_WAIT_MS, restartUnlocked, withAppLock } from "./deploy.js";
import { RuntimeError } from "./errors.js";
import { installedPhp, installPhp, newerPhp, removePhp, removeUnusedFranken, upgradePhp } from "./php-packages.js";
import { unitsWithOldPhp } from "./php-running.js";
import { appPaths, listAppNames, readManifestIn, readState } from "./registry.js";
import { NODE_DIST, PYTHON_PPA, SYSTEM_PYTHON } from "./runtime-sources.js";
import { checkSupported, readSetup, runtimeHome, runtimeLabel, runtimeOf, writeSetup } from "./runtime.js";
import { inFrozenSpace, knownFrozen } from "./spaces.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./runtime.js").RuntimeSpec} RuntimeSpec */
/** @typedef {import("./deploy.js").DeployOptions & { fetch?: typeof fetch }} RuntimeContext */
/** @typedef {{ app: string, where: "aktif" | "sebelumnya" }} RuntimeUser */

/** Yang dipasang install.sh sebelum Shiplite: dipakai server lama yang belum punya setup.json. */
/** @type {RuntimeSpec[]} */
const OLD_SERVER_RUNTIMES = [
  { lang: "node", version: "24" },
  { lang: "python", version: SYSTEM_PYTHON },
];
const LANG_ORDER = ["node", "php", "python", "go"];
/** Time limit of one download. */
const DOWNLOAD_TIMEOUT_MS = 20 * 60_000;
const INDEX_TIMEOUT_MS = 10_000;
const INDEX_MAX_AGE_MS = 24 * 3_600_000;
/** Jeda setelah gagal, supaya halaman Runtime tidak menunggu batas waktu jaringan setiap kali dibuka. */
const INDEX_RETRY_MS = 10 * 60_000;
/** Semua mayor mulai ini disimpan, supaya mayor yang baru ditanyakan sudah ada di cache. */
const OLDEST_CACHED_MAJOR = 20;

/** @param {RuntimeSpec} a */
const same = (a) => (/** @type {RuntimeSpec} */ b) => a.lang === b.lang && a.version === b.version;

/** @param {unknown} error */
function errorText(error) {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message;
}

/** @param {string} dir */
const listDir = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/**
 * App yang release aktif atau release sebelumnya memakai runtime ini (release sebelumnya dibutuhkan rollback).
 * @param {PlatformPaths} paths
 * @param {RuntimeSpec} spec
 * @returns {RuntimeUser[]}
 */
export function runtimeUsers(paths, spec) {
  /** @type {RuntimeUser[]} */
  const users = [];
  for (const name of listAppNames(paths)) {
    const app = appPaths(paths, name);
    const state = readState(app, name);
    /** @type {[RuntimeUser["where"], import("./registry.js").ReleaseRef | null][]} */
    const refs = [
      ["aktif", state.current],
      ["sebelumnya", state.previous],
    ];
    for (const [where, ref] of refs) {
      if (ref === null) continue;
      const manifest = readManifestIn(path.join(app.releases, ref.release), name);
      const used = manifest === null ? null : runtimeOf(manifest);
      if (used !== null && same(spec)(used)) users.push({ app: name, where });
    }
  }
  return users;
}

/**
 * The full installed version: where the link of a Node version points to, what python3.x answers, or the version of the
 * PHP packages. null = not installed, and always for Go.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 * @returns {string | null}
 */
export function installedFull(ctx, spec) {
  const { paths, sys } = ctx;
  if (spec.version === null) return null;
  if (spec.lang === "python") {
    const result = sys.run(`${paths.pythonPrefix}${spec.version}`, ["--version"]);
    const full = /^Python (\d+\.\d+\.\d+)/.exec(result.stdout.trim())?.[1] ?? null;
    return result.status === 0 && full?.startsWith(`${spec.version}.`) ? full : null;
  }
  if (spec.lang === "php") return installedPhp(ctx, spec.version);
  const home = runtimeHome(paths, spec.lang, spec.version);
  if (!fs.existsSync(path.join(home, "bin", "node"))) return null;
  try {
    return path.basename(fs.readlinkSync(home));
  } catch {
    return spec.version; // folder biasa, bukan symlink
  }
}

/**
 * @param {RuntimeContext} ctx
 * @param {string} url
 * @param {number} timeoutMs
 */
async function request(ctx, url, timeoutMs) {
  /** @type {Response} */
  let res;
  try {
    res = await (ctx.fetch ?? fetch)(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new RuntimeError(`${url} tidak dapat diunduh: ${errorText(error)}`);
  }
  if (!res.ok || res.body === null) {
    await res.body?.cancel();
    throw new RuntimeError(`${url} tidak dapat diunduh (HTTP ${res.status})`);
  }
  return res;
}

/**
 * Unduh ke file sambil menghitung sha256 (tanpa menampung seluruh isi di memori).
 * @param {RuntimeContext} ctx
 * @param {string} url
 * @param {string} file
 * @returns {Promise<string>} sha256 hex
 */
async function download(ctx, url, file) {
  const res = await request(ctx, url, DOWNLOAD_TIMEOUT_MS);
  const hash = crypto.createHash("sha256");
  const tap = new Transform({
    transform(chunk, _encoding, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    const body = /** @type {import("node:stream/web").ReadableStream} */ (res.body);
    await pipeline(Readable.fromWeb(body), tap, fs.createWriteStream(file, { mode: 0o600 }));
  } catch (error) {
    throw new RuntimeError(`${url} gagal diunduh: ${errorText(error)}`);
  }
  return hash.digest("hex");
}

/**
 * Unduh ke <runtimes>/.download, cek sha256, siapkan isi di <dir>.tmp, lalu rename ke <dir>. Gagal di langkah
 * mana pun: unduhan dan <dir>.tmp dihapus, <dir> tidak dibuat. Isi unduhan baru disentuh setelah sha256 cocok.
 * @param {RuntimeContext} ctx
 * @param {{ url: string, sha256: string, what: string, dir: string, unpack: (file: string, tmp: string) => void }} job
 */
async function installVerified(ctx, job) {
  fs.mkdirSync(path.dirname(job.dir), { recursive: true, mode: 0o755 });
  const downloads = path.join(ctx.paths.runtimes, ".download");
  fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
  const file = path.join(downloads, path.basename(new URL(job.url).pathname));
  const tmp = `${job.dir}.tmp`;
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    ctx.sys.log(`Mengunduh ${job.what}: ${job.url}`);
    if ((await download(ctx, job.url, file)) !== job.sha256) {
      throw new RuntimeError(`checksum ${job.what} tidak cocok; tidak dipasang`);
    }
    fs.mkdirSync(tmp, { mode: 0o755 });
    job.unpack(file, tmp);
    fs.renameSync(tmp, job.dir);
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Pastikan patch terbaru Node mayor ini ada di <runtimes>/node/<full> (symlink mayor tidak disentuh).
 * @param {RuntimeContext} ctx
 * @param {string} major
 * @returns {Promise<string>} versi lengkap
 */
async function installNode(ctx, major) {
  const { paths, sys } = ctx;
  const shasums = `${NODE_DIST}/latest-v${major}.x/SHASUMS256.txt`;
  const text = await (await request(ctx, shasums, 60_000)).text();
  const line = new RegExp(`^([0-9a-f]{64})  node-v(${major}\\.\\d+\\.\\d+)-linux-x64\\.tar\\.gz$`);
  const match = text
    .split("\n")
    .map((l) => line.exec(l.trim()))
    .find((m) => m !== null);
  if (!match) throw new RuntimeError(`tarball Node ${major} linux-x64 tidak ada di ${shasums}`);
  const [, sha256 = "", full = ""] = match;
  const dir = path.join(paths.runtimes, "node", full);
  if (fs.existsSync(dir)) return full;
  await installVerified(ctx, {
    // Folder per versi, bukan latest-v<mayor>.x yang berpindah saat patch baru terbit.
    url: `${NODE_DIST}/v${full}/node-v${full}-linux-x64.tar.gz`,
    sha256,
    what: `Node ${full}`,
    dir,
    unpack: (file, tmp) => {
      const result = sys.run("tar", ["-xzf", file, "-C", tmp, "--strip-components=1", "--no-same-owner"]);
      if (result.status !== 0) throw new RuntimeError(`tarball Node ${full} gagal diekstrak: ${result.stderr.trim()}`);
      const version = sys.run(path.join(tmp, "bin", "node"), ["--version"]).stdout.trim();
      if (version !== `v${full}`) throw new RuntimeError(`bin/node Node ${full} menjawab "${version}"; tidak dipasang`);
    },
  });
  return full;
}

/**
 * Python dari apt: SYSTEM_PYTHON dari arsip Ubuntu, versi lain dari PPA Canonical (lihat runtime-sources.js).
 * @param {RuntimeContext} ctx
 * @param {string} version
 * @returns {string} versi lengkap
 */
function installPython(ctx, version) {
  const { sys } = ctx;
  try {
    if (version !== SYSTEM_PYTHON) must(sys.run, "add-apt-repository", ["-y", PYTHON_PPA]);
    must(sys.run, "apt-get", ["install", "-y", "-q", `python${version}`]);
  } catch (error) {
    throw new RuntimeError(`Python ${version} gagal dipasang: ${errorText(error)}`);
  }
  const full = installedFull(ctx, { lang: "python", version });
  if (full === null) throw new RuntimeError(`python${version} tidak dapat dijalankan setelah apt-get install`);
  return full;
}

/**
 * Arahkan <runtimes>/<bahasa>/<versi> ke folder versi lengkap secara atomik (symlink sementara + rename).
 * @param {PlatformPaths} paths
 * @param {RuntimeSpec} spec
 * @param {string} full
 */
function pointLink(paths, spec, full) {
  const link = runtimeHome(paths, spec.lang, /** @type {string} */ (spec.version));
  const tmp = `${link}.tmp-link`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(full, tmp);
  fs.renameSync(tmp, link);
}

/**
 * @param {PlatformPaths} paths
 * @param {RuntimeSpec} spec
 */
function record(paths, spec) {
  const { runtimes } = readSetup(paths);
  if (!runtimes.some(same(spec))) writeSetup(paths, [...runtimes, spec]);
}

/**
 * Pasang runtime lalu catat di setup.json. Yang sudah terpasang tidak diunduh ulang (patch baru: updateRuntime).
 * Versi harus ada di runtimes.txt hanya kalau belum terpasang.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 * @returns {Promise<{ full: string, already: boolean }>} go: full ""
 */
export async function addRuntime(ctx, spec) {
  const { paths } = ctx;
  if (spec.version === null) {
    const already = readSetup(paths).runtimes.some(same(spec));
    record(paths, spec);
    return { full: "", already };
  }
  const current = installedFull(ctx, spec);
  if (current !== null) {
    record(paths, spec);
    return { full: current, already: true };
  }
  checkSupported(spec);
  /** @type {string} */
  let full;
  if (spec.lang === "python") {
    full = installPython(ctx, spec.version);
  } else if (spec.lang === "php") {
    full = await installPhp(ctx, spec.version);
  } else {
    full = await installNode(ctx, spec.version);
    pointLink(paths, spec, full);
  }
  record(paths, spec);
  return { full, already: false };
}

/**
 * Pegang kunci semua app (berurutan sesuai daftar) selama fn.
 * @template T
 * @param {RuntimeContext} ctx
 * @param {string[]} names
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withAppLocks(ctx, names, fn) {
  const [name, ...rest] = names;
  if (name === undefined) return fn();
  return withAppLock(ctx, name, "runtime", APP_LOCK_WAIT_MS, () => withAppLocks(ctx, rest, fn));
}

/**
 * Hold the locks of all apps whose active release uses this runtime during fn. One busy app = nothing is changed.
 * @template T
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 * @param {(apps: string[]) => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withUsersLocked(ctx, spec, fn) {
  const activeUsers = () => [...new Set(runtimeUsers(ctx.paths, spec).filter((u) => u.where === "aktif").map((u) => u.app))];
  const apps = activeUsers();
  return withAppLocks(ctx, apps, async () => {
    // A deployment that ended while this waited can have added or removed a user, and a new one is not locked.
    if (activeUsers().join() !== apps.join()) {
      throw new RuntimeError(`daftar aplikasi yang memakai ${runtimeLabel(spec)} berubah selama menunggu; tidak ada yang diubah, coba lagi`);
    }
    return fn(apps);
  });
}

/**
 * restartUnlocked does not ask for a freeze when it gets units, so this asks: before the service, and before its workers,
 * because the health check of the service takes a while.
 * @param {RuntimeContext} ctx
 * @param {string} name
 * @param {string[]} units
 * @returns {Promise<boolean>} false = the space is frozen
 */
async function restartUnits(ctx, name, units) {
  const { unit: service } = appPaths(ctx.paths, name);
  for (const part of [units.filter((unit) => unit === service), units.filter((unit) => unit !== service)]) {
    if (part.length === 0) continue;
    if (inFrozenSpace(ctx.paths, name)) return false;
    await restartUnlocked({ ...ctx, name, units: part });
  }
  return true;
}

/**
 * Install newer packages, then restart what runs with the PHP they replaced. That is looked up again every time, so a
 * second run restarts what a first one did not reach. The packages cannot go back: an app that does not start again is
 * reported at the end, after the others.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec & { version: string }} spec
 * @param {string} from
 * @returns {Promise<{ from: string, to: string, restarted: string[] }>}
 */
async function updatePhp(ctx, spec, from) {
  const { paths, sys } = ctx;
  const newer = await newerPhp(ctx, spec.version);
  if (!newer && unitsWithOldPhp(ctx).length === 0) return { from, to: from, restarted: [] };
  return withUsersLocked(ctx, spec, async (apps) => {
    const to = newer ? await upgradePhp(ctx, spec.version) : from;
    const label = runtimeLabel({ lang: "php", version: to });
    const old = unitsWithOldPhp(ctx);
    /** @type {string[]} */
    const restarted = [];
    /** @type {string[]} */
    const failed = [];
    for (const name of apps) {
      const units = old.filter(({ app }) => app === name).map(({ unit }) => unit);
      if (units.length === 0) continue;
      try {
        if (await restartUnits(ctx, name, units)) restarted.push(name);
      } catch (error) {
        if (knownFrozen(paths, name)) continue; // stopped by the freeze, not by this version
        sys.log(`✗ ${name} dengan ${label}: ${errorText(error)}`);
        failed.push(name);
      }
    }
    if (failed.length > 0) {
      throw new RuntimeError(
        `${label} sudah terpasang, tetapi ada aplikasi yang gagal dimulai ulang: ${failed.join(", ")}. ` +
          (newer ? `Paket PHP tidak dapat dikembalikan ke ${from}. ` : "") +
          `Sesudah penyebabnya diperbaiki, jalankan: ${failed.map((name) => `sudo shiplite restart ${name}`).join(" && ")}`,
      );
    }
    return { from, to, restarted };
  });
}

/**
 * Install the newest patch, move the link, and restart the apps that use it (active release) one at a time with a health
 * check. One fails: the link goes back, and the apps that were restarted are restarted again. PHP: updatePhp.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 * @returns {Promise<{ from: string, to: string, restarted: string[] }>}
 */
export async function updateRuntime(ctx, spec) {
  const { paths, sys } = ctx;
  if (spec.lang === "python") throw new RuntimeError("Python diperbarui melalui apt (sudo apt upgrade)");
  if (spec.version === null) throw new RuntimeError("Go tidak memiliki runtime di server; tidak ada yang diperbarui");
  const from = installedFull(ctx, spec);
  if (from === null) {
    throw new RuntimeError(`${runtimeLabel(spec)} belum terpasang. Pasang: sudo shiplite runtime add ${spec.lang} ${spec.version}`);
  }
  if (spec.lang === "php") return updatePhp(ctx, { ...spec, version: spec.version }, from);
  const to = await installNode(ctx, spec.version);
  if (to === from) return { from, to, restarted: [] };

  // All locks first, then the link.
  return withUsersLocked(ctx, spec, async (apps) => {
    pointLink(paths, spec, to);
    const label = runtimeLabel({ lang: spec.lang, version: to });
    /** @type {string[]} */
    const restarted = [];
    for (const name of apps) {
      try {
        if (inFrozenSpace(paths, name)) continue; // it starts with this version once the space is unfrozen
        await restartUnlocked({ ...ctx, name });
        restarted.push(name);
      } catch (error) {
        if (knownFrozen(paths, name)) continue; // stopped by the freeze, not by this version
        sys.log(`✗ ${name} dengan ${label}: ${errorText(error)}`);
        pointLink(paths, spec, from);
        for (const again of [...restarted, name]) {
          try {
            await restartUnlocked({ ...ctx, name: again });
          } catch (second) {
            sys.log(`✗ ${again} gagal dimulai ulang lagi dengan ${from}: ${errorText(second)}`);
          }
        }
        throw new RuntimeError(`${label} gagal di aplikasi ${name}; dikembalikan ke ${from}`);
      }
    }

    // Simpan satu versi sebelumnya (kembali cukup dengan memindah symlink); yang lebih tua dihapus.
    const dir = path.join(paths.runtimes, spec.lang);
    for (const name of listDir(dir)) {
      if (!name.startsWith(`${spec.version}.`) || name === from || name === to) continue;
      if (fs.lstatSync(path.join(dir, name)).isSymbolicLink()) continue;
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
    return { from, to, restarted };
  });
}

/**
 * Hapus runtime yang tidak dipakai release aktif maupun sebelumnya.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec} spec
 */
export function removeRuntime(ctx, spec) {
  const { paths, sys } = ctx;
  const label = runtimeLabel(spec);
  if (spec.lang === "python" && spec.version === SYSTEM_PYTHON) throw new RuntimeError(`${label} bawaan Ubuntu tidak dapat dihapus`);
  const users = runtimeUsers(paths, spec);
  if (users.length > 0) {
    const active = users.filter((u) => u.where === "aktif");
    const previous = users.filter((u) => u.where === "sebelumnya" && !active.some((a) => a.app === u.app));
    throw new RuntimeError(`${label} masih dipakai: ${[...active, ...previous].map((u) => `${u.app} (${u.where})`).join(", ")}`);
  }
  const { runtimes } = readSetup(paths);
  const recorded = runtimes.some(same(spec));
  let removed = false;
  if (spec.lang === "php" && spec.version !== null) {
    removed = removePhp(ctx, spec.version);
  } else if (spec.lang === "node") {
    const dir = path.join(paths.runtimes, spec.lang);
    for (const name of listDir(dir)) {
      if (name !== spec.version && !name.startsWith(`${spec.version}.`)) continue;
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      removed = true;
    }
  } else if (spec.lang === "python" && installedFull(ctx, spec) !== null) {
    try {
      must(sys.run, "apt-get", ["remove", "-y", "-q", `python${spec.version}`]);
    } catch (error) {
      throw new RuntimeError(`${label} gagal dihapus: ${errorText(error)}`);
    }
    removed = true;
  }
  if (!recorded && !removed) throw new RuntimeError(`${label} tidak terpasang`);
  if (recorded) writeSetup(paths, runtimes.filter((r) => !same(spec)(r)));
}

/**
 * The runtimes of setup.json and the links of Node versions in /opt/runtimes, with their full versions and their apps.
 * @param {RuntimeContext} ctx
 * @returns {{ spec: RuntimeSpec, full: string | null, apps: string[] }[]}
 */
export function listRuntimes(ctx) {
  const { paths } = ctx;
  const specs = [...readSetup(paths).runtimes];
  const dir = path.join(paths.runtimes, "node");
  for (const name of listDir(dir)) {
    if (name.includes(".tmp") || !fs.lstatSync(path.join(dir, name)).isSymbolicLink()) continue;
    /** @type {RuntimeSpec} */
    const spec = { lang: "node", version: name };
    if (!specs.some(same(spec))) specs.push(spec);
  }
  specs.sort(
    (a, b) =>
      LANG_ORDER.indexOf(a.lang) - LANG_ORDER.indexOf(b.lang) ||
      (a.version ?? "").localeCompare(b.version ?? "", "en", { numeric: true }),
  );
  return specs.map((spec) => {
    const users = runtimeUsers(paths, spec);
    const apps = [...new Set(users.map((u) => u.app))].map((app) =>
      users.some((u) => u.app === app && u.where === "aktif") ? app : `${app} (sebelumnya)`,
    );
    return { spec, full: installedFull(ctx, spec), apps };
  });
}

/**
 * For install.sh: record the wanted runtimes in setup.json, then install the missing ones. Never removes any.
 * - setup.json exists → what it has, and `given`;
 * - it does not, with `given` → exactly `given` (may be empty: --runtime none);
 * - it does not, without `given` → node:24 and python:3.12 (an old server, or install.sh without options).
 * A recorded runtime (not from `given`) that is not installed and not in runtimes.txt any more only gives a warning, or a
 * release that changes the list would make install.sh fail every time.
 * One that fails does not stop the others: this is the last step of an update, and the apps on the server need them.
 * With all of them there, the FrankenPHP of a version before 0.6.1 goes when no app uses it any more.
 * @param {RuntimeContext} ctx
 * @param {RuntimeSpec[] | null} given
 * @returns {Promise<string[]>} labels of the runtimes that were installed now
 */
export async function ensureRuntimes(ctx, given) {
  const { paths, sys } = ctx;
  const setup = readSetup(paths);
  /** @type {RuntimeSpec[]} */
  const wanted = setup.exists ? [...setup.runtimes] : given === null ? [...OLD_SERVER_RUNTIMES] : [];
  for (const spec of given ?? []) if (!wanted.some(same(spec))) wanted.push(spec);
  // Dicatat dulu: kalau pemasangan gagal (mis. jaringan), install.sh berikutnya mencoba lagi.
  writeSetup(paths, wanted);
  /** @type {string[]} */
  const installed = [];
  /** @type {string[]} */
  const missing = [];
  for (const spec of wanted) {
    if (spec.version === null || installedFull(ctx, spec) !== null) continue;
    if (!(given ?? []).some(same(spec))) {
      try {
        checkSupported(spec);
      } catch (error) {
        if (!(error instanceof RuntimeError)) throw error;
        sys.log(
          `! ${runtimeLabel(spec)} tercatat tetapi tidak terpasang dan tidak didukung lagi; dilewati. ` +
            `Hapus: sudo shiplite runtime remove ${spec.lang} ${spec.version}`,
        );
        continue;
      }
    }
    const label = runtimeLabel(spec);
    try {
      await addRuntime(ctx, spec);
      sys.log(`✓ ${label} terpasang`);
      installed.push(label);
    } catch (error) {
      sys.log(`✗ ${errorText(error)}`);
      missing.push(label);
    }
  }
  if (missing.length > 0) {
    throw new RuntimeError(
      `Runtime ini belum terpasang: ${missing.join(", ")}. Shiplite sendiri sudah terpasang, dan aplikasi yang sedang berjalan tetap berjalan. ` +
        "Untuk melanjutkan, jalankan: sudo shiplite runtime ensure",
    );
  }
  removeUnusedFranken(ctx);
  return installed;
}

/**
 * @typedef {object} NodeLatest
 * @property {string | null} at waktu berhasil terakhir; null = belum pernah
 * @property {Record<string, string>} majors
 * @property {string} [failedAt] percobaan terakhir, kalau gagal
 */

/**
 * @param {string} file
 * @returns {NodeLatest | null}
 */
function readNodeLatest(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const at = raw?.at === null || typeof raw?.at === "string";
    return at && typeof raw.majors === "object" && raw.majors !== null ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Patch terbaru tiap mayor dari index.json nodejs.org.
 * @param {typeof fetch} fetchFn
 * @returns {Promise<Record<string, string> | null>} null = tidak bisa diambil
 */
async function fetchNodeIndex(fetchFn) {
  try {
    const res = await fetchFn(`${NODE_DIST}/index.json`, { signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
    if (!res.ok) return null;
    /** @type {Record<string, string>} */
    const majors = {};
    for (const entry of /** @type {{ version?: unknown }[]} */ (await res.json())) {
      const match = /^v((\d+)\.\d+\.\d+)$/.exec(String(entry.version));
      const [, full, major] = match ?? [];
      if (full === undefined || major === undefined || Number(major) < OLDEST_CACHED_MAJOR) continue;
      const known = majors[major];
      if (known === undefined || full.localeCompare(known, "en", { numeric: true }) > 0) majors[major] = full;
    }
    return Object.keys(majors).length > 0 ? majors : null;
  } catch {
    return null;
  }
}

/**
 * Versi Node terbaru per mayor. nodejs.org ditanya paling sering sekali per 24 jam; kalau gagal dipakai nilai lama
 * dan baru dicoba lagi 10 menit kemudian. Tidak pernah melempar karena jaringan.
 * @param {{ paths: PlatformPaths, sys: import("./system.js").System, fetch?: typeof fetch }} ctx
 * @param {string[]} majors
 * @returns {Promise<Record<string, string | null>>}
 */
export async function latestNodeVersions(ctx, majors) {
  const file = ctx.paths.nodeLatest;
  let cache = readNodeLatest(file);
  const now = ctx.sys.now();
  /** @param {string | null | undefined} time @param {number} ms */
  const within = (time, ms) => {
    const age = now.getTime() - Date.parse(time ?? "");
    return age >= 0 && age < ms;
  };
  if (!within(cache?.at, INDEX_MAX_AGE_MS) && !within(cache?.failedAt, INDEX_RETRY_MS)) {
    const fresh = await fetchNodeIndex(ctx.fetch ?? fetch);
    const at = now.toISOString();
    cache = fresh === null ? { at: cache?.at ?? null, majors: cache?.majors ?? {}, failedAt: at } : { at, majors: fresh };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(cache)}\n`, { mode: 0o644 });
      fs.renameSync(tmp, file);
    } catch {
      // cache tidak bisa ditulis (bukan root): nilai yang baru diambil tetap dipakai
    }
  }
  return Object.fromEntries(majors.map((major) => [major, cache?.majors[major] ?? null]));
}
