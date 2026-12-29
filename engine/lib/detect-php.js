// @ts-check
// PHP projects with and without a framework: the build, and what a framework needs before its front page answers.
import { HTACCESS, htaccessRules } from "./detect-php-htaccess.js";
import { isWordPress } from "./detect-php-public.js";
import { lockedPackages, phpCode, pickPhp } from "./detect-php-version.js";
import { envExample, find, join, MAX_PACKAGE, oneLine, own, parseObject, phpRoot, shipped, strings, warn } from "./detect-repo.js";
import { namedOutputs, nodeVersion, packageManager } from "./detect-versions.js";

/** @typedef {import("./detect-repo.js").Guess} Guess */
/** @typedef {import("./detect-repo.js").Repo} Repo */
/** @typedef {import("./detect-repo.js").Warning} Warning */

export const LARAVEL_BOOTSTRAP = "bootstrap/app.php";
/** Files of the starters of Yii 2 and CakePHP that can keep the front page from answering. */
export const YII_CONFIG = "config/web.php";
export const CAKE_CONFIG = "config/app.php";
export const CAKE_LOCAL = "config/app_local.php";
/** CakePHP 2 does not have it here. */
export const CAKE_BOOTSTRAP = "config/bootstrap.php";
export const CAKE_HOME = "templates/Pages/home.php";
export const CAKE_HOSTS = "src/Middleware/HostHeaderMiddleware.php";

const COMPOSER_INSTALL = "composer install --no-dev --optimize-autoloader --no-interaction";

/** Around what may be missing, or a removal that does not mind. */
const GUARDED_RE = /\|\||\bif\b|\b(?:file_exists|is_dir|is_file|class_exists)\b|^\s*rm\s+-\w*f/;
const MAX_SCRIPT = 120;
/** What composer runs besides the event after the installation, and --no-scripts would drop as well. */
const HOOKS = [
  "pre-install-cmd", "pre-update-cmd",
  ...["autoload-dump", "package-install", "package-update", "package-uninstall"].flatMap((name) => [`pre-${name}`, `post-${name}`]),
];

/**
 * The installation of the libraries. A script that composer runs after it fails when it touches a package that --no-dev
 * leaves out, and the build with it. CodeIgniter 3 comes with nothing but such a script, so it can go without; in other
 * projects --no-scripts would also drop what the app needs.
 * @param {Repo} r
 * @returns {{ build: string, warnings: Warning[] }}
 */
function composerInstall(r) {
  const composer = parseObject(r.text("composer.json"));
  const [scripts, require, dev] = ["scripts", "require", "require-dev"].map((key) => own(composer, key));
  const linesOf = (/** @type {string} */ event) => [own(scripts, event)].flat().filter((line) => typeof line === "string");
  // Without composer.lock, `composer install` is an update.
  const event = r.files.has("composer.lock") ? "post-install-cmd" : "post-update-cmd";
  const installed = new Set(lockedPackages(r).map(({ name }) => name));
  const lines = linesOf(event).map((line) => {
    const names = [...line.matchAll(/(?<![\w-])vendor\/([\w.-]{1,100}\/[\w.-]{1,100})/g)].map((match) => match[1] ?? "");
    return { line, missing: names.find((name) => own(dev, name) !== undefined && own(require, name) === undefined && !installed.has(name)) };
  });
  const failing = lines.find(({ line, missing }) => missing !== undefined && !GUARDED_RE.test(line));
  if (failing === undefined) return { build: COMPOSER_INSTALL, warnings: [] };
  const others = HOOKS.some((name) => linesOf(name).length > 0);
  if (!others && lines.every(({ missing }) => missing !== undefined)) return { build: `${COMPOSER_INSTALL} --no-scripts`, warnings: [] };
  const line = oneLine(failing.line);
  const characters = [...line];
  const shown = characters.length > MAX_SCRIPT ? `${characters.slice(0, MAX_SCRIPT).join("")}…` : line;
  // Composer itself runs what starts with @, so nothing can be put before it.
  const example = line.startsWith("@") ? "" : `, misalnya dengan awalan test ! -d vendor/${failing.missing} ||`;
  const text = `Build akan gagal karena perintah ${event} di composer.json memakai ${failing.missing}, pustaka pengembangan yang tidak dipasang saat build: "${shown}". Hapus perintah itu, atau jalankan hanya jika folder vendor/${failing.missing} ada${example}.`;
  return { build: COMPOSER_INSTALL, warnings: [warn("composer-scripts", text)] };
}

