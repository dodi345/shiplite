// @ts-check
// The folders an app writes to: which become shared folders, and what of them belongs in the daily backup.
import { isMadeAgain } from "./data-folders.js";
import { phpCode } from "./detect-php-version.js";
import {
  baseOf, dirOf, ENV_EXAMPLES, isSafe, isWithin, join, listed, matching, own, parseObject, PHP_PUBLIC, SIDE_DIR_RE,
  TEST_DIRS, topmost, warn,
} from "./detect-repo.js";
import { MARKER_MAX_BYTES, MARKERS } from "./php-stored.js";

/** @typedef {import("./detect-repo.js").Proposal} Proposal */
/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").RepoFile} RepoFile */

/** A larger index.html is a page, although the engine would accept it in a shared folder. */
const MAX_MARKER_PAGE = 1024;
/** Does this file only keep a folder in Git, or guard it? @param {string} name @param {number} size */
const isMarker = (name, size) => MARKERS.has(name) && size <= (name.startsWith("index.") ? MAX_MARKER_PAGE : MARKER_MAX_BYTES);
const SOURCE_RE = /\.(?:php|phtml|py|go|rs|rb|java|vue|svelte|[cm]?[jt]sx?)$/;
/** One level of a shared folder, as lib/manifest.js accepts it. */
const SHARED_PART_RE = /^[A-Za-z][A-Za-z0-9_-]{0,30}$/;
const MAX_SHARED = 10;
/** More than this is no real repository. */
const MAX_FOLDERS = 1000;
/** Names of folders with files that come from the running app, not from the developer. */
const WRITTEN = [
  "writable|runtime|temp|caches?|var|data|db|sqlite|storage|instance|sessions?|sesi|templates_c",
  "files|media|images|photos?|avatars?|attachments?|documents?|downloads?|arsip|cadangan",
].join("|");
/** These also count as a part of a name, such as foto-siswa. */
const WRITTEN_PART = "uploads?|unggahan|foto|gambar|berkas|lampiran|dokumen|backups?|logs?|tmp";
const WRITTEN_RE = new RegExp(`^(?:${WRITTEN})$|(?:^|[_-])(?:${WRITTEN_PART})(?:[_-]|$)`);
/** Whether a path can hold such a name at all: spares most files the closer look. */
const MAYBE_WRITTEN_RE = new RegExp(`(?:^|[/_-])(?:${WRITTEN}|${WRITTEN_PART})(?:[/_-]|$)`, "i");
/** The same with files of the repository inside: only names that hardly mean anything else. */
const NOTED = ["upload", "uploads", "writable", "runtime", "log", "logs", "tmp", "temp", "cache"];
/** Below the public folder of a JavaScript app: other empty folders there often wait for pictures of the site itself. */
const UPLOAD_RE = /(?:^|[/_-])(?:uploads?|uploaded|unggahan|attachments?|lampiran)(?:[/_-]|$)/i;
/** Filled by the build, or not part of the running app. */
const NOT_WRITTEN = new Set([...TEST_DIRS, "node_modules", "vendor", "dist", "build", "out", "target", "static", "staticfiles", "bin", "js", "css", "fonts", "docs", "doc", "examples", "vagrant", "docker"]);
/** Often ignored because Composer or another tool installs them there. */
const INSTALLED = ["plugins", "themes", "modules", "extensions", "packages", "libraries"];

/**
 * @typedef {{ dir: string, name: string, files: boolean, source: boolean, foreign: boolean, nested: boolean }} Folder
 *   files: more than marker files; source: also code; foreign: a marker file that the engine does not accept; nested: has
 *   folders
 */

/**
 * Folders of the repository that the app may write to, at most three deep, by their name or because the repository
 * ignores what is in them. One pass over the files, or two when there are ignored folders.
 * @param {RepoFile[]} entries
 * @param {boolean} ignoredCounts
 * @returns {Folder[]}
 */
