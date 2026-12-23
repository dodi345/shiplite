// @ts-check
// Reads the Apache rules (.htaccess) of a PHP project or a plain site: what they ask for that the server does not do.
import { depthOf, dirOf, isWithin, join, listed, matching, own, PHP_PUBLIC, SIDE_DIR_RE, warn } from "./detect-repo.js";

/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").Warning} Warning */

export const HTACCESS = ".htaccess";
const ASSET_RULES_RE = /(?:^|\/)(?:css|js|img|images|fonts|assets)\//;
/**
 * .htaccess of the folders below the public one: those of code first, then those closest to it.
 * @param {string[]} paths @param {string} root
 */
export function folderRules(paths, root) {
  const prefix = root === "." ? "" : `${root}/`;
  const rank = (/** @type {string} */ p) => depthOf(p) + (ASSET_RULES_RE.test(p) ? 10 : 0);
  return matching(paths, (p) => p.endsWith(`/${HTACCESS}`) && p.startsWith(prefix) && p !== `${prefix}${HTACCESS}` && !p.startsWith(".") && !SIDE_DIR_RE.test(p))
    .sort((a, b) => rank(a) - rank(b));
}

/**
 * @typedef {object} Section
 * @property {boolean} off does not apply
 * @property {boolean} part only for some files or requests
 * @property {boolean} hidden only for files that start with a dot, which are never served
 * @property {boolean} inverted RequireNone
 * @property {string[] | null} types file types in the pattern of <Files> and <FilesMatch>
 */
/**
 * @typedef {object} Rules
 * @property {Set<string>} kinds what needs a note
 * @property {Set<string>} params parameters of index.php from every other rule than the next one, which do not arrive here
 * @property {string | null} pathParam gets the whole address, which path_param of deploy.json does
 * @property {boolean} prefixed that rule names the public folder: "public/index.php?url=$1"
 * @property {boolean} assets a rule finds files in the public folder for addresses without its name
 * @property {Set<string>} fronts folders with an index.php of their own that should also get other addresses than its own
 * @property {boolean} closed denies or protects the whole folder
 * @property {Set<string>} env names of variables; never their values
 * @property {Set<string>} types file types that run as PHP; "*" = every file
 */

