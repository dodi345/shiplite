// @ts-check
// Which data of a PHP app a visitor can reach through its public folder, and whether they may have it: by the name of the
// folder, by the .htaccess files of the package, and over its links. php.js makes the rules for Caddy from the answer.
import fs from "node:fs";
import path from "node:path";
import { DeployError } from "./errors.js";
import { foldersAbove } from "./registry.js";

/** @typedef {import("./registry.js").AppPaths} AppPaths */
/** @typedef {import("./system.js").System} System */

/** What editors and people put behind the name of a file for a copy of it: config.php~, config.php.bak2, dump.sql.2026-12-24. */
const COPY = String.raw`(?:~|[._-](?:(?:bak|backup|old|orig|save|swp|copy|new|dist)\d*|\d+(?:[._-]\d+)*))`;

/** The files of SQLite and dumps of a database, also packed, and copies of both. */
const DATABASE = String.raw`\.(?:(?:sqlite3?|db3?)(?:-(?:wal|shm|journal))?|sql)(?:${COPY}|(?:\.tar)?\.(?:gz|bz2|xz|zst|zip|7z|rar))?`;

/**
 * The end of a path in a folder with stored data that is 404: all that php_fastcgi would take for PHP, and databases.
 * Only at the end for those, so an address of the app such as /uploads/x.db/info still reaches it.
 */
export const NEVER_SERVED = String.raw`(?:\.php(?:/.*)?|${DATABASE})$`;

/**
 * The end of a path to a file of the package that is 404: databases, source of PHP that would be sent as text (a
 * copy of config.php has the password too), and deploy.json. The main folder of a plain PHP app is its public folder, with all that the developer keeps there.
 */
export const NEVER_PUBLIC = String.raw`(?:${DATABASE}|\.(?:inc|phps|phtml)${COPY}?|\.php(?:${COPY}|\.txt)|/deploy\.json)$`;

const NEVER_SERVED_RE = new RegExp(NEVER_SERVED, "is");
/** For a link to one stored file. @param {string} name */
export const isNeverServed = (name) => NEVER_SERVED_RE.test(name);

const PRIVATE_WORD = /^(?:private|protected|secret|rahasia|backup|session|database|db|log|storage)s?$/;
const VISITOR_WORD = /^(?:public|web|webroot|static|img|files?|berkas)$/;
const VISITOR_PART = /upload|unggah|image|gambar|photo|foto|picture|avatar|thumb|galeri|gallery|banner|video|media|asset|attachment|lampiran|userfiles/;

/**
 * Whether visitors may open the files in a shared folder, by the words in its path. A private word wins, and a folder
 * that does not say what it is for is closed: a picture that is missing is seen at once, a database that is open is not.
 * @param {string} folder its whole path, such as "public/foto_siswa"
 */