function foldersToWrite(entries, ignoredCounts) {
  /** @type {Map<string, Folder>} */
  const found = new Map();
  const ignored = new Set();
  if (ignoredCounts) {
    for (const { path, size } of entries) {
      if (size > 0 && path.endsWith("/.gitignore") && ignored.size < MAX_FOLDERS) ignored.add(dirOf(path));
    }
  }
  /** Most files share their folder with others. @type {Map<string, Folder[]>} */
  const known = new Map();
  for (const { path, size } of entries) {
    let end = -1;
    for (let depth = 0; depth < 3; depth++) {
      const slash = path.indexOf("/", end + 1);
      if (slash === -1) break;
      end = slash;
    }
    if (end === -1) continue;
    const parent = path.slice(0, end);
    if (ignored.size === 0 && !MAYBE_WRITTEN_RE.test(parent)) continue;
    let above = known.get(parent);
    if (above === undefined) {
      above = [];
      for (const { dir, name } of candidateFolders(parent, ignored)) {
        let folder = found.get(dir);
        if (folder === undefined && found.size < MAX_FOLDERS) found.set(dir, (folder = { dir, name, files: false, source: false, foreign: false, nested: false }));
        if (folder) above.push(folder);
      }
      known.set(parent, above);
    }
    if (above.length === 0) continue;
    for (const folder of above) folder.nested ||= path.indexOf("/", folder.dir.length + 1) !== -1;
    const base = baseOf(path);
    if (base === "empty" && size === 0) {
      // The marker file of older CakePHP versions.
      for (const folder of above) folder.foreign = true;
      continue;
    }
    if (isMarker(base, size)) continue;
    const source = base !== "index.php" && SOURCE_RE.test(base);
    for (const folder of above) [folder.files, folder.source] = [true, folder.source || source];
  }
  return [...found.values()];
}

/**
 * The folder itself and those above it that may be written to; none below one the app does not write to. Capitals
 * usually mean code (app/Logs), except in the root and in the public folder.
 * @param {string} path a folder
 * @param {Set<unknown>} ignored
 */
function candidateFolders(path, ignored) {
  const out = [];
  const names = path.split("/");
  const inPublic = names[0] === "static" || PHP_PUBLIC.includes(names[0] ?? "");
  let dir = "";
  for (const [depth, name] of names.entries()) {
    dir = join(dir, name);
    // "static" is a public folder in the root, and the result of collectstatic elsewhere.
    const isStatic = depth === 0 && name === "static";
    if (!SHARED_PART_RE.test(name) || (NOT_WRITTEN.has(name) && !isStatic)) break;
    const written = WRITTEN_RE.test(depth === 0 || inPublic ? name.toLowerCase() : name);
    if (written || (ignored.has(dir) && !isStatic && !INSTALLED.includes(name))) out.push({ dir, name });
  }
  return out;
}

/** The connections of CodeIgniter 4, and its example of the variables that replace them. */
export const CI_DATABASE = "app/Config/Database.php";
export const CI_ENV = "env";

/**
 * Whether a CodeIgniter 4 project uses SQLite, as far as its files say.
 * @param {Repo} r
 */
