// @ts-check
// Validasi deploy.json. Semua nilai yang nanti ditulis ke config Caddy atau systemd dibatasi
// ketat di sini (tanpa spasi, kutip, kurung kurawal, dll.), supaya manifest tidak bisa
// menyisipkan config lain.

export const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const LABEL = "(?!-)[a-z0-9-]{1,63}(?<!-)";
export const DOMAIN_RE = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+[a-z]{2,63}$`);
/**
 * Names under which a registry or a service gives domains to everybody: nobody's own domain. An app that has one would
 * keep everybody else on the server from the names below it. Only the common ones; for others the manager of the server
 * can allow the domain below it (space-domains.js).
 */
const PUBLIC_SUFFIXES = new Set(
  Object.entries({
    id: "ac biz co desa go kop mil my net or ponpes sch web",
    sg: "com edu gov net org per",
    my: "com edu gov name net org",
    uk: "ac co gov ltd me net org plc sch",
    au: "asn com edu gov id net org",
    nz: "ac co geek govt net org school",
    in: "ac co firm gen gov ind net org",
    jp: "ac co go ne or",
    kr: "ac co go ne or",
    th: "ac co go in or",
    cn: "com edu gov net org",
    hk: "com edu gov idv net org",
    tw: "com edu gov idv net org",
    vn: "com edu gov net org",
    ph: "com edu gov net org",
    br: "com edu gov net org",
    za: "ac co gov net org web",
    tr: "com edu gov net org web",
    org: "duckdns eu",
    io: "nip sslip",
  }).flatMap(([top, names]) => names.split(" ").map((name) => `${name}.${top}`)),
);

/**
 * Domains that cannot be the own domain of an app. Not part of parseManifest: a version that is active already must stay
 * readable.
 * @param {string[]} domains
 * @returns {string[]} the reasons
 */
export const suffixProblems = (domains) =>
  domains
    .filter((domain) => !domain.includes(".") || PUBLIC_SUFFIXES.has(domain))
    .map((domain) => `domain ${domain} tidak dapat dipakai, karena merupakan akhiran umum yang dipakai banyak pemilik domain; pakai nama lengkapnya, misalnya toko.${domain}`);

/** Argumen perintah start: tanpa spasi, kutip, $, %, atau karakter shell. */
const ARG_RE = /^[A-Za-z0-9._/:=@+,-]+$/;
/** Path relatif di dalam release: tanpa / di depan dan tanpa segmen "..". */
const REL_PATH_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/@+-]+$/;
/**
 * A folder that survives deployments: one to three names, without a dot, so it can be neither hidden (.shiplite, .env) nor
 * a way out. These names go into config files as they are.
 */
const SHARED_RE = /^[A-Za-z][A-Za-z0-9_-]{0,30}(?:\/[A-Za-z][A-Za-z0-9_-]{0,30}){0,2}$/;
const MEMORY_RE = /^(?:[1-9]\d{1,4}M|[1-9](?:\.\d)?G)$/;
const HEALTH_RE = /^\/[A-Za-z0-9._/~-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NODE_MAJOR_RE = /^\d{2}$/;
/** Versi Python mayor.minor, mis. "3.12" (wheel hasil build hanya cocok untuk versi yang sama). */
const PYTHON_VERSION_RE = /^3\.\d{1,2}$/;
/** Versi PHP mayor.minor, mis. "8.6". */
const PHP_VERSION_RE = /^8\.\d$/;
/** It becomes part of a config file and of a query string as it is. */
const PATH_PARAM_RE = /^[A-Za-z_][A-Za-z0-9_]{0,30}$/;
/** Versi Go untuk build, mis. "1.27" atau "1.27.1". */
const GO_VERSION_RE = /^1\.\d{1,2}(?:\.\d+)?$/;
/** Versi Rust dan Bun untuk build, mis. "1.90" atau "1.100.1". */
const RUST_BUN_VERSION_RE = /^1\.\d{1,3}(?:\.\d+)?$/;
/** Alat build program jadi; paling banyak satu per app. */
const BINARY_TOOLS = /** @type {const} */ (["go", "rust", "bun"]);
export const WORKER_NAME_RE = /^[a-z][a-z0-9-]{0,20}$/;
export const MAX_WORKERS = 5;

const COMMON_KEYS = ["name", "type", "domains", "redirect_www", "build", "node", "package", "directory", "build_env"];
/** Read by the workflow only, which leaves them out of the package: a server before 0.9 refuses fields it does not know. */
export const BUILD_KEYS = ["directory", "build_env"];
/** Field app yang jalan sebagai service (node, python, php, binary). */
const SERVICE_KEYS = ["port", "paths", "start", "health", "shared", "memory", "required_env", "backup", "workers", "release"];
const STATIC_KEYS = [
  "root",
  "spa",
  "clean_urls",
  "not_found",
  "headers",
  "file_headers",
  "immutable",
  "redirects",
];

/** Path persis di URL (tanpa wildcard). */
const URL_PATH_RE = /^\/[A-Za-z0-9._~/-]*$/;
/** Pola path: path persis, atau diakhiri "*" (awalan). */
const URL_PATTERN_RE = /^\/[A-Za-z0-9._~/-]*\*?$/;
/** Awalan path untuk 404 per bagian situs: diawali dan diakhiri "/". */
const URL_PREFIX_RE = /^\/(?:[A-Za-z0-9._~-]+\/)*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
/** Nilai header: ASCII tampak + spasi, tanpa " \ ` { } (bisa memecah atau mengubah config Caddy). */
const HEADER_VALUE_RE = /^[\x20-\x21\x23-\x5B\x5D-\x5F\x61-\x7A\x7C\x7E]{1,2000}$/;
/** Part of a domain, e.g. "/api": no "%", because Caddy compares the decoded address. */
const PATH_PREFIX_RE = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+$/;
const MAX_PATHS = 10;
/** A folder of the repository; not "-x", which a command would read as an option. */
const DIRECTORY_RE = /^(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._@+][A-Za-z0-9._@+-]*(?:\/(?!$)|$))+$/;
const MAX_BUILD_ENV = 50;
const MAX_BUILD_VALUE = 1000;
/** Answers here prove to a certificate authority who has the domain, so no app gets this part for itself. */
const PROOF_PATHS = ["/.well-known/acme-challenge", "/.well-known/pki-validation"];
/**
 * Names that look like a secret; the second half not for names that frameworks put into the page anyway. It stops an
 * oversight: nobody can tell a secret from its name for certain. The same in .github/workflows/deploy.yml.
 */
