// @ts-check
// Which PHP version a project can use, and what it calls that newer versions no longer have.
import { isObject, join, listed, MAX_BYTES, MAX_LOCK_BYTES, own, parseObject, strings, warn } from "./detect-repo.js";
import { distanceTo, parseRange } from "./detect-versions.js";

/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").Warning} Warning */

/** Laravel's support table: supported PHP, and the last day of security fixes. */
const LARAVEL = new Map([
  [10, { php: "8.1 - 8.3", until: "2025-02-04" }],
  [11, { php: "8.2 - 8.4", until: "2026-03-12" }],
  [12, { php: "8.2 - 8.5", until: "2027-02-24" }],
  [13, { php: "8.3 - 8.6", until: "2028-03-17" }],
]);
const MONTHS = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

/** Extensions of every PHP version on the server: installed packages first, then what PHP always has. */
export const PHP_MODULES = Object.freeze([
  ..."bcmath bz2 curl gd gmp intl mbstring mysqli pdo_mysql mysqlnd opcache pgsql pdo_pgsql readline redis igbinary soap".split(" "),
  ..."sqlite3 pdo_sqlite dom simplexml xml xmlreader xmlwriter xsl zip apcu".split(" "),
  ..."ctype date exif fileinfo filter ftp gettext hash iconv json libxml openssl pcntl pcre pdo phar posix session shmop".split(" "),
  ..."sockets sodium spl sysvmsg sysvsem sysvshm tokenizer zlib calendar ffi random reflection standard".split(" "),
]);

/** @typedef {{ name: unknown, version: unknown, require: Record<string, string> }} LockedPackage */

/** Production packages of composer.lock; the build uses --no-dev. @param {Repo} r @returns {LockedPackage[]} */
export function lockedPackages(r) {
  const packages = own(parseObject(r.text("composer.lock")), "packages");
  if (!Array.isArray(packages)) return [];
  return packages.filter(isObject).map((p) => ({ name: p.name, version: p.version, require: strings(p.require) }));
}

/**
 * Why the list of packages in composer.lock cannot be used; null = it can, or there is no such file. Composer stops at a
 * file that is not JSON, in `update` as well.
 * @param {Repo} r
 * @returns {{ reason: string, stops: boolean } | null}
 */
function lockProblem(r) {
  if (!r.files.has("composer.lock")) return null;
  const text = r.text("composer.lock");
  if (text === null) {
    const isLarge = r.entries.some(({ path, size }) => path === "composer.lock" && size > MAX_LOCK_BYTES);
    return { reason: isLarge ? "berukuran lebih dari 2 MB dan tidak dibaca" : "tidak dapat dibaca", stops: false };
  }
  try {
    return Array.isArray(own(JSON.parse(text), "packages")) ? null : { reason: "tidak memuat daftar pustaka", stops: false };
  } catch {
    return { reason: /^(?:<{7}|>{7}) /m.test(text) ? "masih berisi penanda konflik Git" : "bukan JSON yang valid", stops: true };
  }
}

/** A name written by others is only repeated when it looks like a Composer name. @param {unknown} name */
const packageName = (name) => (typeof name === "string" && /^[a-z0-9_.-]{1,60}\/[a-z0-9_.-]{1,80}$/i.test(name) ? name : "sebuah pustaka");

/** The locked version; without one, the highest major composer.json allows. @param {string} constraint @param {LockedPackage[]} packages */
function laravelMajor(constraint, packages) {
  const version = packages.find((p) => p.name === "laravel/framework")?.version;
  const exact = typeof version === "string" ? /^v?(\d{1,3})\./.exec(version) : null;
  if (exact) return Number(exact[1]);
  const top = Math.max(...(parseRange(constraint, "package") ?? []).map(([, to]) => to));
  return Number.isFinite(top) ? Math.floor((top - 1) / 1000) : null;
}

/** @typedef {{ name: string, distance: number[] }} Limit distance per catalog version; 0 = accepted */

