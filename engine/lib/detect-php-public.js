// @ts-check
// What visitors can open of a PHP package besides its pages: closed folders, and files beside an index.php in the main folder.
import { apacheRules, folderRules, HTACCESS } from "./detect-php-htaccess.js";
import { baseOf, depthOf, dirOf, isSafe, isWithin, listed, matching, MAX_NAMES, SIDE_DIR_RE, topmost, warn } from "./detect-repo.js";
import { deniesEveryone, isForVisitors, NEVER_PUBLIC } from "./php-stored.js";

/** @typedef {import("./detect-repo.js").Proposal} Proposal */
/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").Warning} Warning */

/** @param {Repo} r */
export const isWordPress = (r) => r.files.has("wp-config-sample.php") || r.top.get("wp-includes") === true;
/** Applications whose index.php belongs in their main folder: whoever runs one cannot move it. @param {Repo} r */
const isReadyMade = (r) =>
  isWordPress(r) ||
  ["libraries/src/Version.php", "core/lib/Drupal.php", "includes/bootstrap.inc", "system/core/CodeIgniter.php", "classes/PrestaShopAutoload.php", "system/engine/controller.php", "lib/moodlelib.php", "includes/WebStart.php", "system/defines.php"].some((path) => r.files.has(path));

const KEY_RE = /\.(?:key|pem|p12|pfx)$/i;
const PRIVATE_DATA_RE = /\.(?:log|csv|tsv|xlsx?|ods|mdb|accdb)$/i;
/** Often a copy of the whole site or its database, unless it lies where visitors look for a download. */
const ARCHIVE_RE = /\.(?:zip|rar|7z|tar|tgz|tar\.(?:gz|bz2|xz|zst))$/i;
/** By their name: files that usually hold a password, and those that say so. */
const SETTINGS_RE = /^(?:config|configuration|konfigurasi|settings?|database|db|koneksi|parameters|passwords?)\.(?:ini|ya?ml|toml|txt|conf)$/i;
const SECRET_RE = /(?:credential|secret|service[-_]?account|adminsdk).*\.(?:ini|ya?ml|toml|txt|conf|json)$/i;
/** Parts of the site itself, and examples for its visitors. */
const SITE_DIR_RE = /(?:^|\/)(?:\.[^/]*|assets?|js|css|img|images|fonts|libs?|library|libraries|plugins?|themes?|third_party|bower_components)\//i;
const EXAMPLE_RE = /(?:^|[_-])(?:contoh|template|format|sample|example|demo)(?:[_.-]|$)|^(?:\.|ca(?:cert|-?bundle)?\.)/i;
const NEVER_PUBLIC_RE = new RegExp(NEVER_PUBLIC, "is");
const MAX_PRIVATE = 3;

/**
 * Files in a package that is served as a whole which look private: keys and passwords first, then those closest to the root.
 * @param {Repo} r
 * @param {string[]} sent
 * @param {boolean} movable whether index.php can move to a folder of its own
 * @returns {Warning[]}
 */
function publicFiles(r, sent, movable) {
  const isSecret = (/** @type {string} */ path) => [KEY_RE, SETTINGS_RE, SECRET_RE].some((re) => re.test(baseOf(path)));
  const isArchive = (/** @type {string} */ path) => ARCHIVE_RE.test(path) && !isForVisitors(dirOf(path).replace(/downloads?|unduhan|documentation|user_guide/gi, "files"));
  const top = new Set(sent);
  const rank = (/** @type {string} */ path) => (isSecret(path) ? 0 : 10) + depthOf(path);
  const found = matching(r.paths, (path) =>
    top.has(path.split("/", 1)[0] ?? "") && (PRIVATE_DATA_RE.test(path) || isSecret(path) || isArchive(path)) &&
    !SITE_DIR_RE.test(path) && !SIDE_DIR_RE.test(path) && !EXAMPLE_RE.test(baseOf(path)) && !NEVER_PUBLIC_RE.test(path),
  ).sort((a, b) => rank(a) - rank(b));
  if (found.length === 0) return [];
  const names = [...found.slice(0, MAX_PRIVATE), ...(found.length > MAX_PRIVATE ? [`${found.length - MAX_PRIVATE} lainnya`] : [])];
  const move = movable ? ", atau pindahkan index.php dan berkas untuk pengunjung ke folder public" : "";
  return [warn("php-public-files", `Berkas ${listed(names)} dapat dibuka dari internet, karena index.php berada di folder utama. Hapus yang bersifat pribadi dari repositori${move}.`)];
}