export const SECRET_NAME_RE = /SECRET|PASSWORD|TOKEN|PRIVATE|^(?!(?:VITE|REACT_APP|GATSBY|(?:[A-Z]+_)?PUBLIC)_).*(?:(?:^|_)PASS(?:WD|PHRASE)?(?:_|$)|CREDENTIAL|DATABASE_URL|_KEY(?:_ID)?$)/i;
/** Names with which a value would change the build machine or its shell instead of the app. */
const RUNNER_NAME_RE = /^(?:PATH|HOME|SHELL|SHELLOPTS|BASHOPTS|BASH_.*|ENV|IFS|CDPATH|NODE_OPTIONS|LD_.*|GITHUB_.*|RUNNER_.*|ACTIONS_.*|SHIPLITE_.*)$/i;
const SIMPLE_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;
const REDIRECT_STATUSES = [301, 302, 307, 308];
/** Header yang diatur platform sendiri (lihat "immutable"). */
const MANAGED_HEADERS = ["cache-control"];

/**
 * @typedef {object} NodeManifest
 * @property {string} name
 * @property {"node"} type
 * @property {string[]} domains
 * @property {boolean} redirect_www
 * @property {string | null} build
 * @property {string | null} directory folder of the repository in which the app is built and packaged; null = the root
 * @property {Record<string, string>} build_env values for the build; they are public in the repository
 * @property {string} node
 * @property {string[]} package
 * @property {number} port
 * @property {string[]} paths the parts of its domains that it answers, e.g. "/api"; empty = all of them
 * @property {string[]} start
 * @property {string} health
 * @property {string[]} shared
 * @property {string} memory
 * @property {string[]} required_env
 * @property {string[]} backup file/folder di folder shared yang ikut backup off-site (mis. "data/app.db")
 * @property {Worker[]} workers proses pendamping, urut nama
 * @property {string[] | null} release perintah sekali per deploy, sebelum versi baru aktif
 */

/**
 * Proses pendamping (antrian, jadwal): user, env, dan folder release sama dengan app, tanpa port.
 * @typedef {object} Worker
 * @property {string} name
 * @property {string[]} start
 * @property {string} memory
 */

/**
 * App Python: dependency dipasang di GitHub ke folder `vendor/` (pip install --target), lalu
 * dijalankan dengan /usr/bin/python<versi> dan PYTHONPATH=vendor.
 * @typedef {object} PythonManifest
 * @property {string} name
 * @property {"python"} type
 * @property {string[]} domains
 * @property {boolean} redirect_www
 * @property {string | null} build
 * @property {string | null} directory folder of the repository in which the app is built and packaged; null = the root
 * @property {Record<string, string>} build_env values for the build; they are public in the repository
 * @property {string} python versi mayor.minor, mis. "3.12"
 * @property {string | null} node Node opsional untuk langkah build (mis. aset frontend)
 * @property {string[]} package
 * @property {number} port
 * @property {string[]} paths the parts of its domains that it answers, e.g. "/api"; empty = all of them
 * @property {string[]} start ["python", "-m", "<modul>", ...] atau ["python", "<file>.py", ...]
 * @property {string} health
 * @property {string[]} shared
 * @property {string} memory
 * @property {string[]} required_env
 * @property {string[]} backup
 * @property {Worker[]} workers
 * @property {string[] | null} release
 */