/** A smallest group of limits that no server version satisfies together; earlier limits are kept first. @param {Limit[]} limits */
function conflicting(limits) {
  // At most one limit per set of accepted versions, so this stays fast with thousands of packages.
  const distinct = new Map();
  for (const limit of limits) {
    const key = limit.distance.map((d) => d === 0).join();
    if (!distinct.has(key)) distinct.set(key, limit);
  }
  /** @type {Limit[]} */
  let group = [...distinct.values()];
  for (const limit of [...group].reverse()) {
    const rest = group.filter((other) => other !== limit);
    const met = limit.distance.some((_, i) => rest.every((other) => other.distance[i] === 0));
    if (!met) group = rest;
  }
  return group;
}

/**
 * PHP code without comments, HTML and the content of strings, so that a search finds code only. One pass, whatever the
 * content. Text without any "<?" counts as code.
 * @param {string} text
 * @param {boolean} [keepStrings]
 */
export function phpCode(text, keepStrings = false) {
  const token = /\?>|\/\/|#|\/\*|["'`]|<<<[ \t]*(["']?)([A-Za-z_]\w{0,60})\1/g;
  const out = [];
  let attributes = true;
  let from = Math.max(0, text.indexOf("<?"));
  token.lastIndex = from;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const [found, , label] = match;
    out.push(text.slice(from, match.index), " ");
    let end;
    if (found === "?>") end = text.indexOf("<?", token.lastIndex);
    else if (found === "/*") end = after(text, "*/", token.lastIndex);
    else if (label !== undefined) end = after(text, new RegExp(`\\n[ \\t]*${label}\\b`, "g"), token.lastIndex);
    else if (found === "#" && attributes && text[token.lastIndex] === "[" && (end = endOfAttribute(text, token.lastIndex)) !== -1) {
      // Skipped as a whole: it can hold names like Split(…) on lines of their own.
    } else if (found === "//" || found === "#") {
      // One that never ends is a comment; looking for its end once is enough.
      if (end === -1) attributes = false;
      const line = after(text, "\n", token.lastIndex);
      const close = text.slice(token.lastIndex, line === -1 ? undefined : line).indexOf("?>");
      end = close === -1 ? line : token.lastIndex + close;
    } else {
      end = endOfString(text, match.index);
      out.push(keepStrings ? text.slice(match.index, end) : "''");
    }
    if (end === -1 || end >= text.length) return out.join("");
    from = end;
    token.lastIndex = end;
  }
  out.push(text.slice(from));
  return out.join("");
}

/** Position behind a string; past the end of the text when it is never closed. @param {string} text @param {number} start its quote */
function endOfString(text, start) {
  let end = start + 1;
  while (end < text.length && text[end] !== text[start]) end += text[end] === "\\" ? 2 : 1;
  return end + 1;
}

/** Position behind an attribute (#[…]); -1 = never closed. @param {string} text @param {number} start its bracket */
function endOfAttribute(text, start) {
  let depth = 0;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (char === '"' || char === "'") at = endOfString(text, at) - 1;
    else if (char === "[") depth++;
    else if (char === "]" && --depth === 0) return at + 1;
  }
  return -1;
}

/** Position behind the first match; -1 = none. @param {string} text @param {string | RegExp} what a RegExp needs the flag g @param {number} from */
function after(text, what, from) {
  if (typeof what === "string") {
    const at = text.indexOf(what, from);
    return at === -1 ? -1 : at + what.length;
  }
  what.lastIndex = from;
  return what.exec(text) ? what.lastIndex : -1;
}