export function isForVisitors(folder) {
  const words = folder.replace(/([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$2 ").toLowerCase().split(/[^a-z0-9]+/);
  // storage/app/public of Laravel is what that framework has for visitors.
  if (words.some((word, i) => PRIVATE_WORD.test(word) && !(word === "storage" && words.includes("public", i)))) return false;
  return words.some((word) => VISITOR_WORD.test(word)) || VISITOR_PART.test(folder.toLowerCase());
}

/**
 * What a .htaccess says about its folder for everyone; null = nothing. Rules for some methods or addresses are not about
 * everyone. A folder where some files are open is "granted": usually pictures, in a folder where nothing else may be opened.
 * @param {string} text
 * @returns {"denied" | "granted" | null}
 */
export function folderAccess(text) {
  /** The sections around a line, and how many of each kind. @type {("all" | "files" | "some")[]} */
  const sections = [];
  const inside = { all: 0, files: 0, some: 0 };
  // The spelling of Apache 2.4, and those of 2.2 that only have a meaning together: with both, the last word of Order wins.
  let [denied, deny, allow, granted, denyLast] = [false, false, false, false, false];
  for (const line of text.split(/[\r\n]+/).map((raw) => raw.trim())) {
    const [, end, name = "", argument = ""] = /^<(\/?)(\w+)\s*([^>]*)/.exec(line) ?? [];
    if (end) {
      const last = sections.pop();
      if (last !== undefined) inside[last] -= 1;
    } else if (name !== "") {
      const kind = scopeOf(name.toLowerCase(), argument.trim());
      sections.push(kind);
      inside[kind] += 1;
    } else if (inside.some > 0) continue;
    else {
      const grants = /^(?:allow\s+from\s+all|require\s+all\s+granted)(?:\s|$)/i.test(line);
      if (grants && inside.files > 0) return "granted";
      if (inside.files > 0) continue;
      granted ||= grants;
      allow ||= /^allow\s/i.test(line);
      deny ||= /^deny\s+from\s+all(?:\s|$)/i.test(line);
      denied ||= /^require\s+all\s+denied(?:\s|$)/i.test(line);
      const last = /^order\s+\w+\s*,\s*(\w+)/i.exec(line)?.[1];
      if (last !== undefined) denyLast = last.toLowerCase() === "deny";
    }
  }
  if (denied || (deny && (denyLast || !allow))) return "denied";
  return granted ? "granted" : null;
}

/** @param {string} text of a .htaccess */
export const deniesEveryone = (text) => folderAccess(text) === "denied";

/**
 * What a section is about: everything in the folder, some files, or some requests.
 * @param {string} name lower case
 * @param {string} argument
 */
function scopeOf(name, argument) {
  if (name === "files" || name === "filesmatch") return /^(?:~\s*)?["']?(?:\*|\^?\.\*\$?)["']?$/.test(argument) ? "all" : "files";
  if (name === "limit") return /\bget\b/i.test(argument) ? "all" : "some";
  if (name === "limitexcept") return /\bget\b/i.test(argument) ? "some" : "all";
  return /^(?:if|elseif|else|requirenone)$/.test(name) ? "some" : "all";
}

/** Files that only keep a folder in Git or guard it; a repository has them in folders the app writes to. */
export const MARKERS = new Set([".gitkeep", ".keep", ".empty", ".gitignore", ".htaccess", "index.html", "index.htm", "README.md", "web.config"]);
/** A larger file is not a marker. */
export const MARKER_MAX_BYTES = 8 * 1024;

/** @param {string} file @param {string} folder */
const isWithin = (file, folder) => `${file}/`.startsWith(`${folder}/`);

/** For the .htaccess of code; longer than any that is written by hand. */
const HTACCESS_MAX_BYTES = 256 * 1024;

/**
 * Whether the package closes a shared folder with a .htaccess, its own or that of a folder above it: CodeIgniter closes
 * application/ this way. As with Apache the nearest one that says something about everyone decides, and those above the
 * public folder are not read. keptFolders (deploy.js) has seen that none of these folders is a link.
 * @param {string} dir folder of the release (not active yet)
 * @param {string} shared
 * @param {string} root
 */
export function isDenied(dir, shared, root) {
  const folders = [".", ...foldersAbove(shared), shared].filter((folder) => folder === root || (folder !== "." && !isWithin(root, folder)));
  for (const folder of folders.reverse()) {
    const file = path.join(dir, folder, ".htaccess");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const access = stat?.isFile() && stat.size <= HTACCESS_MAX_BYTES ? folderAccess(fs.readFileSync(file, "utf8")) : null;
    if (access !== null) return access === "denied";
  }
  return false;
}

/** As many links in one path as Linux follows. */
const MAX_LINKS = 40;

/**
 * The work that the links of one package may take, somewhat less than a second: it is done as root, and other work waits.
 * One look at the disk counts for as much as 20 steps over links that are known. A node_modules of pnpm with 23,000 files
 * and 1,400 links takes 0.6 to 1 million, Laravel 12 next to nothing.
 */
const MAX_WORK = 4_000_000;
const LOOK = 20;

/**
 * Where a link of the package leads once its release is active: to code in the release (`code`), or to data of the app
 * (`data`: the path in shared/). "." when it cannot be told, or is outside of both: nobody has said that visitors may have it.
 * @typedef {{ code: string } | { data: string }} Target
 */

/**
 * The links in a folder, at any depth. Unlike entriesIn (deploy.js) this does not ask the disk about every single file.
 * @param {string} root
 * @param {() => void} look called for every entry
 */
function* linksBelow(root, look) {
  const slash = Buffer.from("/");
  const pending = [Buffer.from(root)];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true, encoding: "buffer" })) {
      look();
      if (entry.isDirectory()) pending.push(Buffer.concat([dir, slash, entry.name]));
      else if (entry.isSymbolicLink()) yield Buffer.concat([dir, slash, entry.name]).toString("utf8");
    }
  }
}

/**
 * Follows the links of one release. Not with realpath: `current` is not this release yet, and shared folders may be links
 * of the administrator to another disk. A shared folder in the release is found by the link that linkSharedFolder
 * (deploy.js) made, so with the path it has in the manifest.
 * @param {AppPaths} app
 * @param {string} release real path, with the links to shared/
 * @param {string[]} shared
 * @param {(cause: string, change: string) => never} refuse
 */