/**
 * PHP app: mode "root" (PHP-FPM and a small Caddy serve that folder, see php.js) or mode "start" (["php", ...] runs with
 * the PHP CLI, and the app opens its port itself). Exactly one of the two.
 * @typedef {object} PhpManifest
 * @property {string} name
 * @property {"php"} type
 * @property {string[]} domains
 * @property {boolean} redirect_www
 * @property {string | null} build
 * @property {string | null} directory folder of the repository in which the app is built and packaged; null = the root
 * @property {Record<string, string>} build_env values for the build; they are public in the repository
 * @property {string} php versi mayor.minor, mis. "8.6"
 * @property {string | null} root folder di paket yang dilayani (mode root)
 * @property {string[] | null} start ["php", "<file>", ...argumen] (mode start)
 * @property {string | null} path_param mode root: query parameter in which index.php gets the path (php.js)
 * @property {string | null} php_ini folder di paket berisi *.ini tambahan
 * @property {string | null} node Node opsional untuk langkah build
 * @property {string[]} package
 * @property {number} port
 * @property {string[]} paths the parts of its domains that it answers, e.g. "/api"; empty = all of them
 * @property {string} health
 * @property {string[]} shared
 * @property {string} memory
 * @property {string[]} required_env
 * @property {string[]} backup
 * @property {Worker[]} workers
 * @property {string[] | null} release
 */

/**
 * App program jadi (Go, Rust, dll.) yang dibangun di GitHub.
 * @typedef {object} BinaryManifest
 * @property {string} name
 * @property {"binary"} type
 * @property {string[]} domains
 * @property {boolean} redirect_www
 * @property {string | null} build
 * @property {string | null} directory folder of the repository in which the app is built and packaged; null = the root
 * @property {Record<string, string>} build_env values for the build; they are public in the repository
 * @property {string[]} start start[0] = path program di paket (awalan "./" dibuang)
 * @property {string | null} go versi Go untuk build saja
 * @property {string | null} rust versi Rust untuk build saja
 * @property {string | null} bun versi Bun untuk build saja
 * @property {string | null} node Node opsional untuk langkah build
 * @property {string[]} package
 * @property {number} port
 * @property {string[]} paths the parts of its domains that it answers, e.g. "/api"; empty = all of them
 * @property {string} health
 * @property {string[]} shared
 * @property {string} memory
 * @property {string[]} required_env
 * @property {string[]} backup
 * @property {Worker[]} workers
 * @property {string[] | null} release
 */

/**
 * @typedef {object} StaticManifest
 * @property {string} name
 * @property {"static"} type
 * @property {string[]} domains
 * @property {boolean} redirect_www
 * @property {string | null} build
 * @property {string | null} directory folder of the repository in which the app is built and packaged; null = the root
 * @property {Record<string, string>} build_env values for the build; they are public in the repository
 * @property {string | null} node
 * @property {string[]} package
 * @property {string} root
 * @property {boolean} spa
 * @property {boolean} clean_urls
 * @property {{ prefix: string, file: string }[]} not_found urut dari awalan terpanjang
 * @property {Record<string, string>} headers
 * @property {Record<string, Record<string, string>>} file_headers
 * @property {string[]} immutable
 * @property {Redirect[]} redirects
 */

/**
 * @typedef {object} Redirect
 * @property {string} from
 * @property {string} to
 * @property {number} status
 * @property {{ cookie: { name: string, value: string } } | { header: { name: string, prefix: string } } | null} when
 */

/** @typedef {NodeManifest | PythonManifest | PhpManifest | BinaryManifest} ServiceManifest */
/** @typedef {ServiceManifest | StaticManifest} Manifest */

/**
 * App yang jalan sebagai service systemd (punya port, health check, env, backup).
 * @param {Manifest | null | undefined} manifest
 * @returns {manifest is ServiceManifest}
 */
export function isService(manifest) {
  return manifest?.type === "node" || manifest?.type === "python" || manifest?.type === "php" || manifest?.type === "binary";
}

/**
 * Aturan perintah (start, worker, release) per tipe app. Mengembalikan daftar masalah (kosong = lolos).
 * @param {string} type
 * @param {unknown} start
 * @param {string} field
 * @returns {string[]}
 */