/**
 * What visitors can open although the project does not want that: folders that rely on their own .htaccess, and with
 * index.php in the root of the repository the whole package. The engine closes a shared folder itself when its name does
 * not say that it is for visitors, and any folder in it that has a .htaccess in the package that denies everything.
 * @param {Repo} r
 * @param {Proposal} found
 * @returns {Proposal}
 */
export function withOpenFolders(r, found) {
  const { language, manifest } = found;
  if (language !== "php") return found;
  /** @type {string} */
  const root = manifest.root;
  const inRoot = root === ".";
  /** @type {string[]} */
  const shared = manifest.shared ?? [];
  const kept = shared.filter((dir) => manifest.package.includes(dir.split("/", 1)[0]));
  const read = folderRules(r.paths, root).filter((path) => r.text(path) !== null);
  const denied = read.filter((path) => isWithin(dirOf(path), kept) && deniesEveryone(r.text(path) ?? "")).map(dirOf);
  const closedHere = [...shared.filter((dir) => !isForVisitors(dir)), ...denied];
  const open = topmost(read.filter((path) => !isWithin(dirOf(path), closedHere) && apacheRules(r, path, { limits: true, root }).closed).map(dirOf));

  const prefix = inRoot ? "" : `${root}/`;
  const settled = [...closedHere, ...open];
  /** @type {string[]} */
  const unread = [];
  for (const { path } of r.entries) {
    if (!path.endsWith(`/${HTACCESS}`) || !path.startsWith(prefix) || path === `${prefix}${HTACCESS}` || r.text(path) !== null) continue;
    if (/(?:^|\/)\./.test(dirOf(path)) || SIDE_DIR_RE.test(path) || isWithin(dirOf(path), settled)) continue;
    // One more than can be named is enough to know.
    if (unread.push(path) > MAX_NAMES) break;
  }
  const rest =
    unread.length === 0 ? "" : unread.length <= MAX_NAMES && unread.every(isSafe)
      ? ` ${listed(unread)} belum diperiksa. Pastikan berkas itu tidak melindungi isi foldernya.`
      : " Tidak semua berkas .htaccess diperiksa. Pastikan tidak ada folder lain yang dilindungi dengan berkas itu.";

  const warnings = [...found.warnings];
  if (open.length > 0) {
    const how = inRoot
      ? "Pindahkan index.php dan berkas untuk pengunjung ke folder public, dan biarkan yang lain di luarnya. Halaman untuk orang tertentu memerlukan login di kode aplikasi."
      : `Pindahkan isinya ke luar folder ${root}, atau batasi aksesnya dengan login di kode aplikasi.`;
    const files = inRoot ? publicFiles(r, manifest.package.filter((/** @type {string} */ name) => !open.includes(name)), false) : [];
    warnings.unshift(warn("php-protected-folder", `Folder ${listed(open)} ditutup dengan .htaccess, yang tidak dibaca di server. Kode PHP di sana dijalankan dan tidak tampil, tetapi berkas lain dapat dibuka dari internet. ${how}${rest}`), ...files);
    return { ...found, warnings };
  }
  if (rest !== "") {
    const at = warnings.findIndex(({ code }) => code === "php-htaccess");
    if (at === -1) warnings.push(warn("php-htaccess", rest.trim()));
    else warnings[at] = warn("php-htaccess", `${warnings[at]?.text}${rest}`);
  }
  if (inRoot) {
    const movable = !isReadyMade(r);
    const files = publicFiles(r, manifest.package, movable);
    if (files.length > 0) warnings.unshift(...files);
    else if (movable) {
      warnings.unshift(warn("php-public-root", "index.php berada di folder utama, sehingga berkas lain di paket, misalnya .txt, .json, .log, dan .csv, dapat dibuka dari internet. Kode PHP, salinannya seperti .php.bak, berkas .inc dan .sql, basis data SQLite, berkas tersembunyi, dan deploy.json tidak disajikan. Simpan berkas pribadi di luar repositori, atau pindahkan index.php dan berkas untuk pengunjung ke folder public."));
    }
  }
  return { ...found, warnings };
}