function usesSqlite(r) {
  if (own(own(parseObject(r.text("composer.json")), "require"), "ext-sqlite3") !== undefined) return true;
  const code = phpCode(r.text(CI_DATABASE) ?? "", true);
  const group = /\$defaultGroup\s{0,20}=\s{0,20}["'](\w{1,60})["']/.exec(code)?.[1] ?? "default";
  // Only the connection that is used: the one for tests, in the same file, is SQLite in every new project.
  const start = code.search(new RegExp(`\\$${group}\\s{0,20}=`));
  const connection = start === -1 ? "" : (code.slice(start).split(/\b(?:public|protected|private|function)\b/, 1)[0] ?? "");
  if (/["']DBDriver["']\s{0,20}=>\s{0,20}["']SQLite3["']/i.test(connection)) return true;
  const variable = new RegExp(`^\\s{0,9}(?:export\\s{1,9})?database[._]${group}[._]DBDriver\\s{0,9}=\\s{0,9}["']?SQLite3\\b`, "i");
  return [CI_ENV, ...ENV_EXAMPLES].some((name) => r.lines(name).some((line) => variable.test(line)));
}

/** Limit of "backup" in deploy.json. */
const MAX_BACKUP = 20;

/**
 * What of the shared folders belongs in the daily backup: a folder as a whole, unless a framework is known to keep caches
 * and logs beside the data in it. Then only its parts that the deployment makes, because the backup reports a path that
 * does not exist every night. With SQLite, CodeIgniter has the database in writable itself.
 * @param {Repo} r
 * @param {{ shared: string[], sent: string[], laravel: boolean }} proposal sent: the package
 * @returns {string[]}
 */
function dataIn(r, { shared, sent, laravel }) {
  const sqlite = shared.includes("writable") && usesSqlite(r);
  const parts = shared.flatMap((dir) => {
    const isStorage = laravel && dir === "storage";
    const prefix = `${dir}/`;
    /** Folder directly in this one → it has only marker files. @type {Map<string, boolean>} */
    const inner = new Map();
    for (const { path, size } of r.entries) {
      const slash = path.startsWith(prefix) ? path.indexOf("/", prefix.length) : -1;
      if (slash === -1) continue;
      const name = path.slice(0, slash);
      inner.set(name, (inner.get(name) ?? true) && isMarker(baseOf(path), size));
    }
    if (isStorage && r.files.has("artisan")) inner.set("storage/app", true);
    const data = [...inner].flatMap(([path, empty]) => (empty && !isMadeAgain(path) && !baseOf(path).startsWith(".") ? [path] : []));
    const isMixed = isStorage || (dir === "writable" && !sqlite && sent.includes(dir));
    if (isMadeAgain(dir)) return data.filter(isSafe);
    // A part with a name that deploy.json does not accept would be missing without a word.
    return isMixed && data.length > 0 && data.every(isSafe) ? data : [dir];
  });
  return parts.length > MAX_BACKUP ? shared.filter((dir) => !isMadeAgain(dir)) : parts;
}

/**
 * The code of an app is read-only on the server. Folders that are empty in the repository and named like, or ignored
 * like, folders the app writes to become shared folders; those that already hold files, and databases, are noted.
 * An empty folder with another name (app/Models) waits for code: shared, it would refuse the next deployment.
 * @param {Repo} r
 * @param {Proposal} found
 * @param {string[]} built what the build writes: a folder with that in it can never be shared, because it is in the package
 * @returns {Proposal}
 */
export function withWritable(r, found, built) {
  const { language, framework, manifest } = found;
  if (language === "other" || language === "static") return found;
  const said = (/** @type {string} */ code) => found.warnings.some((w) => w.code === code);
  // An ignored folder can also be the place for the output of a build.
  const ignoredCounts = (language === "php" && !r.scripts.build) || language === "python";
  /** @type {string[]} */
  const packed = manifest.package ?? [];
  /** @type {string[]} */
  const before = manifest.shared ?? [];
  const tops = new Set(packed.map((name) => name.split("/", 1)[0]));
  const topOf = (/** @type {string} */ dir) => dir.split("/", 1)[0] ?? "";
  const folders = foldersToWrite(r.entries, ignoredCounts).filter(({ dir }) => !built.some((output) => isWithin(dir, [output]) || isWithin(output, [dir])));

  // Next.js standalone changes to its own folder; the others serve a copy of public that the build made.
  const standalone = packed.includes(".next/standalone");
  const isPublic = (/** @type {string} */ dir) => dir !== topOf(dir) && ["public", "static"].includes(topOf(dir));
  const isCopied = (/** @type {Folder} */ { dir }) => language === "node" && (standalone ? dir === topOf(dir) || isPublic(dir) : isPublic(dir) && !tops.has(topOf(dir)));
  const isShipped = (/** @type {Folder} */ { dir }) => dir === topOf(dir) || tops.has(topOf(dir));

  const served = [manifest.root, "public", "static"];
  const isNoted = (/** @type {Folder} */ { dir, name, files, source }) => files && !source && NOTED.includes(name.toLowerCase()) && (dir === name || served.includes(topOf(dir)));
  // A foreign marker file must stay out of the package, which only works for a whole top-level folder without others in it.
  // In a workspace the whole folder of the app is in the package.
  const isStuck = (/** @type {Folder} */ { dir, files, foreign, nested }) => !files && foreign && (nested || dir !== topOf(dir) || r.member !== null);
  const dirs = (/** @type {Folder[]} */ list) => list.map(({ dir }) => dir);
  const isLost = (/** @type {Folder} */ folder) => isCopied(folder) && (!folder.files || isNoted(folder)) && (!isPublic(folder.dir) || UPLOAD_RE.test(folder.dir));
  const copied = topmost(dirs(folders.filter(isLost)));
  const usable = folders.filter((folder) => !isCopied(folder) && isShipped(folder));
  // The outer folder wins, also over an empty one in it.
  const noted = topmost(dirs(usable.filter((folder) => isNoted(folder) || isStuck(folder))), before);
  const empty = topmost(dirs(usable.filter(({ files }) => !files)), [...before, ...noted]);
  const shared = [...before, ...empty].slice(0, MAX_SHARED);
  const left = empty.slice(shared.length - before.length);
  // The engine makes the empty folders of the package in the shared one, so it stays in the package if it can.
  const refused = dirs(folders.filter(({ dir, files, foreign }) => (files || foreign) && shared.includes(dir)));
  const sent = packed.filter((name) => !refused.includes(name));
  const backup = dataIn(r, { shared, sent, laravel: framework === "laravel" });

  const told = framework === "laravel" || said("symfony-var") || said("django-sqlite");
  const databases = told ? [] : matching(r.paths, (p) => /\.(?:sqlite3?|db)$/i.test(p) && !/(?:^|\/)(?:\.|thumbs\.db$)/i.test(p) && !SIDE_DIR_RE.test(p));
  // From where the standalone server of Next.js runs to the root of the package.
  const up = "../".repeat(2 + (r.member ? 2 * r.member.folder.split("/").length : 0));
  const notes = [
    ...(noted.length > 0 ? [`Folder ${listed(noted)} berisi berkas dari repositori, jadi isinya hanya dapat dibaca di server. Jika aplikasi menulis ke sana, hapus berkas itu dari repositori, sisakan .gitkeep, lalu daftarkan foldernya sebagai folder bersama.`] : []),
    ...(copied.length > 0
      ? [
        standalone
          ? `Folder ${listed(copied)} tidak dapat ditulis di server, karena Next.js berjalan dari .next/standalone. Daftarkan folder data sebagai folder bersama, arahkan aplikasi ke ${up}data, lalu sajikan berkasnya melalui aplikasi.`
          : `Folder ${listed(copied)} hanya disalin saat build, sehingga berkas baru di sana tidak disajikan. Daftarkan folder data sebagai folder bersama, simpan berkasnya di sana, lalu sajikan melalui aplikasi.`,
      ]
      : []),
    ...(databases.length > 0 ? [`Basis data ${listed(databases)} dari repositori tidak dapat ditulis di server. Simpan basis data di folder bersama, misalnya data${standalone ? ` (dari aplikasi: ${up}data)` : ""}, lalu sesuaikan lokasinya di pengaturan aplikasi.`] : []),
    ...(left.length > 0 ? [`Folder bersama paling banyak ${MAX_SHARED}, jadi ${listed(left)} belum diusulkan.`] : []),
  ];
  return {
    ...found,
    manifest: {
      ...manifest,
      ...(refused.length > 0 ? { package: sent } : {}),
      ...(shared.length > 0 ? { shared } : {}),
      ...(backup.length > 0 ? { backup } : {}),
    },
    warnings: [...found.warnings, ...(notes.length > 0 ? [warn("writable-folder", notes.join(" "))] : [])],
  };
}

/**
 * The same proposal for an app in a workspace, whose package holds the repository instead of the folder of the app.
 * @param {Repo} r
 * @param {Proposal} found
 * @param {Record<string, any> | undefined} changes undefined = the build does not need the workspace, e.g. PHP
 * @returns {Proposal}
 */
export function inWorkspace(r, found, changes) {
  if (r.member === null) return found;
  const { folder } = r.member;
  if (changes === undefined) return { ...found, manifest: { directory: folder, ...found.manifest } };
  const { shared = [], backup = [], ...manifest } = found.manifest;
  const place = (/** @type {string} */ dir) => `${folder}/${dir}`;
  const fits = (/** @type {string} */ dir) => place(dir).split("/").length <= 3 && place(dir).split("/").every((name) => SHARED_PART_RE.test(name));
  const kept = shared.filter(fits);
  const left = shared.filter((/** @type {string} */ dir) => !fits(dir));
  const saved = backup.filter((/** @type {string} */ dir) => isWithin(dir, kept));
  return {
    ...found,
    manifest: {
      ...manifest,
      ...changes,
      ...(kept.length > 0 ? { shared: kept.map(place) } : {}),
      ...(saved.length > 0 ? { backup: saved.map(place) } : {}),
    },
    warnings: [
      ...found.warnings,
      ...(manifest.type !== "static" && found.framework !== "next"
        ? [warn("workspace-folder", `Aplikasi berjalan dari folder utama repositori, bukan dari ${folder}. Sesuaikan alamat berkas yang relatif di kode aplikasi, seperti ./data atau ./public.`)]
        : []),
      ...(left.length > 0
        ? [warn("workspace-shared", `Folder ${listed(left.map(place))} tidak dapat menjadi folder bersama, karena letaknya terlalu dalam atau namanya memuat karakter khusus. Daftarkan folder data sebagai folder bersama, lalu simpan berkasnya di sana.`)]
        : []),
    ],
  };
}