function startProblems(type, start, field) {
  const arr = Array.isArray(start) ? start : [];
  if (!Array.isArray(start) || start.length < (type === "node" || type === "python" || type === "php" ? 2 : 1)) {
    return [startHint(type, field)];
  }
  if (type === "binary") {
    const first = typeof arr[0] === "string" ? arr[0].replace(/^\.\//, "") : "";
    if (first === "." || !REL_PATH_RE.test(first)) {
      return [`${field}[0]: path program di paket, misalnya "./api" (relatif, tanpa "..")`];
    }
  } else if (arr[0] !== type) {
    return [startHint(type, field)];
  } else if (type === "python" && arr[1] === "-m" && arr.length < 3) {
    return [`${field}: nama modul setelah "-m", misalnya ["python", "-m", "gunicorn", ...]`];
  }
  /** @type {string[]} */
  const problems = [];
  arr.forEach((arg, i) => {
    if (typeof arg !== "string" || !ARG_RE.test(arg)) {
      problems.push(`${field}[${i}]: tanpa spasi/kutip/karakter khusus`);
    }
  });
  return problems;
}

/**
 * @param {string} type
 * @param {string} field
 */
function startHint(type, field) {
  if (type === "python") return `${field}: ["python", "-m", "<modul>", ...argumen] atau ["python", "<file>.py", ...argumen]`;
  if (type === "php") return `${field}: ["php", "<file>", ...argumen]`;
  if (type === "binary") return `${field}: ["./<program>", ...argumen]`;
  return `${field}: ["node", "<file>", ...argumen]`;
}

/**
 * Untuk binary: buang awalan "./" dari start[0].
 * @param {string} type
 * @param {string[]} start
 * @returns {string[]}
 */
function normalizeStart(type, start) {
  if (type !== "binary") return start;
  return [(start[0] ?? "").replace(/^\.\//, ""), ...start.slice(1)];
}

export class ManifestError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`deploy.json tidak valid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ManifestError";
    this.problems = problems;
  }
}

/** Without trailing slashes, in linear time: /\/+$/ is quadratic on long runs of slashes. @param {string} path */
function stripSlashes(path) {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end--;
  return path.slice(0, end);
}

/** @param {unknown} value */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {Manifest}
 */
export function parseManifest(value) {
  /** @type {string[]} */
  const problems = [];
  if (!isObject(value)) throw new ManifestError(["isi harus objek JSON"]);
  const raw = /** @type {Record<string, unknown>} */ (value);

  const type = raw.type;
  if (type !== "node" && type !== "python" && type !== "php" && type !== "binary" && type !== "static") {
    problems.push('type: harus "node", "python", "php", "binary", atau "static"');
  }
  const service = type === "node" || type === "python" || type === "php" || type === "binary";
  const allowed = [
    ...COMMON_KEYS,
    ...(service ? SERVICE_KEYS : STATIC_KEYS),
    ...(type === "python" ? ["python"] : []),
    ...(type === "php" ? ["php", "root", "path_param", "php_ini"] : []),
    ...(type === "binary" ? BINARY_TOOLS : []),
  ];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) problems.push(`${key}: field tidak dikenal untuk type ${String(type)}`);
  }

  const name = raw.name;
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    problems.push("name: huruf kecil/angka/'-', diawali huruf, 2–31 karakter");
  }

  /** @type {string[]} */
  let domains = [];
  // App service boleh tanpa domain (app internal, mis. panel); situs statis wajib punya domain.
  const minDomains = service ? 0 : 1;
  if (!Array.isArray(raw.domains) || raw.domains.length < minDomains || raw.domains.length > 10) {
    problems.push(`domains: daftar ${minDomains}–10 domain`);
  } else {
    domains = raw.domains.map((d) => (typeof d === "string" ? d.trim().toLowerCase() : ""));
    domains.forEach((d, i) => {
      if (!DOMAIN_RE.test(d)) problems.push(`domains[${i}]: bukan nama domain yang valid`);
    });
    if (new Set(domains).size !== domains.length) problems.push("domains: ada domain ganda");
  }

  const redirectWww = raw.redirect_www ?? false;
  if (typeof redirectWww !== "boolean") problems.push("redirect_www: true/false");
  if (redirectWww === true) {
    const www = domains.filter((d) => d.startsWith("www."));
    if (www.length === 0) problems.push("redirect_www: tidak ada domain www.* di domains");
    for (const d of www) {
      if (!domains.includes(d.slice(4))) {
        problems.push(`redirect_www: ${d} memerlukan ${d.slice(4)} juga di domains`);
      }
    }
    if (domains.length > 0 && domains.every((d) => d.startsWith("www."))) {
      problems.push("redirect_www: harus ada domain utama selain www.*");
    }
  }

  const build = raw.build ?? null;
  if (build !== null && (typeof build !== "string" || build.trim() === "" || build.length > 500)) {
    problems.push("build: perintah build (string, maks 500 karakter)");
  }

  const directory = typeof raw.directory === "string" ? raw.directory.replace(/(?<=[^/.])\/$/, "") : (raw.directory ?? null);
  if (directory !== null && (typeof directory !== "string" || directory.length > 200 || !DIRECTORY_RE.test(directory))) {
    problems.push('directory: folder aplikasi di repositori, misalnya "apps/web"');
  }
  checkBuildEnv(raw.build_env ?? {}, problems);

  const nodeVersion = raw.node ?? null;
  if (type === "node" && (typeof nodeVersion !== "string" || !NODE_MAJOR_RE.test(nodeVersion))) {
    problems.push('node: versi mayor Node, misalnya "24"');
  } else if (nodeVersion !== null && (typeof nodeVersion !== "string" || !NODE_MAJOR_RE.test(nodeVersion))) {
    problems.push('node: versi mayor Node, misalnya "24"');
  }

  const pythonVersion = raw.python ?? null;
  if (type === "python" && (typeof pythonVersion !== "string" || !PYTHON_VERSION_RE.test(pythonVersion))) {
    problems.push('python: versi Python di server, misalnya "3.12" (Ubuntu 24.04)');
  }

  const phpVersion = raw.php ?? null;
  if (type === "php" && (typeof phpVersion !== "string" || !PHP_VERSION_RE.test(phpVersion))) {
    problems.push('php: versi PHP 8.x, misalnya "8.6"');
  }
  const goVersion = raw.go ?? null;
  if (type === "binary" && goVersion !== null && (typeof goVersion !== "string" || !GO_VERSION_RE.test(goVersion))) {
    problems.push('go: versi Go untuk build, misalnya "1.27"');
  }
  if (type === "binary") {
    for (const [key, label, example] of /** @type {const} */ ([["rust", "Rust", "1.90"], ["bun", "Bun", "1.5"]])) {
      const version = raw[key] ?? null;
      if (version !== null && (typeof version !== "string" || !RUST_BUN_VERSION_RE.test(version))) {
        problems.push(`${key}: versi ${label} untuk build, misalnya "${example}"`);
      }
    }
    if (BINARY_TOOLS.filter((key) => (raw[key] ?? null) !== null).length > 1) {
      problems.push("go, rust, bun: isi paling banyak satu");
    }
  }

  /** @type {string[]} */
  let pkg = [];
  if (!Array.isArray(raw.package) || raw.package.length === 0 || raw.package.length > 30) {
    problems.push("package: daftar 1–30 path yang ikut paket");
  } else {
    pkg = raw.package.map((p) => (typeof p === "string" ? stripSlashes(p) : ""));
    pkg.forEach((p, i) => {
      if (!REL_PATH_RE.test(p)) problems.push(`package[${i}]: path relatif tanpa ".."`);
    });
  }

  /** @type {string[]} */
  let paths = [];
  if (service) {
    paths = parsePaths(raw.paths ?? null, { domains, redirectWww }, problems);
    const port = raw.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
      problems.push("port: bilangan bulat 1024–65535");
    }
    const start = raw.start;
    if (type === "php") {
      const hasRoot = raw.root !== undefined && raw.root !== null;
      const hasStart = start !== undefined && start !== null;
      if (hasRoot === hasStart) problems.push('php: isi tepat satu dari "root" atau "start"');
      else if (hasRoot) {
        if (typeof raw.root !== "string" || !REL_PATH_RE.test(raw.root)) {
          problems.push('root: folder relatif di paket yang dilayani, misalnya "public"');
        }
      } else problems.push(...startProblems(type, start, "start"));
      const pathParam = raw.path_param ?? null;
      if (pathParam !== null && (typeof pathParam !== "string" || !PATH_PARAM_RE.test(pathParam))) {
        problems.push('path_param: nama parameter, misalnya "url" (huruf, angka, atau "_", paling panjang 31 karakter, tidak diawali angka)');
      } else if (pathParam !== null && !hasRoot) problems.push('path_param: hanya untuk PHP dengan "root"');
      const phpIni = raw.php_ini ?? null;
      if (phpIni !== null && (typeof phpIni !== "string" || !REL_PATH_RE.test(phpIni))) {
        problems.push('php_ini: folder relatif di paket berisi *.ini, misalnya "config/php"');
      }
    } else problems.push(...startProblems(type, start, "start"));
    const rawWorkers = raw.workers ?? {};
    if (!isObject(rawWorkers)) problems.push("workers: objek nama → { start, memory }");
    else {
      const entries = Object.entries(rawWorkers);
      if (entries.length > MAX_WORKERS) problems.push(`workers: maks ${MAX_WORKERS} worker`);
      for (const [wname, w] of entries) {
        if (!WORKER_NAME_RE.test(wname)) {
          problems.push(`workers: nama "${wname}" tidak valid (huruf kecil/angka/'-', diawali huruf, maks 21 karakter)`);
          continue;
        }
        const field = `workers.${wname}`;
        if (!isObject(w)) {
          problems.push(`${field}: objek { start, memory }`);
          continue;
        }
        const wr = /** @type {Record<string, unknown>} */ (w);
        for (const key of Object.keys(wr)) {
          if (key !== "start" && key !== "memory") problems.push(`${field}.${key}: field tidak dikenal`);
        }
        problems.push(...startProblems(type, wr.start, `${field}.start`));
        if (wr.memory !== undefined && (typeof wr.memory !== "string" || !MEMORY_RE.test(wr.memory))) {
          problems.push(`${field}.memory: misalnya "128M" atau "1G"`);
        }
      }
    }
    if (raw.release !== undefined && raw.release !== null) problems.push(...startProblems(type, raw.release, "release"));
    const health = raw.health ?? "/";
    if (typeof health !== "string" || !HEALTH_RE.test(health)) {
      problems.push('health: path diawali "/", misalnya "/api/health"');
    }
    const shared = raw.shared ?? [];
    if (!Array.isArray(shared) || shared.length > 10) problems.push("shared: daftar maks 10 folder");
    else {
      shared.forEach((s, i) => {
        if (typeof s !== "string" || !SHARED_RE.test(s)) problems.push(`shared[${i}]: folder relatif, paling dalam tiga tingkat dan tanpa titik, misalnya "data" atau "public/uploads"`);
      });
      if (new Set(shared).size !== shared.length) problems.push("shared: ada folder ganda");
      for (const s of shared) {
        const inner = shared.find((other) => typeof other === "string" && other.startsWith(`${s}/`));
        if (inner !== undefined) problems.push(`shared: "${s}" memuat "${inner}"; tulis salah satunya saja`);
        // The folder itself may be in the package: only the deployment sees whether it is empty (deploy.js).
        if (pkg.some((p) => p.startsWith(`${s}/`))) {
          problems.push(`shared: "${s}" juga ada di package (data tidak boleh ikut paket)`);
        }
      }
    }
    const memory = raw.memory ?? "300M";
    if (typeof memory !== "string" || !MEMORY_RE.test(memory)) {
      problems.push('memory: misalnya "300M" atau "1G"');
    }
    const requiredEnv = raw.required_env ?? [];
    if (!Array.isArray(requiredEnv) || requiredEnv.some((k) => typeof k !== "string" || !ENV_KEY_RE.test(k))) {
      problems.push("required_env: daftar nama variabel env");
    }
    const backupPaths = raw.backup ?? [];
    const sharedDirs = Array.isArray(raw.shared) ? raw.shared : [];
    if (!Array.isArray(backupPaths) || backupPaths.length > 20) problems.push("backup: daftar maks 20 path");
    else {
      backupPaths.forEach((p, i) => {
        if (typeof p !== "string" || !REL_PATH_RE.test(p) || p.endsWith("/")) {
          problems.push(`backup[${i}]: path relatif, misalnya "data/app.db"`);
        } else if (!sharedDirs.some((s) => typeof s === "string" && (p === s || p.startsWith(`${s}/`)))) {
          problems.push(`backup[${i}]: harus di dalam folder shared (${sharedDirs.join(", ") || "belum ada"})`);
        }
      });
      if (new Set(backupPaths).size !== backupPaths.length) problems.push("backup: ada path ganda");
    }
  } else if (type === "static") {
    const root = raw.root ?? ".";
    if (typeof root !== "string" || (root !== "." && !REL_PATH_RE.test(root))) {
      problems.push('root: folder relatif berisi file situs, misalnya "dist"');
    }
    for (const key of ["spa", "clean_urls"]) {
      if (typeof (raw[key] ?? false) !== "boolean") problems.push(`${key}: true/false`);
    }
    if (raw.spa === true && raw.clean_urls === true) problems.push("spa dan clean_urls tidak dapat dipakai bersamaan");
    parseNotFound(raw.not_found ?? null, problems);
    checkHeaders("headers", raw.headers ?? {}, problems);
    const fileHeaders = raw.file_headers ?? {};
    if (!isObject(fileHeaders) || Object.keys(fileHeaders).length > 20) {
      problems.push("file_headers: objek path → header, maks 20 path");
    } else {
      for (const [p, headers] of Object.entries(fileHeaders)) {
        if (!URL_PATH_RE.test(p)) problems.push(`file_headers["${p}"]: path persis, diawali "/"`);
        checkHeaders(`file_headers["${p}"]`, headers, problems);
      }
    }
    const immutable = raw.immutable ?? [];
    if (!Array.isArray(immutable) || immutable.length > 10) problems.push("immutable: daftar maks 10 pola path");
    else {
      immutable.forEach((p, i) => {
        if (typeof p !== "string" || !URL_PATTERN_RE.test(p)) problems.push(`immutable[${i}]: pola path, misalnya "/_astro/*"`);
      });
    }
    parseRedirects(raw.redirects ?? [], problems);
  }

  if (problems.length > 0) throw new ManifestError(problems);

  const common = {
    name: /** @type {string} */ (name),
    domains,
    redirect_www: /** @type {boolean} */ (redirectWww),
    build: /** @type {string | null} */ (build),
    directory: /** @type {string | null} */ (directory),
    build_env: /** @type {Record<string, string>} */ (raw.build_env ?? {}),
    package: pkg,
  };
  if (service) {
    const memory = /** @type {string} */ (raw.memory ?? "300M");
    const fields = {
      ...common,
      port: /** @type {number} */ (raw.port),
      paths,
      health: /** @type {string} */ (raw.health ?? "/"),
      shared: /** @type {string[]} */ (raw.shared ?? []),
      memory,
      required_env: /** @type {string[]} */ (raw.required_env ?? []),
      backup: /** @type {string[]} */ (raw.backup ?? []),
      workers: Object.entries(/** @type {Record<string, Record<string, unknown>>} */ (raw.workers ?? {}))
        .map(([wname, w]) => ({
          name: wname,
          start: normalizeStart(type, /** @type {string[]} */ (w.start)),
          memory: /** @type {string} */ (w.memory ?? memory),
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      release: raw.release ? normalizeStart(type, /** @type {string[]} */ (raw.release)) : null,
    };
    const start = /** @type {string[]} */ (raw.start);
    if (type === "php") {
      return {
        ...fields,
        type: "php",
        php: /** @type {string} */ (phpVersion),
        root: /** @type {string | null} */ (raw.root ?? null),
        start: raw.start ? start : null,
        path_param: /** @type {string | null} */ (raw.path_param ?? null),
        php_ini: /** @type {string | null} */ (raw.php_ini ?? null),
        node: /** @type {string | null} */ (nodeVersion),
      };
    }
    if (type === "binary") {
      return {
        ...fields,
        type: "binary",
        start: normalizeStart("binary", start),
        go: /** @type {string | null} */ (goVersion),
        rust: /** @type {string | null} */ (raw.rust ?? null),
        bun: /** @type {string | null} */ (raw.bun ?? null),
        node: /** @type {string | null} */ (nodeVersion),
      };
    }
    if (type === "python") {
      return {
        ...fields,
        start,
        type: "python",
        python: /** @type {string} */ (pythonVersion),
        node: /** @type {string | null} */ (nodeVersion),
      };
    }
    return { ...fields, start, type: "node", node: /** @type {string} */ (nodeVersion) };
  }
  return {
    ...common,
    type: "static",
    node: /** @type {string | null} */ (nodeVersion),
    root: /** @type {string} */ (raw.root ?? "."),
    spa: /** @type {boolean} */ (raw.spa ?? false),
    clean_urls: /** @type {boolean} */ (raw.clean_urls ?? false),
    not_found: parseNotFound(raw.not_found ?? null, []),
    headers: /** @type {Record<string, string>} */ (raw.headers ?? {}),
    file_headers: /** @type {Record<string, Record<string, string>>} */ (raw.file_headers ?? {}),
    immutable: /** @type {string[]} */ (raw.immutable ?? []),
    redirects: parseRedirects(raw.redirects ?? [], []),
  };
}

/**
 * not_found: "404.html" (semua path) atau { "/id/": "id/404.html", "/": "404.html" }.
 * @param {unknown} value
 * @param {string[]} problems
 * @returns {{ prefix: string, file: string }[]}
 */
function parseNotFound(value, problems) {
  if (value === null) return [];
  /** @type {[string, unknown][]} */
  const entries = typeof value === "string" ? [["/", value]] : isObject(value) ? Object.entries(/** @type {object} */ (value)) : [];
  if (entries.length === 0 || entries.length > 10) {
    problems.push('not_found: "404.html" atau objek awalan → file, misalnya {"/id/": "id/404.html", "/": "404.html"}');
    return [];
  }
  /** @type {{ prefix: string, file: string }[]} */
  const result = [];
  for (const [prefix, file] of entries) {
    if (!URL_PREFIX_RE.test(prefix)) problems.push(`not_found["${prefix}"]: awalan diawali dan diakhiri "/"`);
    else if (typeof file !== "string" || !REL_PATH_RE.test(file)) problems.push(`not_found["${prefix}"]: file relatif terhadap root`);
    else result.push({ prefix, file });
  }
  return result.sort((a, b) => b.prefix.length - a.prefix.length);
}

/**
 * @param {string} field
 * @param {unknown} headers
 * @param {string[]} problems
 */
function checkHeaders(field, headers, problems) {
  if (!isObject(headers) || Object.keys(/** @type {object} */ (headers)).length > 30) {
    problems.push(`${field}: objek nama → nilai header, maks 30`);
    return;
  }
  for (const [name, value] of Object.entries(/** @type {object} */ (headers))) {
    if (!HEADER_NAME_RE.test(name)) problems.push(`${field}: nama header "${name}" tidak valid`);
    else if (MANAGED_HEADERS.includes(name.toLowerCase())) problems.push(`${field}: ${name} diatur platform (pakai "immutable")`);
    else if (typeof value !== "string" || !HEADER_VALUE_RE.test(value)) {
      problems.push(`${field}: nilai ${name} harus teks satu baris tanpa " \\ \` { }`);
    }
  }
}