function linksOf(app, release, shared, refuse) {
  const current = path.join(fs.realpathSync.native(app.dir), path.basename(app.current));
  /** Folders with data, and what they are in shared/. @type {[string, string][]} */
  const places = [[fs.realpathSync.native(app.shared), ""]];
  // Only directly in shared/, where links come from root. A nested one can be a link that the app made, to anywhere.
  for (const folder of shared.filter((name) => !name.includes("/"))) {
    const real = path.join(app.shared, folder);
    if (fs.existsSync(real)) places.push([fs.realpathSync.native(real), folder]);
  }
  const unknown = { data: "." };
  let work = 0;
  const spend = (/** @type {number} */ amount) => {
    work += amount;
    if (work <= MAX_WORK) return;
    refuse("symlink di folder publik paket menuju terlalu banyak folder dan berkas untuk diperiksa", 'Hapus symlink yang tidak diperlukan, atau keluarkan folder yang dituju dari "package" jika aplikasi tidak memakainya');
  };

  /** @param {string} from real path of a folder in the release @param {string} target @returns {Target} */
  const follow = (from, target) => {
    const rest = target.split("/");
    let at = target.startsWith("/") ? "/" : from;
    let links = 0;
    for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
      spend(LOOK);
      at = path.join(at, part);
      if (at === current) at = release;
      const [place, name] = places.find(([folder]) => isWithin(at, folder)) ?? [];
      // Not a step further: the app can change what is in there at any time.
      if (place !== undefined) return rest.includes("..") ? unknown : { data: path.join(String(name), path.relative(place, at), ...rest) };
      if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      links += 1;
      const next = fs.readlinkSync(at);
      if (links > MAX_LINKS || next.includes("\uFFFD")) return unknown;
      rest.unshift(...next.split("/"));
      at = next.startsWith("/") ? "/" : path.dirname(at);
    }
    return isWithin(at, release) ? { code: at } : unknown;
  };

  /** The links in a folder of the release: their paths from there, and what they lead to. @typedef {{ rel: string, to: string }[]} Links */
  /** @type {Map<string, { code: Links, data: Links }>} */
  const linksIn = new Map();
  return {
    follow,
    spend,
    /** The links at any depth in a folder, each folder looked at once. @param {string} folder @returns {{ code: Links, data: Links }} */
    inFolder(folder) {
      const before = linksIn.get(folder);
      if (before !== undefined) return before;
      /** @type {{ code: Links, data: Links }} */
      const found = { code: [], data: [] };
      // The public folder itself is the first, and may be as large as the app needs.
      const cost = linksIn.size === 0 ? 0 : LOOK;
      linksIn.set(folder, found);
      if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return found;
      for (const link of linksBelow(folder, () => spend(cost))) {
        /** @type {Target} */
        let target = unknown;
        try {
          target = follow(path.dirname(link), path.basename(link));
        } catch (error) {
          if (error instanceof DeployError) throw error;
          // Such as a path through a file.
        }
        const rel = path.relative(folder, link);
        if ("code" in target) found.code.push({ rel, to: target.code });
        else found.data.push({ rel, to: target.data });
      }
      return found;
    },
  };
}

/** Each is a part of one regular expression that every request is held against. */
const MAX_WAYS = 200;

/**
 * Where a visitor reaches data of the app through its public folder: the shared folders in it, and links of the package,
 * such as public/storage of Laravel. A link to a folder of code with data in it is another way to that data.
 *
 * Example: the shared folder is lib/uploads, and the package has the links public/a -> ../b and b/c -> ../lib. A visitor
 * gets the data at /a/c/uploads. public/ itself only has "a", a link to code. In b there is no data, but its link "c" leads
 * on to lib, where "uploads" is. The address becomes a/(?:.*\/)?uploads: the names between the first link and the folder
 * with the data are left open, because with links in a circle there is no end to them.
 * @typedef {{ open: Map<string, string>, closed: Map<string, string> }} Reached as in Stored of php.js; the values are
 *   names for people
 * @param {AppPaths} app
 * @param {string} releaseDir with the links to shared/
 * @param {import("./manifest.js").PhpManifest} manifest
 * @param {string[]} denied folders in shared/ that the package closes with a .htaccess
 * @param {boolean} isNew false = a release that was there already, in which nobody can change a link
 * @returns {Reached | null} null = the public folder is not in the release
 */