/** A pattern that every address matches. */
const EVERY_RE = /^(?!\^\/?\$$)\^?\/?\(?(?:\.[*+?]?)?\)?\$?$/;
const MAX_TYPES = 50;
/** @param {string} text */
const unquoted = (text) => text.replace(/^["']|["']$/g, "");

/** @param {Section} outer @param {string} name lower case @param {string} argument @returns {Section} */
function sectionIn(outer, name, argument) {
  const files = name === "files" || name === "filesmatch";
  const pattern = unquoted(argument.trim().replace(/^~\s{1,9}/, ""));
  const get = /\bget\b/i.test(argument);
  const some =
    (files && pattern !== "*" && !EVERY_RE.test(pattern)) || (name === "limit" && !get) || (name === "limitexcept" && get) || /^(?:if|elseif|else)$/.test(name);
  return {
    off: outer.off || (name === "ifmodule" && /^!mod_rewrite|^mod_php[457]/i.test(argument)),
    part: outer.part || some,
    hidden: outer.hidden || (files && (/^\.\w/.test(pattern) || /^\^\(?\\\./.test(pattern))),
    inverted: outer.inverted || name === "requirenone",
    types: files ? (pattern.toLowerCase().match(/[a-z][a-z0-9]{0,9}/g) ?? []).slice(0, MAX_TYPES) : outer.types,
  };
}

/** From the web server, or settings of its PHP. */
const HOST_ENV_RE = /^(?:HTTP_\w*|REDIRECT_\w*|nokeepalive|PHPRC|PHP_(?:VER|VERSION|INI_SCAN_DIR|VALUE|ADMIN_VALUE|FCGI_\w*)|REGISTER_GLOBALS|MAGIC_QUOTES|SHORT_OPEN_TAGS|SESSION_USE_TRANS_SID|ZEND_OPTIMIZER)$/;
/** Variables that hold for every request. @param {string} name directive @param {string} rest @returns {string[]} */
function variablesOf(name, rest) {
  /** @type {(string | undefined)[]} */
  let names = [];
  if (name === "setenv") names = [/^["']?([A-Za-z_]\w{0,63})["']?(?:\s|$)/.exec(rest)?.[1]];
  else {
    const [, pattern = "x", list = ""] = /^\S+\s+("[^"]*"|\S+)\s+(.*)$/.exec(rest) ?? [];
    // A value with $1 comes from the request.
    if (EVERY_RE.test(unquoted(pattern))) names = [...list.matchAll(/(?:^|\s)([A-Za-z_]\w{0,63})=("[^"]*"|\S*)/g)].filter((m) => !m[2]?.includes("$")).map((m) => m[1]);
  }
  return names.filter((item) => item !== undefined).filter((item) => !HOST_ENV_RE.test(item));
}

/** A path in a folder that can be the root. @param {string} dir @param {string} path "" = the folder itself */
const inside = (dir, path) => (path === "" ? dir : join(dir, path));
/** @param {string} path */
const hasScheme = (path) => /^[^/?]*:\/\//.test(path);

/** @type {WeakMap<Repo, Map<string, Set<string>>>} */
const knownFolders = new WeakMap();
/** Names of the folders in a folder. @param {Repo} r @param {string} parent "" = root */
function foldersIn(r, parent) {
  const known = knownFolders.get(r) ?? new Map();
  knownFolders.set(r, known);
  let names = known.get(parent);
  if (names === undefined) {
    names = new Set();
    const prefix = parent === "" ? "" : `${parent}/`;
    for (const { path } of r.entries) {
      const slash = path.startsWith(prefix) ? path.indexOf("/", prefix.length) : -1;
      if (slash !== -1) names.add(path.slice(prefix.length, slash));
    }
    known.set(parent, names);
  }
  return names;
}

/** More folders than this are not left out of a target. */
const MAX_BASE_DEPTH = 5;

/**
 * Where the RewriteRules of one .htaccess lead. On the old server the project often lay in a folder of its own, such as
 * /toko/ of XAMPP: a folder that is not in the repository is left out of a target.
 * @param {Repo} r
 * @param {string} dir folder of the .htaccess, "" = root
 * @param {string} main public folder, "" = root
 */
function targetsOf(r, dir, main) {
  const isFolder = (/** @type {string} */ name) => [dir, main, ""].some((parent) => foldersIn(r, parent).has(name));
  const hasIndex = (/** @type {string} */ folder) => r.files.has(inside(folder, "index.php"));
  // A target that starts with a slash counts from the folder that the old server showed: the public one or the root.
  const tops = dir === "" ? ["", main] : [main, ""];

  /** @param {string} path without the unknown folders before an index.php or a known folder; otherwise unchanged */
  const withoutBase = (path) => {
    const start = path.startsWith("/") ? "/" : "";
    let rest = path.slice(start.length);
    for (let i = 0; i <= MAX_BASE_DEPTH; i++) {
      const [, name, end] = /^([\w~][\w.~-]{0,60})([/%])/.exec(rest) ?? [];
      if (/^index\.php(?:$|[/?])/.test(rest) || (name !== undefined && isFolder(name))) return start + rest;
      if (name === undefined || end !== "/") return path;
      rest = rest.slice(name.length + 1);
    }
    return path;
  };

  // The last RewriteBase counts for the whole file. It only names a folder of the repository when that has an index.php.
  const line = r.lines(join(dir, HTACCESS)).findLast((text) => /^\s*RewriteBase\s/i.test(text));
  const base = line === undefined ? "" : unquoted(line.trim().split(/\s+/, 2)[1] ?? "").replace(/^\/|\/$/g, "");
  const folder = withoutBase(`/${base}/index.php`).slice(1, -"/index.php".length);
  const prefix = line === undefined ? "" : folder !== "" && tops.some((top) => hasIndex(inside(top, folder))) ? `/${folder}/` : "/";

  return {
    /** @param {string} to target of a rule */
    local: (to) => {
      // Symfony and Laminas put the address of the folder with the .htaccess in BASE.
      if (to.startsWith("%{ENV:BASE}/index.php")) return to.slice("%{ENV:BASE}/".length);
      return withoutBase(/^\w/.test(to) && !hasScheme(to) ? prefix + to : to);
    },
    /**
     * Folder of another index.php than the main one that a rule wants for more than its own address.
     * @param {string} pattern @param {string} to local target
     * @returns {string | null}
     */
    front: (pattern, to) => {
      const [, slash, path = ""] = /^(\/?)(?:([\w.~/-]{1,200})\/)?index\.php(?:$|[/?])/.exec(to) ?? [];
      if (slash === undefined || !hasIndex(main)) return null;
      const place = (slash === "" ? [dir] : tops).map((top) => inside(top, path)).find(hasIndex);
      // The one in the root beside a public folder is the main one of the old server.
      if (place === undefined || place === main || place === "") return null;
      // As the pattern sees it: from the folder of the .htaccess, or from the public folder behind the one in the root.
      const addresses = [dir, main].filter((from) => isWithin(place, [from]) || from === "").map((from) => place.slice(from === "" ? 0 : from.length + 1));
      return addresses.some((address) => isOwnAddress(pattern, address)) ? null : place;
    },
  };
}

/** Whether a pattern only matches the address of a folder itself, or its index.php. @param {string} pattern @param {string} folder */
function isOwnAddress(pattern, folder) {
  const [, address] = /^\^(?:\/\?)?(.*)\$$/.exec(pattern.replace(/\\([./-])/g, "$1").replace(/[()]/g, "")) ?? [];
  const start = folder === "" ? "" : `${folder}/`;
  return address !== undefined && [folder, start, `${start}?`, `${start}index.php`, `${start}index.php?`].includes(address);
}

/**
 * What the rules of one .htaccess do that Shiplite does not do by itself. Sending requests to the front controller or to
 * the public folder, https and www, headers, compression and caching need no note.
 * @param {Repo} r
 * @param {string} path
 * @param {{ root: string, limits: boolean, pathParam?: boolean, page404?: boolean, html?: boolean }} site root: the public
 *   folder; limits: access rules count, because the file lies in it; pathParam: path_param can be proposed from this file;
 *   page404: Shiplite already serves 404.html; html: addresses without .html already work
 * @returns {Rules}
 */
export function apacheRules(r, path, site) {
  /** @type {Rules} */
  const found = { kinds: new Set(), params: new Set(), pathParam: null, prefixed: false, assets: false, fronts: new Set(), closed: false, env: new Set(), types: new Set() };
  const { kinds, params, env, types } = found;
  const targets = targetsOf(r, dirOf(path), site.root === "." ? "" : site.root);
  /** Conditions of the next RewriteRule. @type {string[]} */
  let conditions = [];
  /** An earlier rule has ended the rules for files that exist. */
  let filesPassed = false;
  /** Order, Deny and Allow for the whole folder only have a meaning together. */
  const access = { order: "deny,allow", denied: false, allowed: false, some: false };
  /** @type {Section[]} */
  const stack = [{ off: false, part: false, hidden: false, inverted: false, types: null }];
  for (const raw of r.lines(path)) {
    // Files made on Windows end their lines with \r.
    const line = raw.trim();
    const now = /** @type {Section} */ (stack.at(-1));
    const section = /^<(\/?)(\w{1,30})\s*([^>]*)/.exec(line);
    if (section) {
      if (!section[1]) stack.push(sectionIn(now, (section[2] ?? "").toLowerCase(), section[3] ?? ""));
      else if (stack.length > 1) stack.pop();
      continue;
    }
    const [, directive = "", rest = ""] = /^(\w{1,30})\s+(.*)$/.exec(line) ?? [];
    if (now.off || directive === "") continue;
    const name = directive.toLowerCase();
    const limit = (/** @type {boolean} */ whole) => {
      if (now.hidden) return;
      if (site.limits) kinds.add("pembatasan akses");
      if (whole && !now.part) found.closed = true;
    };
    if (name === "rewritecond") conditions.push(rest);
    else if (name === "rewriterule") {
      const [, pattern = "", target = "", flags = ""] = /^("[^"]*"|\S+)\s+("[^"]*"|\S+)(?:\s+\[([^\]]*)\])?/.exec(rest) ?? [];
      const from = unquoted(pattern);
      const to = targets.local(unquoted(target));
      const isRedirect = hasScheme(to) || /(?:^|,)\s*R(?:edirect)?\s*(?:=|,|$)/i.test(flags);
      const whole = site.pathParam && onlyMissingFiles(conditions, filesPassed) ? wholeAddress(from, to, flags, site.root) : null;
      if (to === "-" && EVERY_RE.test(from) && /(?:^|,)\s*(?:L|last|END)\s*(?:,|$)/i.test(flags) && everyFile(conditions)) filesPassed = true;
      if (!isRedirect && isInFolder(to, site.root)) found.assets = true;
      if (whole !== null && (found.pathParam ?? whole.name) === whole.name) {
        found.pathParam = whole.name;
        found.prefixed ||= whole.prefixed;
      } else if (/(?:^|,)\s*(?:F|forbidden|G|gone|R(?:edirect)?=4\d\d)\s*(?:,|$)/i.test(flags)) {
        // Files that start with a dot are never served.
        if (!/(?:\^|\/|\(\^\|\/\))\\\./.test(from)) limit(conditions.length === 0 && EVERY_RE.test(from));
      } else {
        const front = targets.front(from, to);
        if (front !== null && isRedirect) kinds.add("pengalihan alamat");
        else if (front !== null && found.fronts.size < MAX_TYPES) found.fronts.add(front);
        if (to !== "" && !isUsualTarget(from, to, site.html === true)) {
          const [, folder = "", query = ""] = (hasScheme(to) ? null : /^\/?(?:(.*)\/)?index\.php\?(.*)$/.exec(to)) ?? [];
          const asked = [...query.matchAll(/(?:^|&)([A-Za-z_]\w{0,30})=/g)].map((match) => match[1] ?? "");
          for (const item of asked) if (params.size < MAX_TYPES) params.add(item);
          // The index.php of another folder does not answer here either.
          if (asked.length === 0 || (front === null && folder !== "" && !PHP_PUBLIC.includes(folder))) kinds.add("pengalihan alamat");
        }
      }
      conditions = [];
    } else if (/^redirect(?:match|permanent|temp)?$/.test(name)) {
      const refused = /^(?:4\d\d|gone)\s+(\S+)$/i.exec(rest)?.[1];
      if (refused !== undefined) {
        const from = unquoted(refused);
        if (!(name === "redirect" ? /\/\./ : /\/\\\./).test(from)) limit(name === "redirect" ? from === "/" : EVERY_RE.test(from));
      } else if ((!/index\.php/.test(rest) || rest.includes("://")) && !/^(?:\w{1,9}\s+)?\/\s+https?:/i.test(rest)) kinds.add("pengalihan alamat");
    } else if (name === "errordocument") {
      if (!now.part && !/index\.php/.test(rest) && !(site.page404 && /^404\s+\/?404\.html$/.test(rest))) kinds.add("halaman kesalahan");
    } else if (/^auth(?:type|userfile)$/.test(name) || (name === "require" && /^(?:valid-user|user|group)\b/i.test(rest))) {
      kinds.add("perlindungan kata sandi");
      if (!now.part) found.closed = true;
    } else if (name === "require") {
      if (now.inverted ? /^all\s+granted/i.test(rest) : /^(?:all\s+denied|ip|host|local|forward-dns)\b/i.test(rest)) limit(true);
      else if (!now.inverted && /^not\b/i.test(rest)) limit(false);
    } else if (name === "deny" || name === "allow" || name === "order") {
      const all = /^from\s+all\b/i.test(rest);
      if (now.hidden) continue;
      if (now.part) {
        if (name === "deny") limit(false);
      } else if (name === "order") access.order = rest.toLowerCase().replace(/\s/g, "");
      else if (name === "allow") [access.some, access.allowed] = [true, access.allowed || all];
      else if (all) access.denied = true;
      else limit(false);
    } else if (/^php_(?:value|flag)$/.test(name)) kinds.add("pengaturan PHP");
    else if (/^setenv(?:if|ifnocase)?$/.test(name)) {
      if (!now.part) for (const item of variablesOf(name, rest)) if (env.size < MAX_TYPES) env.add(item);
    } else if (name === "directoryindex") {
      const first = unquoted(rest.split(/\s/, 1)[0] ?? "");
      if (!now.part && !/(?:^|\/)index\.(?:php|html)$|^disabled$/i.test(first)) kinds.add("halaman pertama (DirectoryIndex)");
    } else if (/^(?:addhandler|addtype|sethandler|forcetype)$/.test(name)) {
      const [handler = "", ...suffixes] = rest.split(/\s+/, MAX_TYPES);
      if (!/php|fcgi/i.test(handler) || /source/i.test(handler)) continue;
      const wanted = name.startsWith("add") ? suffixes.map((item) => unquoted(item).replace(/^\./, "").toLowerCase()) : (now.types ?? (now.part ? [] : ["*"]));
      for (const type of wanted) if (type !== "php" && types.size < MAX_TYPES) types.add(type);
    }
  }
  const { order, denied, allowed, some } = access;
  if (denied ? !(allowed && order === "deny,allow") : order !== "deny,allow" && !some) {
    if (site.limits) kinds.add("pembatasan akses");
    found.closed = true;
  }
  return found;
}

/**
 * Whether a rule holds for every address without a file, and for no other.
 * @param {string[]} conditions @param {boolean} filesPassed files do not get to this rule
 */
function onlyMissingFiles(conditions, filesPassed) {
  const tests = conditions.map((text) => /^"?%\{REQUEST_FILENAME\}"?\s+"?!-([fdl])"?(?:\s+\[NC\])?$/i.exec(text)?.[1]?.toLowerCase());
  return (filesPassed || tests.includes("f")) && !tests.includes(undefined);
}

/** Whether conditions hold for every file that exists: -f, or -d, or -l. @param {string[]} conditions */
function everyFile(conditions) {
  const tests = conditions.map((text) => /^"?%\{REQUEST_FILENAME\}"?\s+"?-([fdl])"?(?:\s+\[((?:NC|nocase|OR|ornext|\s|,)*)\])?$/i.exec(text));
  return tests.some((test) => test?.[1]?.toLowerCase() === "f") && tests.every((test, i) => test !== null && (i === tests.length - 1 || /\bOR/i.test(test[2] ?? "")));
}

/** Whether a target is what the address says, in the public folder. @param {string} to @param {string} root */
const isInFolder = (to, root) => [`${root}/$`, `${root}/%`, `${root}%`].some((start) => to.replace(/^\//, "").startsWith(start));

/**
 * The parameter in which a RewriteRule gives index.php the whole address, as path_param does.
 * @param {string} pattern @param {string} to @param {string} flags @param {string} root public folder
 * @returns {{ name: string, prefixed: boolean } | null} prefixed: with the name of the public folder
 */
function wholeAddress(pattern, to, flags, root) {
  if (!/^\^?(?:\/\?)?\((?:\.|\[\\s\\S\]|\[\^\?\])[*+]\)(?:\/\?)?\$?$/.test(pattern)) return null;
  if (!/^(?:\s*(?:QSA|qsappend|L|last|END|NC|nocase|PT|passthrough)\s*(?:,|$))*$/i.test(flags)) return null;
  const [, folder, name] = /^\/?(?:(\w{1,20})\/)?index\.php\?([A-Za-z_]\w{0,30})=\$1$/.exec(to) ?? [];
  if (name === undefined || (folder !== undefined && folder !== root)) return null;
  return { name, prefixed: folder !== undefined };
}

/** Whether a RewriteRule only does what already happens here. @param {string} pattern @param {string} to @param {boolean} html */
function isUsualTarget(pattern, to, html) {
  if (to === "-" || /^\/?[$%]\d$/.test(to)) return true;
  if (!hasScheme(to) && /(?:^|\/)index\.php(?:$|\/|\?(?:$|[$%/]))/.test(to)) return true;
  // Symfony: the address without index.php.
  if (/^\^index\\\.php/.test(pattern) && /\/\$\d$/.test(to)) return true;
  if (html && /\$\d\.html$/.test(to)) return true;
  const [, first = "", more = ""] = /^\/?(\w{1,20})\/?(.*)$/.exec(to) ?? [];
  if (PHP_PUBLIC.includes(first) && /^(?:[$%]\d(?:\/[$%]\d){0,3}|%\{REQUEST_URI\})?$/.test(more)) return true;
  // Another scheme or host, the same address.
  if (!/^https?:\/\/[^/]+\/?(?:%\{REQUEST_URI\}|[$%]\d)$/i.test(to)) return false;
  return /\/\/(?:www\.)?%(?:\{(?:HTTP_HOST|SERVER_NAME)\}|\d)/i.test(to) || /^(?:\^|\^?\(?\.[*+]\)?\$?)$/.test(pattern);
}

/**
 * Note about .htaccess in the root and in the public folder: nobody reads these files here.
 * @param {Repo} r
 * @param {string} root public folder
 * @param {{ pathParam?: boolean, page404?: boolean, html?: boolean }} [site] pathParam: may be proposed; the others: see
 *   apacheRules
 * @returns {{ warnings: Warning[], pathParam: string | null }}
 */
export function htaccessRules(r, root, site = {}) {
  const applies = join(root === "." ? "" : root, HTACCESS);
  const own = apacheRules(r, applies, { ...site, limits: true, root });
  const above = applies === HTACCESS ? null : apacheRules(r, HTACCESS, { ...site, limits: false, root });
  // Without such a rule in the file that applies, the one above it can send everything to this index.php.
  const fromAbove = own.pathParam === null && above?.prefixed ? above.pathParam : null;
  const pathParam = own.pathParam ?? fromAbove;
  if (above && above.pathParam !== null && above.pathParam !== pathParam) above.params.add(above.pathParam);

  /** @type {Set<string>} */
  const kinds = new Set();
  /** @type {Set<string>} */
  const params = new Set();
  /** @type {Set<string>} */
  const env = new Set();
  /** @type {string[]} */
  const files = [];
  /** @type {Set<string>} */
  const fronts = new Set();
  for (const { path, rules } of [...(above ? [{ path: HTACCESS, rules: above }] : []), { path: applies, rules: own }]) {
    if (servesType(r, root, rules.types)) rules.kinds.add("berkas selain .php yang dijalankan sebagai PHP");
    if (rules.kinds.size + rules.params.size + rules.env.size + rules.fronts.size === 0) continue;
    files.push(path);
    for (const kind of rules.kinds) kinds.add(kind);
    for (const name of rules.params) params.add(name);
    for (const name of rules.env) env.add(name);
    for (const folder of rules.fronts) fronts.add(folder);
  }
  // Folders below it: access rules there are for withOpenFolders.
  for (const path of folderRules(r.paths, root)) {
    const inner = r.text(path) === null ? [] : [...apacheRules(r, path, { limits: false, root }).fronts];
    if (inner.length > 0) files.push(path);
    for (const folder of inner) fronts.add(folder);
  }
  const main = root === "." ? "" : `${root}/`;
  const [reached, outside] = [true, false].map((wanted) => [...fronts].sort().filter((folder) => folder.startsWith(main) === wanted));
  const what = [
    ...kinds,
    ...(fronts.size > 0 ? [`alamat untuk ${listed([...fronts].sort().map((folder) => `${folder}/index.php`))}`] : []),
    ...(env.size > 0 ? ["variabel"] : []),
    ...(params.size > 0 ? [`alamat yang dikirim sebagai ${listed([...params].map((name) => `index.php?${name}=`))}`] : []),
  ];
  const empty = [...params].filter((name) => name !== pathParam);
  const sentences = [
    ...(files.length > 0 ? [`${listed(files)} berisi aturan yang tidak dibaca di server: ${listed(what)}.`] : []),
    ...(kinds.size > 0 ? ["Pindahkan yang masih diperlukan ke kode aplikasi."] : []),
    ...(reached?.length ? [`Di server, index.php di folder itu hanya menjawab ${listed(reached.map((folder) => `/${folder.slice(main.length)}/`))}; alamat lain di bawahnya yang bukan berkas dijawab index.php utama.`] : []),
    ...(outside?.length ? [`Folder ${listed(outside)} berada di luar folder ${root}, sehingga tidak dapat dibuka dari internet.`] : []),
    ...(fronts.size > 0 ? ["Jadikan folder itu aplikasi tersendiri, atau tangani semua alamat di index.php utama."] : []),
    ...(env.size > 0 ? [`Isi ${listed([...env])} di langkah variabel.`] : []),
    ...(kinds.has("pengaturan PHP") ? ["Pengaturan PHP dapat disimpan di folder yang disebut php_ini di deploy.json."] : []),
    ...(empty.length > 0 ? [`Parameter ${listed(empty)} kosong di server; baca alamatnya dari $_SERVER["REQUEST_URI"].`] : []),
    ...(empty.length < params.size ? [`Parameter ${pathParam} selalu berisi alamat lengkap di server, bukan sebagian saja.`] : []),
    ...(fromAbove !== null && !above?.assets ? [`Folder ${root} menjadi folder utama situs di server, jadi tulis alamat berkas tanpa ${root}/, misalnya /css/app.css.`] : []),
  ];
  return { warnings: sentences.length > 0 ? [warn("php-htaccess", sentences.join(" "))] : [], pathParam };
}

/** Whether the public folder has a file of one of these types. @param {Repo} r @param {string} root @param {Set<string>} types "*" = any */
function servesType(r, root, types) {
  if (types.size === 0 || types.has("*")) return types.size > 0;
  const prefix = root === "." ? "" : `${root}/`;
  return r.entries.some(({ path }) => path.startsWith(prefix) && types.has(path.slice(path.lastIndexOf(".") + 1).toLowerCase()));
}