/**
 * @param {unknown} value
 * @param {string[]} problems
 * @returns {Redirect[]}
 */
function parseRedirects(value, problems) {
  if (!Array.isArray(value) || value.length > 30) {
    problems.push("redirects: daftar maks 30 aturan");
    return [];
  }
  /** @type {Redirect[]} */
  const result = [];
  value.forEach((rule, i) => {
    const field = `redirects[${i}]`;
    if (!isObject(rule)) {
      problems.push(`${field}: objek { from, to, status }`);
      return;
    }
    const r = /** @type {Record<string, unknown>} */ (rule);
    for (const key of Object.keys(r)) {
      if (!["from", "to", "status", "when"].includes(key)) problems.push(`${field}.${key}: field tidak dikenal`);
    }
    const from = r.from;
    const to = r.to;
    const status = r.status ?? 301;
    let ok = true;
    if (typeof from !== "string" || !URL_PATH_RE.test(from)) {
      problems.push(`${field}.from: path persis, diawali "/"`);
      ok = false;
    }
    const toUrl = typeof to === "string" && /^https:\/\/([^/]+)(\/.*)?$/.exec(to);
    const toValid =
      typeof to === "string" &&
      (URL_PATH_RE.test(to) || (toUrl !== false && toUrl !== null && DOMAIN_RE.test(toUrl[1] ?? "") && URL_PATH_RE.test(toUrl[2] ?? "/")));
    if (!toValid) {
      problems.push(`${field}.to: path "/..." atau URL https://domain/...`);
      ok = false;
    }
    if (typeof status !== "number" || !REDIRECT_STATUSES.includes(status)) {
      problems.push(`${field}.status: ${REDIRECT_STATUSES.join(", ")}`);
      ok = false;
    }
    /** @type {Redirect["when"]} */
    let when = null;
    if (r.when !== undefined) {
      const w = r.when;
      const keys = isObject(w) ? Object.keys(/** @type {object} */ (w)) : [];
      const cookie = isObject(w) ? /** @type {Record<string, unknown>} */ (w).cookie : undefined;
      const header = isObject(w) ? /** @type {Record<string, unknown>} */ (w).header : undefined;
      const prefix = isObject(w) ? /** @type {Record<string, unknown>} */ (w).prefix : undefined;
      const cookieMatch = typeof cookie === "string" ? /^([A-Za-z0-9._-]{1,64})=([A-Za-z0-9._-]{1,64})$/.exec(cookie) : null;
      if (cookieMatch && keys.length === 1) {
        when = { cookie: { name: /** @type {string} */ (cookieMatch[1]), value: /** @type {string} */ (cookieMatch[2]) } };
      } else if (
        typeof header === "string" &&
        HEADER_NAME_RE.test(header) &&
        typeof prefix === "string" &&
        SIMPLE_TOKEN_RE.test(prefix) &&
        keys.length === 2
      ) {
        when = { header: { name: header, prefix } };
      } else {
        problems.push(`${field}.when: { "cookie": "nama=nilai" } atau { "header": "Nama", "prefix": "nilai" }`);
        ok = false;
      }
    }
    if (ok) result.push({ from: /** @type {string} */ (from), to: /** @type {string} */ (to), status, when });
  });
  return result;
}