/** Files next to index.php, or one folder below, that it includes by a literal name. @param {unknown} index its content @param {string} dir */
export function includedFiles(index, dir) {
  if (typeof index !== "string" || index.length > MAX_BYTES) return [];
  const names = new Set();
  const include = /\b(?:include|require)(?:_once)?\s{0,9}\(?\s{0,9}(?:(?:__DIR__|dirname\(__FILE__\))\s{0,9}\.\s{0,9})?(["'])([^"'\n]{1,100})\1/gi;
  for (const [, , name = ""] of phpCode(index, true).matchAll(include)) {
    const clean = name.replace(/^\.?\//, "");
    if (/^(?:[\w-]{1,60}\/)?[\w-][\w.-]{0,60}\.php$/.test(clean)) names.add(join(dir, clean));
  }
  return [...names];
}

const MYSQL = "connect|pconnect|close|select_db|query|unbuffered_query|db_query|fetch_(?:array|assoc|row|object|field|lengths)|num_(?:rows|fields)|result|error|errno|insert_id|affected_rows|(?:real_)?escape_string|free_result|data_seek|set_charset";
/** Functions that no PHP version of the server has, with what replaces them. */
const REMOVED = [
  { re: new RegExp(`^mysql_(?:${MYSQL})$`), instead: "mysqli atau PDO" },
  { re: /^eregi?(?:_replace)?$/, instead: "preg_match atau preg_replace" },
  { re: /^spliti?$/, instead: "explode atau preg_split" },
  { re: /^each$/, instead: "foreach" },
  { re: /^create_function$/, instead: "fungsi anonim" },
];
const GONE_RE = new RegExp(`(?<![\\w$>:\\\\]|(?:->|::)\\s{1,20}|\\b(?:function|new)\\s)\\\\?(frankenphp_\\w{1,60}|mysql_(?:${MYSQL})|eregi?(?:_replace)?|spliti?|each|create_function)\\s*\\(`, "gi");

/** Names a PHP file imports with "use function", as it calls them. @param {string} code @returns {string[]} */
const importedFunctions = (code) =>
  [...code.matchAll(/\buse\s{1,9}function\s([^;]{1,500});/gi)].flatMap(([, list = ""]) => list.split(/[,{}]/).map((item) => /(\w{1,70})\s*$/.exec(item)?.[1] ?? ""));

/**
 * Calls to functions the server does not have, in the PHP files that are read anyway. Methods, functions that one of
 * these files defines, imported ones, and those a file asks for with function_exists do not count.
 * @param {Repo} r
 * @returns {Warning[]}
 */
function missingFunctions(r) {
  const files = r.paths.flatMap((path) => {
    const text = path.endsWith(".php") ? r.text(path) : null;
    return text === null ? [] : [{ path, text, code: phpCode(text) }];
  });
  // A method of another file replaces nothing.
  const functions = /(\b(?:public|private|protected|static|abstract|final)\s{1,9})?\bfunction\s{1,9}&?\s{0,9}(\w{1,70})/gi;
  const lower = (/** @type {(string | undefined)[]} */ names) => names.map((name) => (name ?? "").toLowerCase());
  const everywhere = new Set(files.flatMap(({ code }) => lower([...code.matchAll(functions)].filter((m) => m[1] === undefined).map((m) => m[2]))));
  /** @type {{ path: string, name: string }[]} */
  const calls = [];
  for (const { path, text, code } of files) {
    const asked = [...text.matchAll(/\bfunction_exists\s{0,9}\(\s{0,9}["']\\{0,2}(\w{1,70})/gi)].map((m) => m[1]);
    const known = new Set(lower([...[...code.matchAll(functions)].map((m) => m[2]), ...asked, ...importedFunctions(code)]));
    for (const match of code.matchAll(GONE_RE)) {
      const name = (match[1] ?? "").toLowerCase();
      if (known.has(name) || everywhere.has(name)) continue;
      known.add(name);
      calls.push({ path, name });
    }
  }
  const warnings = [];
  const franken = calls.find(({ name }) => name.startsWith("frankenphp_"));
  if (franken) {
    warnings.push(warn("php-frankenphp", `${franken.path} memanggil ${franken.name}(), fungsi yang tidak ada lagi karena Shiplite menjalankan PHP dengan PHP-FPM. Ganti pemanggilan itu sebelum deployment.`));
  }
  const old = calls.filter((call) => call !== franken && !call.name.startsWith("frankenphp_"));
  if (old.length > 0) {
    const instead = REMOVED.filter(({ re }) => old.some(({ name }) => re.test(name))).map((item) => item.instead);
    warnings.push(warn("php-old-code", `Kode memanggil fungsi yang sudah dihapus dari PHP dan tidak ada di server: ${listed(old.map(({ path, name }) => `${name}() di ${path}`))}. Ganti dengan ${listed(instead)} sebelum deployment.`));
  }
  return warnings;
}

/**
 * The newest server PHP that composer.json, the locked packages and Laravel all accept; if none does, the closest one.
 * Without a composer.lock that can be read nobody knows what the libraries accept, and many need months to accept a new
 * PHP: then the second newest of the accepted ones, if there are two. The same without composer.json, where nothing is
 * known at all.
 * @param {Repo} r
 * @param {Date} now
 * @returns {{ version: string, warnings: Warning[], laravel: number | null }} laravel: its major version, if known
 */
export function pickPhp(r, now) {
  const composer = parseObject(r.text("composer.json"));
  const require = strings(own(composer, "require"));
  const packages = composer ? lockedPackages(r) : [];
  const major = "laravel/framework" in require ? laravelMajor(require["laravel/framework"] ?? "", packages) : null;
  const support = major === null ? undefined : LARAVEL.get(major);
  const versions = r.catalog.php;
  const asked = [
    { name: "composer.json", range: require.php },
    ...(support ? [{ name: `Laravel ${major}`, range: support.php }] : []),
    ...packages.map((p) => ({ name: packageName(p.name), range: p.require.php })),
  ];
  /** @type {Limit[]} only those that rule out a server version */
  const limits = [];
  let stated = false;
  for (const { name, range } of asked) {
    const ranges = range === undefined ? null : parseRange(range.trim(), "php");
    if (ranges === null) continue;
    stated = true;
    const distance = versions.map((version) => distanceTo(version, ranges));
    if (distance.some((d) => d > 0)) limits.push({ name, distance });
  }
  // Fewest limits broken, then nearest; the newest wins a tie.
  let best = versions.length - 1;
  let score = [Infinity, Infinity];
  for (let i = versions.length - 1; i >= 0; i--) {
    const broken = limits.filter((l) => (l.distance[i] ?? 0) > 0).length;
    const far = limits.reduce((sum, l) => sum + (l.distance[i] ?? 0), 0);
    if (broken < (score[0] ?? 0) || (broken === score[0] && far < (score[1] ?? 0))) [best, score] = [i, [broken, far]];
  }
  // Older than the table: no server version is supported, so propose the lowest that composer accepts.
  const outdated = major !== null && major < Math.min(...LARAVEL.keys());
  if (outdated) best = Math.max(0, versions.findIndex((_, i) => limits.every((l) => l.distance[i] === 0)));
  const newest = best;
  // Libraries for development count: --no-dev does not install them, but without a lock file composer resolves them too.
  const problem = composer === null ? null : lockProblem(r);
  const unlocked = composer !== null && (problem !== null || !r.files.has("composer.lock"))
    && [require, strings(own(composer, "require-dev"))].some((wanted) => Object.keys(wanted).some((name) => name.includes("/")));
  if (composer === null || unlocked) {
    const older = versions.findLastIndex((_, i) => i < newest && limits.every((l) => l.distance[i] === 0));
    if (older !== -1) best = older;
  }
  const version = versions[best] ?? "";
  const warnings = [];
  if (outdated) {
    warnings.push(warn("php-none", `Laravel ${major} tidak mendukung versi PHP yang tersedia di server (${versions.join(", ")}). Tingkatkan Laravel ke versi yang masih didukung. Untuk sementara diusulkan PHP ${version}.`));
  } else if ((score[0] ?? 0) > 0 && version !== "") {
    const impossible = limits.filter((l) => l.distance.every((d) => d > 0));
    const names = (impossible.length > 0 ? impossible : conflicting(limits)).map((l) => l.name);
    warnings.push(warn("php-none", `Tidak ada versi PHP di server (${versions.join(", ")}) yang memenuhi ${listed(names)}. Perbarui pustaka atau batas PHP di composer.json, lalu jalankan composer update. Untuk sementara diusulkan PHP ${version}.`));
  } else if (newest < versions.length - 1) {
    // The one whose highest accepted version is lowest.
    const highest = (/** @type {Limit} */ l) => l.distance.lastIndexOf(0);
    const limit = limits.filter((l) => (l.distance[newest + 1] ?? 0) > 0).reduce((a, b) => (highest(b) < highest(a) ? b : a));
    const what = best === newest ? `PHP ${version} dipakai, bukan ${versions.at(-1)} yang terbaru,` : `PHP ${versions.at(-1)} yang terbaru tidak dipakai`;
    warnings.push(warn("php-limited", `${what} karena ${limit.name} belum mendukung PHP ${versions[newest + 1]}.`));
  }
  if (!stated && version !== "") {
    const why = best === newest ? "" : ` PHP ${versions[newest]} yang lebih baru belum tentu cocok.`;
    warnings.push(warn("php-version-unknown", `Repositori tidak menyebut versi PHP yang dibutuhkan, jadi PHP ${version} hanya usulan.${why} Pilih versi yang dipakai saat aplikasi ini dikembangkan.`));
  }
  const careful = best === newest ? "" : ` Karena itu diusulkan PHP ${version}, bukan PHP ${versions[newest]}.`;
  const unchecked = `kecocokan pustaka dengan PHP ${versions[newest]} tidak dapat diperiksa.${careful}`;
  if (version === "") {
    // No PHP in the catalog: there is no version to talk about.
  } else if (problem?.stops) {
    const effect = unlocked ? `, dan ${unchecked}` : ".";
    warnings.push(warn("composer-lock-broken", `composer.lock ${problem.reason}, sehingga composer install gagal${effect} Pulihkan berkas itu dari Git, atau hapus berkas itu lalu jalankan composer update, kemudian simpan ke repositori.`));
  } else if (problem !== null && unlocked) {
    warnings.push(warn("composer-lock", `composer.lock ${problem.reason}, sehingga ${unchecked}`));
  } else if (unlocked) {
    warnings.push(warn("composer-lock", `Repositori tidak memiliki composer.lock, sehingga versi pustaka dapat berubah pada setiap build dan kecocokannya dengan PHP ${versions[newest]} tidak dapat diperiksa.${careful} Jalankan composer update, lalu simpan composer.lock ke repositori.`));
  }
  const missing = new Set();
  for (const wanted of [require, ...packages.map((p) => p.require)]) {
    for (const key of Object.keys(wanted)) {
      const name = /^ext-([A-Za-z0-9_-]{1,40})$/.exec(key)?.[1]?.toLowerCase();
      if (name && !PHP_MODULES.includes(name === "zend-opcache" ? "opcache" : name)) missing.add(`ext-${name}`);
    }
  }
  if (missing.size > 0) {
    warnings.push(warn("php-extension", `Aplikasi atau pustakanya memerlukan ekstensi PHP yang tidak tersedia di server: ${listed([...missing].sort())}. Bagian yang memakainya tidak akan berjalan.`));
  }
  if (support && now.toISOString().slice(0, 10) > support.until) {
    const [year, month = "1", day] = support.until.split("-");
    warnings.push(warn("laravel-eol", `Dukungan keamanan Laravel ${major} sudah berakhir pada ${Number(day)} ${MONTHS[Number(month) - 1]} ${year}. Tingkatkan ke versi Laravel yang masih didukung.`));
  }
  warnings.push(...missingFunctions(r));
  return { version, warnings, laravel: major };
}