export function storedInPublic(app, releaseDir, manifest, denied, isNew) {
  /** @type {(cause: string, change: string) => never} */
  const refuse = (cause, change) => {
    throw new DeployError(isNew ? `${cause}. ${change}` : `versi ini tidak dapat diaktifkan lagi: ${cause}. Perbaiki symlink itu di kode aplikasi, lalu lakukan deployment baru`);
  };
  const release = fs.realpathSync.native(releaseDir);
  const links = linksOf(app, release, manifest.shared, refuse);
  const root = links.follow(release, manifest.root ?? "");
  if (!("code" in root)) return null;

  /** @type {Reached} */
  const reached = { open: new Map(), closed: new Map() };
  const put = (/** @type {"open" | "closed"} */ kind, /** @type {string} */ address, /** @type {string} */ name) => {
    reached[kind].set(address, name);
    if (reached.open.size + reached.closed.size > MAX_WAYS) refuse(`folder publik di paket memiliki lebih dari ${MAX_WAYS} jalan ke folder data melalui symlink`, "Hapus symlink yang tidak diperlukan");
  };
  // It becomes part of a config file: any other character of a name is matched by a dot.
  const literal = (/** @type {string} */ name) => name.replace(/[^A-Za-z0-9_/-]/gu, ".");
  const add = (/** @type {string} */ address, /** @type {string} */ name, /** @type {string} */ data) => {
    // A link can also lead to one file: PHP runs by the name in the address, and what a visitor gets is the file.
    const isOpen = isForVisitors(data) && !isNeverServed(name) && !isNeverServed(data) && !denied.some((folder) => isWithin(data, folder));
    put(isOpen ? "open" : "closed", address, name);
    if (!isOpen) return;
    for (const folder of denied.filter((inner) => isWithin(inner, data))) {
      const rel = path.relative(data, folder);
      put("closed", `${address}/${literal(rel)}`, `${name}/${rel}`);
    }
  };

  /** @type {Map<string, { address: string, rel: string, to: string }[]>} */
  const dataOf = new Map();
  /** The data in a folder of code, worked out once per folder. @param {string} folder */
  const dataBehind = (folder) => {
    const before = dataOf.get(folder);
    if (before !== undefined) return before;
    /** Every folder of code that can be reached over one or more links in this one; with a circle also itself. */
    const overLinks = new Set(links.inFolder(folder).code.map(({ to }) => to));
    for (const next of overLinks) {
      const { code, data } = links.inFolder(next);
      links.spend(1 + code.length + data.length);
      for (const { to } of code) overLinks.add(to);
    }
    // Any number of ways lead there, such as /blog/blog/uploads for blog -> .
    const found = [...overLinks].flatMap((next) => links.inFolder(next).data).map(({ rel, to }) => ({ address: `(?:.*/)?${literal(rel)}`, rel, to }));
    if (!overLinks.has(folder)) found.push(...links.inFolder(folder).data.map(({ rel, to }) => ({ address: literal(rel), rel, to })));
    dataOf.set(folder, found);
    return found;
  };
  const inRoot = links.inFolder(root.code);
  for (const { rel, to } of inRoot.data) add(literal(rel), rel, to);
  for (const link of inRoot.code) for (const { address, rel, to } of dataBehind(link.to)) add(`${literal(link.rel)}/${address}`, `${link.rel}/${rel}`, to);
  return reached;
}

/** More names than this make the line in the log too long. */
const MAX_NAMES = 10;

/** @param {System} sys @param {Reached} reached */
export function logStored(sys, { open, closed }) {
  const listed = (/** @type {Map<string, string>} */ folders) => {
    const names = [...new Set(folders.values())].sort().map((name) => name.replace(/\p{C}/gu, "?"));
    return names.length > MAX_NAMES ? `${names.slice(0, MAX_NAMES).join(", ")}, dan ${names.length - MAX_NAMES} lainnya` : names.join(", ");
  };
  if (open.size > 0) sys.log(`[deploy] Folder data yang dapat dibuka pengunjung: ${listed(open)}.${closed.size > 0 ? ` Ditutup untuk pengunjung: ${listed(closed)}.` : ""}`);
  else if (closed.size > 0) sys.log(`[deploy] Folder data yang ditutup untuk pengunjung: ${listed(closed)}.`);
}

/** In the platform folder of a release, only when there are any: the folders its package closed with a .htaccess. */
export const DENIED_FILE = "denied.json";

/**
 * @param {System} sys
 * @param {string} folder platform folder of a release that is there already
 * @param {string[]} shared
 * @returns {string[]}
 */
export function readDenied(sys, folder, shared) {
  const file = path.join(folder, DENIED_FILE);
  if (fs.lstatSync(file, { throwIfNoEntry: false }) === undefined) return [];
  try {
    const denied = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(denied) && denied.every((item) => typeof item === "string")) return denied;
  } catch {
    // The same as a list of something else.
  }
  sys.log("[deploy] peringatan: daftar folder tertutup di versi ini rusak, sehingga semua folder data ditutup untuk pengunjung. Deploy ulang untuk memperbaikinya.");
  return shared;
}