/** @param {unknown} value @param {string[]} problems */
function checkBuildEnv(value, problems) {
  if (!isObject(value) || Object.keys(value).length > MAX_BUILD_ENV) {
    problems.push(`build_env: objek nama → nilai, maks ${MAX_BUILD_ENV} variabel`);
    return;
  }
  for (const [name, text] of Object.entries(value)) {
    if (!ENV_KEY_RE.test(name) || name.length > 100) problems.push(`build_env: nama "${name}" tidak valid`);
    else if (SECRET_NAME_RE.test(name)) problems.push(`build_env.${name}: nilai ini terbuka di repositori, jadi rahasia tidak boleh ditulis di sini`);
    else if (RUNNER_NAME_RE.test(name)) problems.push(`build_env.${name}: nama ini dipakai mesin build`);
    else if (typeof text !== "string" || text.length > MAX_BUILD_VALUE || /\p{Cc}/u.test(text)) problems.push(`build_env.${name}: teks satu baris, maks ${MAX_BUILD_VALUE} karakter`);
  }
}

/**
 * @param {unknown} value
 * @param {{ domains: string[], redirectWww: unknown }} site
 * @param {string[]} problems
 * @returns {string[]}
 */
function parsePaths(value, { domains, redirectWww }, problems) {
  if (value === null) return [];
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PATHS) {
    problems.push(`paths: daftar 1–${MAX_PATHS} awalan alamat, misalnya "/api"; hapus isian ini jika aplikasi melayani seluruh domain`);
    return [];
  }
  const paths = value.map((path) => (typeof path === "string" ? path.replace(/(?<=[^/])\/$/, "") : ""));
  paths.forEach((path, i) => {
    if (path.length > 200 || !PATH_PREFIX_RE.test(path)) problems.push(`paths[${i}]: awalan alamat diawali "/", misalnya "/api"`);
    else if (PROOF_PATHS.some((proof) => covers(path, proof) || covers(proof, path))) problems.push(`paths[${i}]: ${path} dipakai untuk sertifikat domain, jadi tidak dapat diberikan kepada satu aplikasi`);
    else if (paths.some((other, j) => i !== j && covers(other, path) && (j < i || !covers(path, other)))) problems.push(`paths[${i}]: ${path} sudah tercakup awalan lain`);
  });
  if (domains.length === 0) problems.push("paths: isi domains juga");
  if (redirectWww === true) problems.push("paths: redirect_www hanya diatur di aplikasi yang melayani seluruh domain");
  return paths;
}

