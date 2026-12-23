// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filesToRead } from "../lib/detect.js";
import { codes, composer, json, laravelRepo, lock, locked, parsed, php, PHP_CATALOG, run, text, UP } from "./detect-helpers.js";

describe("PHP starters whose front page needs something first", () => {
  const YII_INDEX = "<?php\n\n// comment out the following two lines when deployed to production\ndefined('YII_DEBUG') or define('YII_DEBUG', true);\ndefined('YII_ENV') or define('YII_ENV', 'dev');\n\nrequire __DIR__ . '/../vendor/autoload.php';\n";
  const YII_CONFIG = "<?php\n$config = [\n    'components' => [\n        'request' => [\n            'cookieValidationKey' => '',\n        ],\n    ],\n];\n";
  const yii = (/** @type {string} */ index, /** @type {Record<string, string | number>} */ more = {}) =>
    php({ "composer.json": json({ require: { "yiisoft/yii2": "~2.0.54" }, "require-dev": { "yiisoft/yii2-debug": "~2.1.0" } }), "composer.lock": lock([]), "web/index.php": index, ...more });

  it("CakePHP: debug mode off, and the salt the app already has or a new one", () => {
    const cake = (/** @type {Record<string, string | number>} */ more = {}) =>
      php({ "composer.json": composer({ "cakephp/cakephp": "5.3.*" }), "config/bootstrap.php": 1, "webroot/index.php": 1, ...more });
    const r = cake();
    assert.match(text(r, "cakephp-env"), /DEBUG=false.*Jika aplikasi sudah memiliki data, isi SECURITY_SALT dengan nilai yang dipakai sekarang \(Security\.salt di config\/app_local\.php atau config\/app\.php\)\. Untuk aplikasi baru, isi dengan teks acak minimal 32 karakter\./);
    assert.doesNotMatch(text(r, "cakephp-env"), /dua variabel/);
    assert.deepEqual(codes(r).filter((code) => code.startsWith("cakephp")), ["cakephp-env"]);
    parsed(r);
    // What happens without it depends on where the salt comes from.
    const salt = (/** @type {string} */ value) => `<?php\nreturn [\n    'Security' => [\n        'salt' => ${value},\n    ],\n];\n`;
    const [none, real, placeholder] = [salt("env('SECURITY_SALT')"), salt("env('SECURITY_SALT', 'a1b2c3')"), salt("env('SECURITY_SALT', '__SALT__')")];
    const example = { "composer.lock": lock([]), "config/app_local.example.php": placeholder };
    for (const [files, effect] of /** @type {[Record<string, string | number>, RegExp | null][]} */ ([
      [{ "config/app.php": none }, /gagal dijalankan/],
      [{ "config/app.php": none, ...example }, /setiap build/],
      [{ "config/app.php": real, ...example }, /setiap build/],
      [{ "config/app.php": none, "config/app_local.php": placeholder, "composer.lock": lock([]) }, /setiap build/],
      [{ "config/app.default.php": placeholder, "composer.lock": lock([]) }, /setiap build/],
      // Composer runs another script without composer.lock, so nothing makes one.
      [{ "config/app.php": none, "config/app_local.example.php": placeholder }, /gagal dijalankan/],
      [{ "config/app.php": real }, null],
      [{ "config/app.php": salt("'a1b2c3'") }, null],
      [{ "config/app.php": none, ...example, "config/app_local.php": real }, null],
      [{ "config/app.php": salt("''") }, /gagal dijalankan/],
      [{ "config/app.php": salt("env('SECURITY_SALT'), // 'salt' => 'a1b2c3'") }, /gagal dijalankan/],
      [{ "config/app.php": salt("env('SECURITY_SALT', null)") }, /gagal dijalankan/],
      // From somewhere else, or nobody knows from where.
      [{ "config/app.php": salt("env('APP_SALT')") }, null],
      [{ "config/app.php": salt("getenv('APP_SALT') ?: ''") }, null],
      [{ "config/app.php": salt("env('SECURITY_SALT', env('APP_SALT'))") }, null],
      [{ "config/app.php": none, "config/app_local.php": salt("env('APP_SALT')") }, null],
      [{ "config/app.php": 300 * 1024 }, null],
      [{ "config/app.php": 300 * 1024, "config/app_local.php": none }, null],
      [{ "config/app.php": "<?php\nreturn [];\n" }, null],
      [{}, null],
    ])) {
      const found = text(cake(files), "cakephp-env");
      if (effect === null) assert.doesNotMatch(found, /Tanpa SECURITY_SALT/, JSON.stringify(files));
      else assert.match(found, new RegExp(`Tanpa SECURITY_SALT.*${effect.source}`), JSON.stringify(files));
      assert.equal(/gagal dijalankan/.test(found) && /setiap build/.test(found), false);
    }
    // CakePHP 2 is configured in app/Config and reads no variables.
    const two = php({ "composer.json": composer({ "cakephp/cakephp": "2.10.*" }), "index.php": 1, "app/Config/bootstrap.php": 1 });
    assert.equal(codes(two).includes("cakephp-env"), false);
  });

  it("CakePHP: the front page of the starter answers 404 without debug mode", () => {
    const home = "<?php\nif (!Configure::read('debug')) :\n    throw new NotFoundException(\n        'Please replace templates/Pages/home.php with your own version or re-enable debug mode.'\n    );\nendif;\n?>\n<h1>CakePHP</h1>\n";
    const cake = (/** @type {string} */ page) => php({ "composer.json": composer({ "cakephp/cakephp": "5.3.*" }), "config/bootstrap.php": 1, "webroot/index.php": 1, "templates/Pages/home.php": page });
    assert.match(text(cake(home), "cakephp-home"), /^Jika alamat \/ masih memakai halaman depan bawaan CakePHP \(templates\/Pages\/home\.php\), .*404.*config\/routes\.php/);
    assert.equal(codes(cake("<h1>Toko</h1>\n")).includes("cakephp-home"), false);
  });

  it("CakePHP: the health check asks for 127.0.0.1, which the starter's own middleware refuses", () => {
    const file = "src/Middleware/HostHeaderMiddleware.php";
    const middleware = (/** @type {string} */ condition) => `<?php\nclass HostHeaderMiddleware\n{\n        if (${condition}) {\n            return $handler->handle($request);\n        }\n}\n`;
    const cake = (/** @type {Record<string, string | number>} */ more) => php({ "composer.json": composer({ "cakephp/cakephp": "5.3.*" }), "config/bootstrap.php": 1, "webroot/index.php": 1, ...more });
    const before = text(cake({ [file]: middleware("Configure::read('debug')") }), "cakephp-host");
    assert.match(before, /127\.0\.0\.1.*APP_FULL_BASE_URL/);
    // What the note says is what makes it go away.
    const [, condition = ""] = /dengan if \((.+)\), lalu/.exec(before) ?? [];
    assert.match(condition, /getHost\(\) === '127\.0\.0\.1'$/);
    assert.equal(codes(cake({ [file]: middleware(condition) })).includes("cakephp-host"), false);
    // Another way of writing it: no replacement of a line that is not there.
    for (const other of [middleware("$this->debug"), middleware("Configure::read('debug')").replace("$request", "$req"), "a".repeat(9)]) {
      const general = text(cake({ [file]: other }), "cakephp-host");
      assert.match(general, /127\.0\.0\.1.*APP_FULL_BASE_URL/);
      assert.doesNotMatch(general, /Configure::read/);
    }
    assert.equal(codes(cake({})).includes("cakephp-host"), false);
  });

  it("Yii: index.php that switches development mode on", () => {
    const r = yii(YII_INDEX);
    assert.match(text(r, "yii-dev-mode"), /web\/index\.php.*yii2-debug.*define\('YII_DEBUG', getenv\('YII_DEBUG'\) === 'true'\) dan define\('YII_ENV', getenv\('YII_ENV'\) \?: 'prod'\)\. Di komputer sendiri, isi variabel YII_DEBUG=true dan YII_ENV=dev/);
    parsed(r);
    // What the note says is what makes it go away.
    const [debug = "", env = ""] = text(r, "yii-dev-mode").match(/define\(.+?\)(?= dan |\. )/g) ?? [];
    assert.match(env, /YII_ENV/);
    assert.equal(codes(yii(YII_INDEX.replace("define('YII_DEBUG', true)", debug).replace("define('YII_ENV', 'dev')", env))).includes("yii-dev-mode"), false);
    const only = (/** @type {string} */ lines) => text(yii(`<?php\n${lines}\n`), "yii-dev-mode");
    assert.match(only('define("YII_ENV" , "dev");'), /yii2-debug.*define\('YII_ENV', getenv\('YII_ENV'\) \?: 'prod'\).*isi variabel YII_ENV=dev\./);
    assert.doesNotMatch(only("define('YII_ENV', 'dev');"), /YII_DEBUG/);
    // Nothing is missing then, but visitors see the details of every error.
    assert.match(only("defined('YII_DEBUG') || define('YII_DEBUG', TRUE);"), /Pengunjung.*define\('YII_DEBUG', getenv\('YII_DEBUG'\) === 'true'\)/);
    assert.doesNotMatch(only("defined('YII_DEBUG') || define('YII_DEBUG', TRUE);"), /yii2-debug|YII_ENV/);
    // Yii 1 has the same line, and no composer.json.
    assert.match(text(php({ "index.php": "<?php\ndefined('YII_DEBUG') or define('YII_DEBUG',true);\n" }), "yii-dev-mode"), /index\.php/);
    // Debug as a production package is there.
    const kept = php({ "composer.json": composer({ "yiisoft/yii2": "*", "yiisoft/yii2-debug": "*" }), "web/index.php": YII_INDEX });
    assert.doesNotMatch(text(kept, "yii-dev-mode"), /tidak dipasang/);
    // Without composer.json the libraries come from the repository.
    assert.doesNotMatch(text(php({ "web/index.php": YII_INDEX, "vendor/autoload.php": 1 }), "yii-dev-mode"), /tidak dipasang/);
  });

  it("Yii: production mode, comments, and conditions are left alone", () => {
    for (const lines of [
      "defined('YII_DEBUG') or define('YII_DEBUG', false);\ndefined('YII_ENV') or define('YII_ENV', 'prod');",
      "// defined('YII_DEBUG') or define('YII_DEBUG', true);\n# define('YII_ENV', 'dev');\n/* define('YII_ENV', 'dev'); */",
      "define('YII_DEBUG', getenv('YII_DEBUG') === 'true');\ndefine('YII_ENV', getenv('YII_ENV') ?: 'dev');",
      "if ($_SERVER['SERVER_NAME'] === 'localhost') {\n    define('YII_DEBUG', true);\n    define('YII_ENV', 'dev');\n}",
      "if (getenv('LOCAL')) define('YII_DEBUG', true);",
      "$help = \"define('YII_DEBUG', true);\";",
    ]) {
      assert.equal(codes(yii(`<?php\n${lines}\n`)).includes("yii-dev-mode"), false, lines);
    }
  });

  it("Yii: an empty cookieValidationKey, which only composer install with a composer.lock fills in", () => {
    const locked = text(yii(YII_INDEX, { "config/web.php": YII_CONFIG }), "yii-cookie-key");
    assert.match(locked, /config\/web\.php.*setiap build.*getenv\('COOKIE_VALIDATION_KEY'\)/);
    const unlocked = text(php({ "composer.json": composer({ "yiisoft/yii2": "*" }), "web/index.php": 1, "config/web.php": YII_CONFIG }), "yii-cookie-key");
    assert.match(unlocked, /galat.*getenv\('COOKIE_VALIDATION_KEY'\)/);
    for (const value of ["'abc'", "getenv('COOKIE_VALIDATION_KEY')", "'abc', // 'cookieValidationKey' => ''"]) {
      const r = yii(YII_INDEX, { "config/web.php": YII_CONFIG.replace("''", value) });
      assert.equal(codes(r).includes("yii-cookie-key"), false, value);
    }
  });

  it("CodeIgniter 3: development is the default of index.php", () => {
    const ci = (/** @type {string} */ line) => php({ "application/config/config.php": 1, "index.php": `<?php\n${line}\n` });
    assert.match(text(ci("\tdefine('ENVIRONMENT', isset($_SERVER['CI_ENV']) ? $_SERVER['CI_ENV'] : 'development');"), "codeigniter-env"), /CI_ENV=production/);
    assert.match(text(ci("define('ENVIRONMENT', $_SERVER[\"CI_ENV\"] ?? \"development\");"), "codeigniter-env"), /CI_ENV=production/);
    for (const line of ["define('ENVIRONMENT', $_ENV['CI_ENV'] ?? $_SERVER['CI_ENV'] ?? 'production');", "// isset($_SERVER['CI_ENV']) ? $_SERVER['CI_ENV'] : 'development'"]) {
      assert.equal(codes(ci(line)).includes("codeigniter-env"), false, line);
    }
  });

  it("CodeIgniter 3: CI_ENV is asked for once", () => {
    const index = "<?php\ndefine('ENVIRONMENT', isset($_SERVER['CI_ENV']) ? $_SERVER['CI_ENV'] : 'development');\n";
    const both = php({ "index.php": index, ".htaccess": "SetEnv CI_ENV production\n" });
    assert.match(text(both, "php-htaccess"), /Isi CI_ENV di langkah variabel/);
    assert.equal(codes(both).includes("codeigniter-env"), false);
    // The value there is the one that must not come along.
    for (const rule of ["SetEnv CI_ENV development", 'SetEnv "CI_ENV" "development"', "SetEnvIf Host . CI_ENV=development"]) {
      const wrong = php({ "index.php": index, ".htaccess": `${rule}\n` });
      assert.match(text(wrong, "codeigniter-env"), /CI_ENV=production/, rule);
    }
    assert.equal(codes(php({ "index.php": index, ".htaccess": "# SetEnv CI_ENV development\nSetEnv CI_ENV production\n" })).includes("codeigniter-env"), false);
    const below = php({ "public/index.php": index, "public/.htaccess": "SetEnv CI_ENV development\n" });
    assert.match(text(below, "codeigniter-env"), /CI_ENV=production/);
    const other = php({ "index.php": index, ".htaccess": "SetEnv MODE production\n" });
    assert.deepEqual(["php-htaccess", "codeigniter-env"].map((code) => codes(other).includes(code)), [true, true]);
  });

  it("composer scripts that touch a package the server does not get are not run", () => {
    /** @param {object} scripts @param {object} [extra] composer.json @param {object[]} [packages] composer.lock */
    const build = (scripts, extra = {}, packages) => {
      const r = php({ "composer.json": json({ require: { php: ">=5.4" }, "require-dev": { "mikey179/vfsstream": "1.6.*", "a/tool": "*" }, scripts, ...extra }), "index.php": 1, ...(packages ? { "composer.lock": lock(packages) } : {}) });
      assert.ok(r.manifest.build.startsWith("composer install --no-dev --optimize-autoloader --no-interaction"));
      return [r.manifest.build.endsWith(" --no-scripts"), codes(r).includes("composer-scripts")];
    };
    const sed = "sed -i s/a/b/ vendor/mikey179/vfsstream/src/vfsStream.php";
    const [skipped, noted, plain] = [[true, false], [false, true], [false, false]];
    // CodeIgniter 3.
    assert.deepEqual(build({ "post-install-cmd": [sed], "post-update-cmd": [sed] }), skipped);
    assert.deepEqual(build({ "post-install-cmd": [sed], "post-update-cmd": [sed] }, {}, []), skipped);
    assert.deepEqual(build({ "post-update-cmd": sed }), skipped);
    // Composer runs post-update-cmd without composer.lock, and post-install-cmd with it.
    assert.deepEqual(build({ "post-install-cmd": sed }), plain);
    assert.deepEqual(build({ "post-install-cmd": sed }, {}, []), skipped);
    assert.deepEqual(build({ "post-update-cmd": sed }, {}, []), plain);
    // Other scripts would be lost too.
    assert.deepEqual(build({ "post-update-cmd": [sed, "@php artisan package:discover"] }), noted);
    assert.deepEqual(build({ "post-update-cmd": ["App\\Installer::run", sed] }), noted);
    const hooks = ["install", "update", "uninstall"].flatMap((what) => [`pre-package-${what}`, `post-package-${what}`]);
    for (const event of ["pre-install-cmd", "pre-update-cmd", "pre-autoload-dump", "post-autoload-dump", ...hooks]) {
      assert.deepEqual(build({ "post-update-cmd": sed, [event]: "php a.php" }), noted, event);
      assert.deepEqual(build({ "post-update-cmd": sed, [event]: [] }), skipped, event);
    }
    // A line that does nothing when the package is not there.
    for (const line of [`test ! -d vendor/mikey179/vfsstream || ${sed}`, `if [ -d vendor/mikey179/vfsstream ]; then ${sed}; fi`, "@php -r \"file_exists('vendor/a/tool/x') && unlink('vendor/a/tool/x');\"", "rm -rf vendor/a/tool/docs"]) {
      assert.deepEqual(build({ "post-update-cmd": line }), plain, line);
      assert.deepEqual(build({ "post-update-cmd": [line, sed] }), skipped, line);
    }
    // Not part of the build, a package the server does get, another package with a longer name, or nothing to look at.
    assert.deepEqual(build({ test: [sed] }), plain);
    assert.deepEqual(build({ "post-update-cmd": [sed] }, { require: { "mikey179/vfsstream": "1.6.*" } }), plain);
    assert.deepEqual(build({ "post-install-cmd": [sed] }, {}, [locked("mikey179/vfsstream")]), plain);
    assert.deepEqual(build({ "post-update-cmd": ["cat vendor/mikey179/vfsstream-extra/a"] }), plain);
    for (const odd of [null, 1, [null, 1, {}], { a: 1 }]) assert.deepEqual(build({ "post-update-cmd": odd }), plain);
  });

  it("a composer script that will fail is named, in every kind of PHP project", () => {
    const line = "@php vendor/a/tool/run.php\n--now";
    const of = (/** @type {string} */ framework, script = line) =>
      php({ "composer.json": json({ require: { [framework]: "*" }, "require-dev": { "a/tool": "*" }, scripts: { "post-autoload-dump": "x", "post-update-cmd": ["y", script] } }), "bootstrap/app.php": UP, "bin/console": 1, "public/index.php": 1 });
    for (const framework of ["slim/slim", "laravel/framework", "symfony/framework-bundle"]) {
      const r = of(framework);
      assert.match(text(r, "composer-scripts"), /post-update-cmd.*a\/tool.*"@php vendor\/a\/tool\/run\.php --now"\. Hapus.*folder vendor\/a\/tool ada\.$/, framework);
      assert.doesNotMatch(r.manifest.build, /--no-scripts/);
      parsed(r);
    }
    assert.match(text(of("slim/slim", "cp vendor/a/tool/x ."), "composer-scripts"), /, misalnya dengan awalan test ! -d vendor\/a\/tool \|\|\.$/);
    assert.ok(text(of("slim/slim", `cp vendor/a/tool/x ${"a".repeat(5_000)}`), "composer-scripts").length < 600);
    // Whole characters only, and none that turn the text around or cannot be seen.
    const odd = text(of("slim/slim", `cp vendor/a/tool/x \u202Etxt\u2066.\u200Bsh \ud83d ${"\u{1F600}".repeat(200)}`), "composer-scripts");
    assert.match(odd, /"cp vendor\/a\/tool\/x txt \. sh \u{1F600}{20,}…"/u);
    assert.ok(odd.isWellFormed());
    assert.doesNotMatch(odd, /\p{C}/u);
  });

  it("no composer.lock: the libraries cannot be checked against the proposed PHP", () => {
    const missing = (/** @type {Record<string, string>} */ require, /** @type {Record<string, string | number>} */ more = {}) =>
      php({ "composer.json": composer(require), "public/index.php": 1, ...more });
    assert.match(text(missing({ "codeigniter4/framework": "^4.7" }), "composer-lock"), /composer\.lock.*Karena itu diusulkan PHP 8\.5, bukan PHP 8\.6\..*composer update/);
    assert.match(text(php(laravelRepo("^12.0")), "composer-lock"), /diusulkan PHP 8\.4, bukan PHP 8\.5\./);
    // The only one that is accepted, or none: there is no other version to explain.
    for (const range of ["~8.3.0", ">=8.6", "^7.4"]) {
      const only = missing({ php: range, "slim/slim": "4.*" });
      assert.match(text(only, "composer-lock"), new RegExp(`kecocokannya dengan PHP ${only.manifest.php} tidak dapat diperiksa\\. Jalankan`), range);
    }
    // A code of its own: package.json can lack a lock file as well, and the panel shows one note per code.
    const both = codes(php({ ...laravelRepo("^12.0"), "package.json": json({ scripts: { build: "vite build" }, devDependencies: { vite: "8" } }) }));
    assert.deepEqual([both.includes("composer-lock"), both.includes("lockfile-missing"), new Set(both).size], [true, true, both.length]);
    assert.match(text(missing({ "symfony/framework-bundle": "8.0.*" }), "composer-lock"), /composer\.lock/);
    // A lower version is always explained, also when only development needs libraries.
    const dev = php({ "composer.json": json({ "require-dev": { "phpunit/phpunit": "*" } }), "public/index.php": 1 });
    assert.match(text(dev, "composer-lock"), /diusulkan PHP 8\.5, bukan PHP 8\.6\./);
    for (const none of [{}, { php: "^8.2", "ext-intl": "*", "lib-curl": "*", "composer-runtime-api": "^2" }]) {
      assert.equal(codes(missing(/** @type {Record<string, string>} */ (none))).includes("composer-lock"), false);
    }
  });

  it("the files these notes need are asked for, also with rules in many folders", () => {
    const files = ["web/index.php", "config/web.php", "templates/Pages/home.php", "src/Middleware/HostHeaderMiddleware.php", "config/bootstrap.php", "config/app.php", "config/app_local.php"];
    const tree = ["composer.json", "composer.lock", "package.json", ...files, ...Array.from({ length: 40 }, (_, i) => `web/x${i}/.htaccess`)].map((path) => ({ path, size: 100 }));
    const wanted = filesToRead(tree);
    for (const path of files) assert.equal(wanted.includes(path), path !== "config/bootstrap.php", path);
    assert.ok(wanted.length <= 20);
    // config/app.php is also a file of Laravel, where nothing is looked up in it.
    assert.equal(filesToRead(tree.filter(({ path }) => path !== "config/bootstrap.php")).includes("config/app.php"), false);
    // Only of a project with composer.json: elsewhere such a file is something else.
    assert.equal(filesToRead(tree.filter(({ path }) => path !== "composer.json")).includes("config/web.php"), false);
  });

  it("hostile index.php and composer.json finish quickly", () => {
    const n = 250_000;
    for (const index of [`<?php\n${";".repeat(n)}`, `<?php\n;${" ".repeat(n)}`, `<?php\n${"defined('YII_DEBUG') or ".repeat(n / 24)}`, `<?php\n${"define( 'YII_DEBUG' ,".repeat(n / 21)}`, `<?php\n${"$_SERVER['CI_ENV'] ? ".repeat(n / 21)}`, `<?php\n${"{define('YII_DEBUG', true);".repeat(n / 27)}`]) {
      const start = performance.now();
      php({ "composer.json": composer({ "yiisoft/yii2": "*", "cakephp/cakephp": "5" }), "web/index.php": index, "config/web.php": index, "config/bootstrap.php": 1, "templates/Pages/home.php": index, "src/Middleware/HostHeaderMiddleware.php": index });
      assert.ok(performance.now() - start < 2_000, index.slice(6, 40));
    }
    const dev = Object.fromEntries(Array.from({ length: 6_000 }, (_, i) => [`a/p${i}`, "*"]));
    const start = performance.now();
    php({ "composer.json": json({ "require-dev": dev, scripts: { "post-install-cmd": Array.from({ length: 2_000 }, () => "vendor/a/b vendor/".repeat(3)) } }), "index.php": 1 });
    assert.ok(performance.now() - start < 2_000);
  });
});