/** No salt but the one of the variable. */
const NO_SALT_RE = /^(?:env\(\s{0,20}["']SECURITY_SALT["']\s{0,20}(?:,\s{0,20}(?:null|["'](?:__SALT__)?["'])\s{0,20})?\)|null\b|["'](?:__SALT__)?["'])/i;

/** What happens to a CakePHP app without SECURITY_SALT, as far as the files its salt comes from say so. @param {Repo} r */
function withoutSalt(r) {
  const files = [CAKE_CONFIG, CAKE_LOCAL].filter((path) => r.files.has(path));
  const read = files.flatMap((path) => r.text(path) ?? []);
  // The installer of the starter fills in a new one, but composer only runs it when there is a composer.lock.
  const copied = [["config/app_local.example.php", CAKE_LOCAL], ["config/app.default.php", CAKE_CONFIG]]
    .some(([from = "", to = ""]) => r.files.has(from) && !r.files.has(to));
  const placeholder = r.lines(CAKE_LOCAL).some((line) => line.includes("__SALT__"));
  if (r.files.has("composer.lock") && (copied || placeholder)) {
    return " Tanpa SECURITY_SALT kuncinya berganti pada setiap build, sehingga cookie dan data terenkripsi tidak terbaca.";
  }
  const salts = read.flatMap((text) => [...phpCode(text, true).matchAll(/(["'])salt\1\s{0,20}=>\s{0,20}([^\n]{0,200})/g)].map((match) => match[2] ?? ""));
  const fails = read.length === files.length && salts.length > 0 && salts.every((value) => NO_SALT_RE.test(value));
  return fails ? " Tanpa SECURITY_SALT aplikasi gagal dijalankan." : "";
}

/**
 * What the starters of common frameworks need before their front page answers here: their development mode is on unless
 * told otherwise, and what it needs is not installed.
 * @param {Repo} r
 * @param {Record<string, string>} require
 * @param {string} index path of index.php
 * @returns {Warning[]}
 */
function starterNotes(r, require, index) {
  const warnings = [];
  const code = phpCode(r.text(index) ?? "", true);
  /** Set by a statement of its own, not within a condition. @param {string} name @param {string} value */
  const defines = (name, value) => {
    const set = new RegExp(`(?:^|[;{}]|<\\?php)\\s*(?:defined\\(\\s{0,9}["']${name}["']\\s{0,9}\\)\\s{0,9}(?:or|\\|\\|)\\s{0,9})?define\\(\\s{0,9}["']${name}["']\\s{0,9},\\s{0,9}${value}\\s{0,9}\\)`, "i").exec(code);
    if (set === null) return false;
    const before = code.slice(0, set.index + 1);
    return before.split("{").length === before.split("}").length;
  };
  const debug = defines("YII_DEBUG", "true");
  const dev = defines("YII_ENV", `["']dev["']`);
  if (debug || dev) {
    const lines = [...(debug ? ["define('YII_DEBUG', getenv('YII_DEBUG') === 'true')"] : []), ...(dev ? ["define('YII_ENV', getenv('YII_ENV') ?: 'prod')"] : [])].join(" dan ");
    const local = [...(debug ? ["YII_DEBUG=true"] : []), ...(dev ? ["YII_ENV=dev"] : [])].join(" dan ");
    const effect = dev && "yiisoft/yii2" in require && !("yiisoft/yii2-debug" in require)
      ? "Pustaka untuk mode itu, seperti yii2-debug dan yii2-gii, tidak dipasang di server, sehingga halaman menjawab galat."
      : "Pengunjung dapat melihat rincian galat aplikasi.";
    warnings.push(warn("yii-dev-mode", `${index} menyalakan mode pengembangan Yii. ${effect} Ubah isinya menjadi ${lines}. Di komputer sendiri, isi variabel ${local}.`));
  }
  if (/(["'])cookieValidationKey\1\s{0,20}=>\s{0,20}(["'])\2/.test(phpCode(r.text(YII_CONFIG) ?? "", true))) {
    const effect = r.files.has("composer.lock")
      ? "Composer mengisinya dengan nilai baru pada setiap build, sehingga login yang diingat dan formulir yang terbuka menjadi tidak sah setelah setiap deployment."
      : "Yii menolak bekerja tanpa nilai itu, sehingga halaman menjawab galat.";
    warnings.push(warn("yii-cookie-key", `cookieValidationKey di ${YII_CONFIG} kosong. ${effect} Isi dengan getenv('COOKIE_VALIDATION_KEY'), lalu tambahkan COOKIE_VALIDATION_KEY berisi teks acak di langkah variabel.`));
  }
  // CakePHP 2 reads no variables.
  if ("cakephp/cakephp" in require && r.files.has(CAKE_BOOTSTRAP)) {
    warnings.push(warn("cakephp-env", `Isi DEBUG=false di langkah variabel, karena mode pengembangan memakai pustaka yang tidak dipasang di server. Jika aplikasi sudah memiliki data, isi SECURITY_SALT dengan nilai yang dipakai sekarang (Security.salt di ${CAKE_LOCAL} atau ${CAKE_CONFIG}). Untuk aplikasi baru, isi dengan teks acak minimal 32 karakter.${withoutSalt(r)}`));
    if (r.lines(CAKE_HOME).some((line) => line.includes("or re-enable debug mode"))) {
      warnings.push(warn("cakephp-home", `Jika alamat / masih memakai halaman depan bawaan CakePHP (${CAKE_HOME}), halaman itu menjawab 404 saat DEBUG=false dan pemeriksaan kesehatan gagal. Ganti berkas itu dengan halaman depan aplikasi, atau arahkan alamat / ke halaman lain di config/routes.php.`));
    }
    const hosts = r.text(CAKE_HOSTS) ?? "";
    if (r.files.has(CAKE_HOSTS) && !hosts.includes("127.0.0.1")) {
      const how = hosts.includes("if (Configure::read('debug'))") && hosts.includes("$request")
        ? "Di berkas itu ganti if (Configure::read('debug')) dengan if (Configure::read('debug') || $request->getUri()->getHost() === '127.0.0.1'), lalu"
        : "Izinkan juga alamat 127.0.0.1 di berkas itu, lalu";
      warnings.push(warn("cakephp-host", `Pemeriksaan kesehatan memakai alamat 127.0.0.1, sedangkan ${CAKE_HOSTS} hanya menerima alamat di APP_FULL_BASE_URL. ${how} isi APP_FULL_BASE_URL dengan alamat aplikasi, misalnya https://example.com.`));
    }
  }
  if (r.lines(index).some((line) => /\$_SERVER\[(["'])CI_ENV\1\]\s{0,9}(?::|\?\?)\s{0,9}(["'])development\2/.test(line))) {
    warnings.push(warn("codeigniter-env", "CodeIgniter memakai mode pengembangan jika CI_ENV tidak diisi, sehingga pengunjung dapat melihat rincian galat. Isi CI_ENV=production di langkah variabel."));
  }
  return warnings;
}

const VERSION_ADVICE = ["php-version-unknown", "php-limited", "composer-lock"];

/** @param {Repo} r @returns {Guess | null} */
export function phpApp(r) {
  const composer = parseObject(r.text("composer.json"));
  const require = strings(own(composer, "require"));
  const root = phpRoot(r.files);
  const laravel = "laravel/framework" in require;
  if (root === null && !laravel) return null;
  const php = pickPhp(r, r.now);
  const symfony = composer !== null && "symfony/framework-bundle" in require && root === "public";
  const rules = htaccessRules(r, root ?? "public", { pathParam: !laravel && !symfony });
  php.warnings.push(...rules.warnings);
  if (root === null || laravel) return laravelApp(r, php, root);
  const wordpress = isWordPress(r);
  // Whatever its version of PHP, WordPress does not run here.
  const warnings = php.warnings.filter(({ code }) => !(wordpress && VERSION_ADVICE.includes(code)));
  if (wordpress) {
    warnings.push(warn("wordpress", "WordPress menulis ke folder kodenya sendiri, sehingga belum didukung. Gunakan layanan hosting WordPress untuk situs ini."));
  }
  const base = composer ? ["composer.json", "vendor"] : [];
  if (symfony) return symfonyApp(r, php, require);
  // One request for CI_ENV is enough, unless .htaccess has the value that must not come along.
  const development = [HTACCESS, join(root, HTACCESS)].some((path) => r.lines(path).some((line) => /\bCI_ENV["']?[\s=]{1,9}["']?development\b/i.test(line)));
  const asked = !development && rules.warnings.some(({ text }) => /\bCI_ENV\b/.test(text));
  warnings.push(...starterNotes(r, require, join(root === "." ? "" : root, "index.php")).filter(({ code }) => !(asked && code === "codeigniter-env")));
  const install = composer ? composerInstall(r) : null;
  const all = shipped(r, base, { skip: ["package.json"], site: !composer, open: root === "." });
  return {
    language: "php",
    framework: null,
    reason: composer ? "PHP, dari composer.json" : `PHP, dari ${root === "." ? "" : `${root}/`}index.php`,
    built: [],
    manifest: {
      type: "php",
      php: php.version,
      ...(install ? { build: install.build } : {}),
      package: all.list,
      root,
      ...(rules.pathParam ? { path_param: rules.pathParam } : {}),
      health: "/",
      // Also when the repository does not have these folders; CakePHP makes what it needs in them.
      ...("cakephp/cakephp" in require ? { shared: ["logs", "tmp"] } : {}),
      memory: "300M",
    },
    warnings: [...warnings, ...(install?.warnings ?? []), ...all.warnings],
  };
}

/**
 * Symfony compiles its container into var/cache for one environment, so the build already runs as "prod" and the result
 * is shipped read-only. A shared var/ would keep the container of an older release. The whole var/ is shipped: from
 * Symfony 8.2 AssetMapper keeps its list of files in var/assets, and without it every page fails.
 * @param {Repo} r
 * @param {{ version: string, warnings: Warning[] }} php
 * @param {Record<string, string>} require
 * @returns {Guess}
 */
function symfonyApp(r, php, require) {
  // `composer dump-env` comes with Flex; it bakes APP_ENV=prod into .env.local.php.
  const flex = "symfony/flex" in require;
  const frontend = r.scripts.build ? { node: nodeVersion(r), pm: packageManager(r) } : null;
  const hasConsole = r.files.has("bin/console");
  const install = composerInstall(r);
  const assetMapper = hasConsole && "symfony/asset-mapper" in require;
  const env = flex ? [".env.local.php"] : r.files.has(".env") ? [".env"] : [];
  const all = shipped(r, ["composer.json", "vendor", ...(hasConsole ? ["var"] : []), ...env], { skip: ["var", "package.json"] });
  return {
    language: "php",
    framework: null,
    reason: "Symfony, dari composer.json",
    // assets:install and asset-map:compile write to the public folder.
    built: ["var", "public/bundles", "public/assets", "public/build", ...(frontend ? namedOutputs(r) : [])],
    manifest: {
      type: "php",
      php: php.version,
      ...(frontend ? { node: frontend.node.version } : {}),
      build: [
        "export APP_ENV=prod",
        install.build,
        ...(flex ? ["composer dump-env prod"] : []),
        ...(frontend ? [frontend.pm.install, `${frontend.pm.run} build`] : []),
        // In prod, AssetMapper only serves compiled assets. Sass builds itself then; Tailwind has to be built before.
        ...(assetMapper && "symfonycasts/tailwind-bundle" in require ? ["php bin/console tailwind:build --minify"] : []),
        ...(assetMapper ? ["php bin/console asset-map:compile"] : []),
        ...(hasConsole ? ["php bin/console cache:warmup"] : []),
        // Not needed in a release, and a file in them would keep the person from sharing these folders.
        ...(hasConsole ? ["rm -rf var/log var/share"] : []),
        // Sass and Tailwind for AssetMapper download their program into var, up to 100 MB; only its result is needed.
        ...(assetMapper ? ["find var -type f -perm /111 -delete"] : []),
      ].join(" && "),
      package: all.list,
      root: "public",
      health: "/",
      memory: "300M",
    },
    warnings: [
      ...php.warnings,
      ...install.warnings,
      ...(frontend ? [...frontend.node.warnings, ...frontend.pm.warnings] : []),
      warn("symfony-env", `Isi ${flex ? "" : "APP_ENV=prod dan "}APP_SECRET di langkah variabel.`),
      warn("symfony-var", "Folder var tidak dapat ditulis saat aplikasi berjalan. Simpan unggahan dan basis data SQLite di folder data yang didaftarkan sebagai folder bersama."),
      ...all.warnings,
    ],
  };
}

/** What the example of the variables gives one of them; null or "" = nothing. @param {Repo} r @param {string} name */
function exampleOf(r, name) {
  const example = envExample(r);
  return example === undefined ? null : find(r.lines(example), new RegExp(`^\\s{0,9}(?:export\\s{1,9})?${name}\\s{0,9}=\\s{0,9}["']?([\\w,-]*)`));
}

/**
 * Do errors go to storage/logs, as Laravel does unless told otherwise? Only the log of the service is shown in the panel.
 * @param {Repo} r
 */
function logsToFile(r) {
  const channel = exampleOf(r, "LOG_CHANNEL") || "stack";
  const channels = channel === "stack" ? (exampleOf(r, "LOG_STACK") || "single").split(",") : [channel];
  return channels.every((name) => ["single", "daily", "monthly"].includes(name));
}

/** @param {Repo} r @param {ReturnType<typeof pickPhp>} php @param {string | null} root null = no index.php anywhere @returns {Guess} */
function laravelApp(r, php, root) {
  const frontend = r.scripts.build ? { node: nodeVersion(r), pm: packageManager(r) } : null;
  const install = composerInstall(r);
  // Artisan reads composer.json, also in an open root.
  const open = root === ".";
  const all = shipped(r, open ? ["composer.json"] : [], { skip: ["storage", "vendor", "package.json"], open });
  // The /up route exists from Laravel 11, and only when bootstrap/app.php asks for it.
  const up = (php.laravel ?? 11) >= 11 && r.lines(LARAVEL_BOOTSTRAP).some((l) => /\bhealth\s*:\s*["']\/up["']/.test(l));
  const files = all.list.filter((name) => !/\.config\.[cm]?[jt]s$/.test(name)).slice(0, MAX_PACKAGE - 1);
  return {
    language: "php",
    framework: "laravel",
    reason: "Laravel, dari composer.json",
    built: ["bootstrap", "public/build", ...(frontend ? namedOutputs(r) : [])],
    manifest: {
      type: "php",
      php: php.version,
      ...(frontend ? { node: frontend.node.version } : {}),
      // Composer first: Tailwind reads framework views from vendor.
      build: [install.build, ...(frontend ? [frontend.pm.install, `${frontend.pm.run} build`] : [])].join(" && "),
      package: [...files, "vendor"],
      root: root ?? "public",
      health: up ? "/up" : "/",
      shared: ["storage"],
      memory: "300M",
      required_env: ["APP_KEY"],
    },
    warnings: [
      ...php.warnings,
      ...install.warnings,
      ...(frontend ? [...frontend.node.warnings, ...frontend.pm.warnings] : []),
      ...(root === null
        ? [warn("entry-missing", "index.php tidak ditemukan di folder public maupun di folder utama, sehingga aplikasi tidak dapat dijalankan. Tambahkan berkas itu ke repositori.")]
        : []),
      warn("laravel-key", "Laravel memerlukan APP_KEY di langkah variabel. Jika aplikasi sudah memiliki data, isi dengan nilai APP_KEY yang dipakai sekarang. Untuk aplikasi baru, buat nilainya dengan php artisan key:generate --show."),
      // Laravel uses SQLite unless told otherwise.
      ...(/sqlite/i.test(exampleOf(r, "DB_CONNECTION") || "sqlite")
        ? [warn("laravel-database", "Berkas SQLite di folder database tidak dapat ditulis di server. Isi DB_DATABASE dengan storage/app/database.sqlite, atau gunakan MySQL atau PostgreSQL.")]
        : []),
      ...(logsToFile(r)
        ? [warn("laravel-log", "Laravel mencatat galat di storage/logs/laravel.log, sehingga tab Log di panel tetap kosong saat sebuah halaman gagal. Isi LOG_CHANNEL=stderr di langkah variabel.")]
        : []),
      warn("laravel-migration", "Migrasi tidak dijalankan otomatis. Untuk menjalankannya pada setiap deployment, isi perintah rilis dengan php artisan migrate --force."),
      ...all.warnings,
    ],
  };
}