/** Whether an address is inside a part of a domain. Caddy compares without regard to case. @param {string} prefix @param {string} path */
export function covers(prefix, path) {
  const [outer, inner] = [prefix.toLowerCase(), path.toLowerCase()];
  return inner === outer || inner.startsWith(`${outer}/`);
}

/** The parts of its domains that an app answers; empty = all of them. @param {Manifest} manifest */
export const pathsOf = (manifest) => (isService(manifest) ? (manifest.paths ?? []) : []);

/**
 * What stops two apps from sharing a domain: both answer all of it, or parts of it overlap.
 * @param {Manifest} manifest
 * @param {Manifest} other
 * @param {string} domain served by both
 * @returns {string[]}
 */
function sharingProblems(manifest, other, domain) {
  const [own, theirs] = [pathsOf(manifest), pathsOf(other)];
  if (own.length === 0 && theirs.length === 0) return [`domain ${domain} sudah dipakai aplikasi "${other.name}"`];
  return theirs.filter((path) => own.some((mine) => covers(mine, path) || covers(path, mine))).map((path) => `alamat ${domain}${path} sudah dipakai aplikasi "${other.name}"`);
}

/**
 * Bentrok dengan app lain: domain (kecuali dibagi menurut `paths`) atau port yang sama.
 * @param {Manifest} manifest
 * @param {Manifest[]} others manifest aktif app lain
 * @returns {string[]}
 */
export function conflicts(manifest, others) {
  /** @type {string[]} */
  const problems = [];
  for (const other of others) {
    if (other.name === manifest.name) continue;
    for (const d of manifest.domains) {
      if (other.domains.includes(d)) problems.push(...sharingProblems(manifest, other, d));
    }
    if (isService(manifest) && isService(other) && other.port === manifest.port) {
      problems.push(`port ${manifest.port} sudah dipakai aplikasi "${other.name}"`);
    }
  }
  return problems;
}