describe("Laravel health and support", () => {
  it("/up only when bootstrap/app.php has that route, from Laravel 11", () => {
    assert.equal(php(laravelRepo("^12.0")).manifest.health, "/up");
    assert.equal(php(laravelRepo("^11.0", undefined, '->withRouting(health: "/up")\n')).manifest.health, "/up");
    for (const bootstrap of ["->withRouting()\n", "        // health: '/up',\n", "->withRouting(health: '/status')\n"]) {
      assert.equal(php(laravelRepo("^12.0", undefined, bootstrap)).manifest.health, "/", bootstrap);
    }
    assert.equal(php(laravelRepo("^10.0")).manifest.health, "/");
  });

  it("laravel-eol gives the date security support ended", () => {
    assert.match(text(php(laravelRepo("^10.0")), "laravel-eol"), /Laravel 10.*4 Februari 2025/);
    assert.match(text(php(laravelRepo("^11.0")), "laravel-eol"), /Laravel 11.*12 Maret 2026/);
    assert.equal(codes(php(laravelRepo("^11.0"), "2026-03-12")).includes("laravel-eol"), false);
    assert.equal(codes(php(laravelRepo("^11.0"), "2026-03-13")).includes("laravel-eol"), true);
    assert.equal(codes(php(laravelRepo("^12.0"), "2027-02-24")).includes("laravel-eol"), false);
    assert.match(text(php(laravelRepo("^12.0"), "2027-02-25"), "laravel-eol"), /Laravel 12.*24 Februari 2027/);
    assert.equal(codes(php(laravelRepo("^13.0"))).includes("laravel-eol"), false);
  });

  it("the note about SQLite, unless the example of the variables names another database", () => {
    const noted = (/** @type {string | null} */ example) =>
      codes(php({ ...laravelRepo("^12.0"), ...(example === null ? {} : { ".env.example": example }) })).includes("laravel-database");
    for (const example of [null, "APP_NAME=Toko\n", "DB_CONNECTION=sqlite\n# DB_HOST=127.0.0.1\n", "DB_CONNECTION=\n", "# DB_CONNECTION=mysql\n", "DB_CONNECTION=${DB}\n", "MY_DB_CONNECTION=mysql\n"]) {
      assert.equal(noted(example), true, String(example));
    }
    for (const example of ["DB_CONNECTION=mysql\n", 'APP_NAME=Toko\nDB_CONNECTION="pgsql"\n', "export DB_CONNECTION = mariadb\n"]) {
      assert.equal(noted(example), false, example);
    }
  });

  it("without a given clock today's date is used", () => {
    assert.ok(codes(run(laravelRepo("^10.0"), PHP_CATALOG)).includes("laravel-eol"));
  });
});
