// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detect, filesToRead } from "../lib/detect.js";
import { PHP_MODULES } from "../lib/detect-php-version.js";
import { PHP_EXTENSIONS } from "../lib/php.js";
import { CATALOG, codes, json, laravelRepo, lock, locked, parsed, php, PHP_CATALOG, phpRepo, run, text, UP, UP_TO_84 } from "./detect-helpers.js";

describe("PHP version", () => {
  it("Laravel follows its support table, with or without composer.lock", () => {
    // Without composer.lock: the second newest of the versions this Laravel supports.
    for (const [major, version, careful] of [["10", "8.3", "8.3"], ["11", "8.4", "8.3"], ["12", "8.5", "8.4"], ["13", "8.6", "8.5"]]) {
      for (const [packages, wanted] of /** @type {[object[] | undefined, string | undefined][]} */ ([[[], version], [undefined, careful]])) {
        const r = php(laravelRepo(`^${major}.0`, packages));
        assert.equal(r.manifest.php, wanted, major);
        assert.equal(codes(r).includes("php-none"), false, major);
        // Named when Laravel itself rules out the newest, never because of the missing lock file.
        assert.equal(codes(r).includes("php-limited"), version !== "8.6", major);
        if (version !== "8.6") assert.ok(text(r, "php-limited").includes(`Laravel ${major}`), text(r, "php-limited"));
        parsed(r);
      }
    }
    // The note about Laravel does not explain a step that Laravel did not cause.
    assert.match(text(php(laravelRepo("^12.0")), "php-limited"), /^PHP 8\.6 yang terbaru tidak dipakai karena Laravel 12 belum mendukung PHP 8\.6\.$/);
  });

  it("the Laravel major comes from composer.lock, then from composer.json", () => {
    const at = (/** @type {string} */ version) => [locked("laravel/framework", "^8.2", {}, version)];
    assert.equal(php(laravelRepo("^11.0|^12.0", at("v11.34.2"))).manifest.php, "8.4");
    assert.equal(php(laravelRepo("^10.0|^11.0", [])).manifest.php, "8.4");
    assert.equal(php(laravelRepo("^11.0", at("dev-master"))).manifest.php, "8.4");
  });

  it("a Laravel newer than the table only follows composer", () => {
    for (const framework of ["^14.0", ">=12.0", "dev-master"]) {
      const r = php(laravelRepo(framework, []));
      assert.equal(r.manifest.php, "8.6", framework);
      assert.equal(codes(r).includes("php-limited"), false, framework);
    }
  });

  it("a locked library keeps the version below the newest, and is named", () => {
    assert.ok(UP_TO_84.length > 100);
    const r = php(phpRepo([locked("example/open", ">=8.1"), locked("example/purifier", UP_TO_84)], { php: "^8.1" }));
    assert.equal(r.manifest.php, "8.4");
    assert.match(text(r, "php-limited"), /example\/purifier belum mendukung PHP 8\.5/);
    assert.equal(codes(r).includes("php-none"), false);
    assert.equal(php(phpRepo([locked("example/money", "8.1 - 8.4")], { php: "^8.1" })).manifest.php, "8.4");
  });

  it("only the most limiting library is named", () => {
    const r = php(phpRepo([locked("example/newer", "<8.6"), locked("example/oldest", "<8.4"), locked("example/older", "<8.5")]));
    assert.equal(r.manifest.php, "8.3");
    assert.match(text(r, "php-limited"), /example\/oldest/);
    assert.doesNotMatch(text(r, "php-limited"), /older|newer/);
  });

  it("no limit at all: the newest version, or the second newest when libraries cannot be checked, and no note about a limit", () => {
    for (const [repo, version] of /** @type {[Record<string, string | number>, string][]} */ ([
      [phpRepo([locked("example/any", "*")], { php: ">=8.1" }), "8.6"],
      [phpRepo([]), "8.6"],
      // No library, so nothing that could not fit.
      [phpRepo(), "8.6"],
      [phpRepo(undefined, { php: ">=8.1", "ext-intl": "*", "lib-curl": "*" }), "8.6"],
      [phpRepo(undefined, { php: ">=8.1", "slim/slim": "4.*" }), "8.5"],
      // Without a lock file composer also chooses versions of these, although it does not install them.
      [{ "composer.json": json({ require: { php: ">=8.1" }, "require-dev": { "phpunit/phpunit": "*" } }), "public/index.php": 1 }, "8.5"],
      [{ "composer.json": json({ require: { php: ">=8.1" }, "require-dev": { "ext-xdebug": "*" } }), "public/index.php": 1 }, "8.6"],
      [{ "index.php": 1 }, "8.5"],
      [{ "index.php": 1, "composer.json": "{" }, "8.5"],
      // A lock file of nothing that composer would install.
      [{ "index.php": 1, "composer.lock": lock([]) }, "8.5"],
    ])) {
      const r = php(repo);
      assert.equal(r.manifest.php, version, JSON.stringify(repo));
      assert.deepEqual(codes(r).filter((c) => c === "php-limited" || c === "php-none"), []);
    }
  });

  it("without composer.lock: the second newest of the accepted versions, or the only one", () => {
    for (const [range, version, limited] of /** @type {[string, string, boolean][]} */ ([
      ["~8.4.0 || ~8.6.0", "8.4", false], ["<8.6", "8.4", true], ["<8.5", "8.3", true], [">=8.5", "8.5", false], [">=8.6", "8.6", false], ["~8.4.0", "8.4", true], ["~8.3.0", "8.3", true],
    ])) {
      const r = php(phpRepo(undefined, { php: range, "slim/slim": "4.*" }));
      assert.deepEqual([r.manifest.php, codes(r).includes("php-limited"), codes(r).includes("php-none")], [version, limited, false], range);
    }
    // Nothing accepted: still the closest one.
    for (const [range, version] of [["^7.4", "8.3"], [">=8.7", "8.6"]]) {
      const r = php(phpRepo(undefined, { php: range ?? "", "slim/slim": "4.*" }));
      assert.deepEqual([r.manifest.php, codes(r).includes("php-none")], [version, true], range);
    }
    // A server with one version.
    assert.equal(run({ "index.php": 1 }).manifest.php, "8.6");
  });

  it("Composer range forms from real lock files", () => {
    const forms = [
      ["^8.1", "8.6"], ["^7.4|^8.0", "8.6"], ["^7.0||^8.0", "8.6"], ["8.1 - 8.4", "8.4"], ["8.0 - 8.4", "8.4"], [">=8.1 <8.5", "8.4"],
      [">=8.1,<8.5", "8.4"], [">=8.0.2", "8.6"], [">= 7", "8.6"], ["8.*", "8.6"], ["*", "8.6"], ["~8.4.0", "8.4"], ["~8.3.0 || ~8.4.0", "8.4"],
      [UP_TO_84, "8.4"], ["dev-master", "8.6"], ["^8.4 nonsense", "8.6"],
      [">8", "8.6"], [">8.3", "8.6"], [">8.6", "8.6"], ["<=8.4", "8.3"], [">=7.1 <=8.4", "8.3"], ["<8.5-dev", "8.4"],
      ["<8.5.0-dev", "8.4"], ["<8.5.0-alpha", "8.4"], ["<>8.3.1", "8.6"], ["8.3 - 8.4", "8.4"], [">=8.0 <=8.4.99", "8.4"],
    ];
    for (const [range = "", version] of forms) {
      const r = php(phpRepo([locked("example/lib", range)]));
      assert.deepEqual([r.manifest.php, codes(r).includes("php-none")], [version, false], range);
    }
  });

  it("the lower end of Composer ranges: every server version they accept", () => {
    // A second library capping at 8.3 shows that 8.3 is accepted too.
    for (const range of [">8", ">8.3", "<=8.4", "<8.5-dev", "<8.5.0-alpha", "<>8.3.1", "!=8.3.1", "8.1 - 8.4"]) {
      const r = php(phpRepo([locked("example/lib", range), locked("example/cap", "<8.4")]));
      assert.deepEqual([r.manifest.php, codes(r).includes("php-none")], ["8.3", false], range);
    }
    const last = php(phpRepo([locked("example/lib", ">8.6")]));
    assert.deepEqual([last.manifest.php, codes(last).includes("php-none")], ["8.6", false]);
  });

  it("a Laravel older than the table gets php-none with its major, and the lowest version composer accepts", () => {
    for (const [repo, version] of /** @type {const} */ ([
      [laravelRepo("^9.0"), "8.3"],
      [laravelRepo("^9.0", [locked("laravel/framework", "^8.0.2", {}, "v9.52.0"), locked("example/new", ">=8.5")]), "8.5"],
      [laravelRepo("^9.0", [locked("example/old", "^7.4")]), "8.3"],
    ])) {
      const r = php(repo);
      assert.equal(r.manifest.php, version);
      assert.match(text(r, "php-none"), /Laravel 9/);
      assert.deepEqual(codes(r).filter((c) => c === "laravel-eol" || c === "php-limited" || c === "php-none"), ["php-none"]);
      parsed(r);
    }
    assert.match(text(php(laravelRepo("^8.0")), "php-none"), /Laravel 8/);
  });

  it("a call to a FrankenPHP function in a file that is read is named", () => {
    const r = php(laravelRepo("^12.0", undefined, `${UP}    frankenphp_finish_request();\n`));
    assert.match(text(r, "php-frankenphp"), /bootstrap\/app\.php.*frankenphp_finish_request.*PHP-FPM/);
    const direct = detect({ tree: [{ path: "public/index.php", size: 1 }], files: { "public/index.php": "<?php\n$ok = \\frankenphp_handle_request($handler);\n" }, catalog: PHP_CATALOG });
    assert.match(text(direct, "php-frankenphp"), /public\/index\.php/);
    for (const harmless of ["// frankenphp_finish_request();\n", "if (function_exists('frankenphp_finish_request')) {}\n", "my_frankenphp_x();\n"]) {
      assert.equal(codes(php(laravelRepo("^12.0", undefined, harmless))).includes("php-frankenphp"), false, harmless);
    }
  });

  it("a FrankenPHP worker loop in public/index.php or index.php is read and named", () => {
    const worker = "<?php\nwhile (frankenphp_handle_request($handler)) {}\n";
    for (const repo of [{ ...laravelRepo("^12.0"), "public/index.php": worker }, phpRepo(), { "index.php": worker }]) {
      if (!Object.values(repo).includes(worker)) repo["public/index.php"] = worker;
      const path = "public/index.php" in repo ? "public/index\\.php" : "index\\.php";
      assert.match(text(php(repo), "php-frankenphp"), new RegExp(`${path}.*frankenphp_handle_request`));
    }
  });

  it("packages-dev do not count, because the build uses --no-dev", () => {
    const r = php(phpRepo(lock([], [locked("example/dev-tool", "~8.3.0", { "ext-imagick": "*" })])));
    assert.equal(r.manifest.php, "8.6");
    assert.deepEqual(codes(r).filter((c) => c.startsWith("php-") && c !== "php-version-unknown"), []);
  });

  it("libraries that cannot meet: php-none names them and still proposes a version", () => {
    const r = php(phpRepo([locked("example/low", "~8.3.0"), locked("example/wide", "^8.0"), locked("example/high", ">=8.5")]));
    assert.match(text(r, "php-none"), /example\/low/);
    assert.match(text(r, "php-none"), /example\/high/);
    assert.doesNotMatch(text(r, "php-none"), /example\/wide/);
    assert.ok(PHP_CATALOG.php.includes(r.manifest.php));
    assert.equal(codes(r).includes("php-limited"), false);
    parsed(r);
  });

  it("a library or composer.json that no server version satisfies is named; the closest version is proposed", () => {
    const old = php(phpRepo([locked("example/old", "^7.4")], { php: ">=7.4" }));
    assert.equal(old.manifest.php, "8.3");
    assert.match(text(old, "php-none"), /example\/old/);
    const own = php(phpRepo(undefined, { php: "~8.1.0" }));
    assert.equal(own.manifest.php, "8.3");
    assert.match(text(own, "php-none"), /composer\.json/);
  });

  it("Laravel that the libraries cannot satisfy is named in php-none", () => {
    const r = php(laravelRepo("^10.0", [locked("laravel/framework", "^8.1", {}, "v10.0.0"), locked("example/new", ">=8.4")]));
    assert.match(text(r, "php-none"), /Laravel 10/);
    assert.match(text(r, "php-none"), /example\/new/);
  });

  it("a package name that is not a Composer name is not repeated", () => {
    const r = php(phpRepo([locked("<script>alert(1)</script>", "^7.4")]));
    assert.match(text(r, "php-none"), /sebuah pustaka/);
    assert.doesNotMatch(JSON.stringify(r), /script/);
  });
});

describe("composer.lock", () => {
  const big = (/** @type {number} */ bytes) => lock([locked("example/lib", "~8.4.0"), { name: "example/pad", description: "a".repeat(bytes) }]);

  it("is read up to 2 MB; other files stay at 256 KB", () => {
    assert.equal(php(phpRepo(big(400 * 1024))).manifest.php, "8.4");
    assert.equal(php(phpRepo(big(2 * 1024 * 1024), { "example/lib": "*" })).manifest.php, "8.5");
    const tree = [{ path: "composer.lock", size: 2 * 1024 * 1024 }, { path: "composer.json", size: 256 * 1024 + 1 }, { path: "package.json", size: 256 * 1024 + 1 }];
    assert.deepEqual(filesToRead(tree), ["composer.lock"]);
    assert.deepEqual(filesToRead([{ path: "composer.lock", size: 2 * 1024 * 1024 + 1 }]), []);
    const over = detect({ tree: [{ path: "index.php", size: 1 }, { path: "composer.lock", size: 3 * 1024 * 1024 }], files: { "composer.json": "{}", "composer.lock": big(2 * 1024 * 1024) }, catalog: PHP_CATALOG });
    assert.equal(over.manifest.php, "8.6");
  });

  it("index.php files are the first to be dropped, never composer.lock", () => {
    const paths = ["public/index.php", "index.php", "deploy.json", "package.json", "composer.json", "composer.lock", "bootstrap/app.php"];
    for (const base of ["next", "astro", "nuxt", "svelte", "vite"]) for (const ext of ["ts", "js", "mjs", "cjs"]) paths.push(`${base}.config.${ext}`);
    const wanted = filesToRead(paths.map((path) => ({ path, size: 1 })));
    assert.equal(wanted.length, 20);
    assert.ok(wanted.includes("composer.lock"));
    assert.deepEqual(wanted.filter((p) => p.endsWith("index.php")), []);
  });

  it("is not the file dropped when a PHP repository has more than 20", () => {
    const paths = ["deploy.json", "package.json", "composer.json", "composer.lock", ".env.example", ".nvmrc", "bootstrap/app.php", "server.js", "index.js"];
    for (const base of ["next", "astro", "nuxt", "svelte", "vite"]) for (const ext of ["ts", "js", "mjs", "cjs"]) paths.push(`${base}.config.${ext}`);
    const wanted = filesToRead(paths.map((path) => ({ path, size: 1 })));
    assert.equal(wanted.length, 20);
    assert.ok(wanted.includes("composer.lock"));
  });

  it("without a list that can be read, it is as if there was none: the second newest version, and why", () => {
    const wants = { php: "^8.1", "example/lib": "*" };
    const conflict = '{\n<<<<<<< HEAD\n  "packages": [],\n=======\n  "packages": [],\n>>>>>>> x\n  "a": 1\n}\n';
    const cases = /** @type {const} */ ([
      [conflict, /^composer\.lock masih berisi penanda konflik Git, sehingga composer install gagal/, true],
      ["{", /^composer\.lock bukan JSON yang valid, sehingga composer install gagal/, true],
      ["", /^composer\.lock bukan JSON yang valid/, true],
      [2 * 1024 * 1024 + 1, /^composer\.lock berukuran lebih dari 2 MB dan tidak dibaca, sehingga kecocokan/, false],
      [1000, /^composer\.lock tidak dapat dibaca/, false],
      ["[]", /^composer\.lock tidak memuat daftar pustaka/, false],
      ['{"packages":{}}', /^composer\.lock tidak memuat daftar pustaka/, false],
    ]);
    for (const [content, reason, fails] of cases) {
      const r = php({ ...phpRepo([], wants), "composer.lock": content });
      const code = fails ? "composer-lock-broken" : "composer-lock";
      assert.deepEqual([r.manifest.php, codes(r)], ["8.5", [code]], String(content));
      assert.match(text(r, code), reason);
      assert.match(text(r, code), /diusulkan PHP 8\.5, bukan PHP 8\.6\./);
      assert.doesNotMatch(text(r, code), /tidak memiliki/);
      // composer update reads the broken file too, so it has to go first.
      if (fails) assert.match(text(r, code), /Pulihkan .* dari Git, atau hapus berkas itu lalu jalankan composer update/);
      assert.equal(php({ ...laravelRepo("^11.0"), "composer.lock": content }).manifest.php, "8.3", String(content));
      // Nothing to check: only what stops the build is worth a word, and there is no reason for an older version.
      const none = php({ ...phpRepo([], { php: "^8.1" }), "composer.lock": content });
      assert.deepEqual([none.manifest.php, codes(none)], ["8.6", fails ? [code] : []], String(content));
      if (fails) assert.doesNotMatch(text(none, code), /kecocokan|diusulkan/);
      const only = php({ ...phpRepo([], { php: "~8.4.0", "example/lib": "*" }), "composer.lock": content });
      assert.equal(only.manifest.php, "8.4");
      assert.doesNotMatch(text(only, code), /diusulkan/);
    }
  });

  it("a server without PHP: no word about versions", () => {
    for (const files of [{}, { "composer.lock": "{" }]) {
      const { "composer.lock": _, ...bare } = phpRepo([], { "example/lib": "*" });
      const r = run({ ...bare, ...files }, { ...CATALOG, php: [] });
      assert.deepEqual([r.manifest.php, codes(r).filter((code) => code.startsWith("composer-lock"))], ["", []]);
    }
  });

  it("unexpected content in the list is ignored", () => {
    for (const content of ['{"packages":[null,1,"a",{"require":5},{"name":7,"require":{"php":7}}]}', '{"packages":[{"version":5,"name":"laravel/framework"}]}']) {
      const r = php(phpRepo(content, { php: "^8.1" }));
      assert.equal(r.manifest.php, "8.6", content);
      assert.equal(r.language, "php", content);
      assert.equal(php({ ...laravelRepo("^11.0"), "composer.lock": content }).manifest.php, "8.4", content);
    }
  });

  it("a 2 MB composer.lock with many packages finishes quickly", () => {
    const ranges = ["^8.1", "~8.3.0", ">=8.5", "^7.4", UP_TO_84, "|".repeat(300), "1 - ".repeat(75)];
    const packages = Array.from({ length: 12_000 }, (_, i) => ({ name: `example/p${i}`, require: { php: ranges[i % ranges.length] } }));
    const content = JSON.stringify({ packages });
    assert.ok(content.length > 1024 * 1024 && content.length <= 2 * 1024 * 1024, String(content.length));
    const start = performance.now();
    assert.ok(codes(php(phpRepo(content))).includes("php-none"));
    assert.ok(performance.now() - start < 2000);
  });
});

describe("PHP extensions", () => {
  it("an extension the server lacks is named, from composer.lock and composer.json", () => {
    const r = php(phpRepo([locked("example/image", "^8.1", { "ext-imagick": "*", "ext-json": "*" }), locked("example/ldap", "^8.1", { "ext-imagick": "*" })], { "ext-ldap": "*" }));
    assert.match(text(r, "php-extension"), /ext-imagick/);
    assert.match(text(r, "php-extension"), /ext-ldap/);
    assert.equal(text(r, "php-extension").match(/ext-imagick/g)?.length, 1);
    assert.doesNotMatch(text(r, "php-extension"), /ext-json/);
  });

  it("extensions the server has, under any spelling Composer uses, are not reported", () => {
    const require = Object.fromEntries(["zend-opcache", "Zend-OPcache", "PDO", "pdo_mysql", "mbstring", "SimpleXML", "Phar"].map((name) => [`ext-${name}`, "*"]));
    assert.equal(codes(php(phpRepo([locked("example/lib", "^8.1", require)]))).includes("php-extension"), false);
    for (const name of ["apcu", "redis", "gd", "zip", "intl", "ctype", "standard"]) assert.ok(PHP_MODULES.includes(name), name);
    assert.equal(PHP_MODULES.includes("imagick"), false);
  });

  it("every module of the installed packages counts as available", () => {
    const brought = new Map([
      ["mysql", ["mysqli", "pdo_mysql", "mysqlnd"]],
      ["pgsql", ["pgsql", "pdo_pgsql"]],
      ["sqlite3", ["sqlite3", "pdo_sqlite"]],
      ["xml", ["dom", "simplexml", "xml", "xmlreader", "xmlwriter", "xsl"]],
    ]);
    for (const name of PHP_EXTENSIONS) {
      for (const module of brought.get(name) ?? [name]) assert.ok(PHP_MODULES.includes(module), `${name}: ${module}`);
    }
  });
});

describe("PHP without a stated version, and removed functions", () => {
  it("php-version-unknown: the version is only a proposal", () => {
    for (const repo of [{ "index.php": 1 }, phpRepo(undefined, { "slim/slim": "4.*" })]) {
      assert.match(text(php(repo), "php-version-unknown"), /PHP 8\.5 hanya usulan\. PHP 8\.6 yang lebih baru belum tentu cocok\. Pilih/);
    }
    for (const repo of [phpRepo([locked("example/a")]), phpRepo()]) {
      assert.match(text(php(repo), "php-version-unknown"), /PHP 8\.6 hanya usulan\. Pilih/);
    }
    for (const repo of [phpRepo(undefined, { php: ">=8.1" }), phpRepo([locked("example/a", ">=8.1")]), laravelRepo("^12.0")]) {
      assert.equal(codes(php(repo)).includes("php-version-unknown"), false);
    }
  });

  /** @param {string} code @param {Record<string, string | number>} [extra] */
  const old = (code, extra = {}) => text(php({ "index.php": code, ...extra }), "php-old-code");

  it("php-old-code names the file and the function", () => {
    for (const [code, name] of [
      ['<?php\n$db = mysql_connect("localhost");\n', "mysql_connect"], ["<html><?= mysql_num_rows($r) ?></html>", "mysql_num_rows"],
      ['<?php if (ereg("a", $b)) {}', "ereg"], ["<?php $a = \\eregi_replace('a', 'b', $c);", "eregi_replace"],
      ['<?php list($a, $b) = Split (",", $c);', "split"], ["<?php while (list($k, $v) = each($a)) {}", "each"], ["<?php $f = create_function('$a', 'return $a;');", "create_function"],
    ]) assert.match(old(code ?? ""), new RegExp(`${name}\\(\\) di index\\.php`), code);
  });

  it("methods, own definitions, guarded calls, comments, strings and JavaScript do not count", () => {
    for (const code of [
      "<?php $a->split(','); $a?->each($f); A::each($f); mb_split('a', $b); preg_split('/a/', $b); my_each($a);",
      "<?php function each($a) {} each($b);", "<?php class A { public function &split($a) {} }", "<?php App\\split($a); new Split($a); $split($a);",
      "<?php if (!function_exists('mysql_connect')) { exit; } mysql_connect('a');", "<?php mysql_helper($a); mysqli_connect();",
      "<?php\n$a = 1; // mysql_connect()\n# split(\n/* each(\n each( */ $b = 2;", "<?php echo 'mysql_connect(\\' each('; echo \"split(\";", "<?php $a = <<<SQL\n each(\n SQL;\n$b = <<<'X'\nsplit(\nX;\n",
      "<?php $a = 1; // done ?><script>each(split('a'));</script><?php $b = 2;", "<?php ?> split(a) mysql_connect()",
    ]) assert.equal(old(code), "", code);
    assert.match(old("<?php $a = 1; // done ?><b><?php each($b);"), /each/);
  });

  it("nor do methods written apart, imported functions, attributes, and replacements in another file", () => {
    for (const code of [
      "<?php $a -> split(','); $a?->\n    each($f); A :: each($f); $a-> /* x */ split(',');", "<?php use function App\\Util\\each;\neach($a);", "<?php use function App\\{each, spliti as split};\neach($a); split($b);",
      "<?php use function App\\walk as each;\neach($a);", "<?php\n#[Route(\n    path: ']',\n    each(1),\n    Split([1])\n)]\nfunction a() {}",
    ]) assert.equal(old(code), "", code);
    assert.equal(old("<?php include 'mysql.php'; mysql_connect('a');", { "mysql.php": "<?php if (!function_exists('mysql_connect')) { function mysql_connect($h) {} }" }), "");
    // A method with that name somewhere else replaces nothing, and an attribute that never ends hides one line only.
    assert.match(old("<?php include 'a.php'; each($a);", { "a.php": "<?php class A { public static function each($f) {} }" }), /each/);
    assert.match(old("<?php\n#[todo\neach($a);"), /each/);
    assert.match(old("<?php #[A] each($a);"), /each/);
  });

  it("FrankenPHP functions follow the same rules", () => {
    for (const code of ["$server->frankenphp_handle_request($h);\n", "function frankenphp_handle_request($h) {}\nfrankenphp_handle_request($h);\n", "if (function_exists('frankenphp_finish_request')) {\n    frankenphp_finish_request();\n}\n"]) {
      assert.equal(codes(php(laravelRepo("^12.0", undefined, `<?php\n${code}`))).includes("php-frankenphp"), false, code);
    }
  });

  it("filesToRead names the files that index.php of plain PHP includes, once that was read", () => {
    const tree = ["index.php", "koneksi.php", "config.php", "a.php", "b.php", "lib/c.php"].map((path) => ({ path, size: 9 }));
    const more = (/** @type {string} */ code, files = tree) => filesToRead(files, { "index.php": code });
    assert.deepEqual(more("<?php include 'koneksi.php'; require_once(\"./config.php\");"), ["koneksi.php", "config.php"]);
    assert.deepEqual(more("<?php require __DIR__ . '/a.php'; include dirname(__FILE__).'/b.php'; include 'b.php';"), ["a.php", "b.php"]);
    assert.deepEqual(more("<?php include 'koneksi.php'; include 'config.php'; include 'a.php'; include 'b.php';").length, 3);
    const below = [...tree, ...["config/koneksi.php", "includes/db.inc.php", "a/b/c.php", ".git/a.php"].map((path) => ({ path, size: 9 }))];
    assert.deepEqual(more("<?php include 'config/koneksi.php'; require_once __DIR__ . \"/includes/db.inc.php\"; include './lib/c.php'; include 'a.php';", below), ["config/koneksi.php", "includes/db.inc.php", "lib/c.php"]);
    assert.deepEqual(more("<?php include 'a/b/c.php'; include '.git/a.php';", below), []);
    assert.deepEqual(filesToRead(["public/index.php", "public/inc/db.php"].map((path) => ({ path, size: 9 })), { "public/index.php": "<?php include 'inc/db.php';" }), ["public/inc/db.php"]);
    assert.deepEqual(more("<?php include 'config/big.php';", [...tree, { path: "config/big.php", size: 64 * 1024 + 1 }]), []);
    for (const code of ["<?php include $page . '.php';", "<?php include 'missing.php'; include '../a.php'; include 'index.php'; include 'a/b/c.php'; include 'missing/a.php'; include '.git/a.php'; include 'a/../b.php';", "<?php // include 'a.php';\n"]) assert.deepEqual(more(code), [], code);
    assert.deepEqual(more("<?php include 'a.php';", [...tree, { path: "composer.json", size: 9 }]), []);
    assert.deepEqual(more("<?php include 'big.php';", [...tree, { path: "big.php", size: 200_000 }]), []);
    const full = [...tree, ...["next", "astro", "nuxt", "svelte", "vite"].flatMap((base) => ["ts", "mts", "js", "mjs"].map((ext) => ({ path: `${base}.config.${ext}`, size: 1 })))];
    assert.deepEqual(filesToRead(full, Object.fromEntries(filesToRead(full).map((path) => [path, "<?php include 'a.php';"]))), []);
    const found = detect({ tree, files: { "index.php": "<?php include 'koneksi.php';", "koneksi.php": "<?php mysql_connect('a');" }, catalog: PHP_CATALOG });
    assert.match(text(found, "php-old-code"), /mysql_connect\(\) di koneksi\.php/);
  });
});

describe("Composer ranges at their edges", () => {
  it("an empty range is a limit that nothing meets", () => {
    const r = php(phpRepo([locked("example/lib", ">=8.4 <=8.4")]));
    assert.equal(r.manifest.php, "8.4");
    assert.match(text(r, "php-none"), /example\/lib/);
    assert.equal(php(phpRepo([locked("example/lib", ">=8.4 <=8.4 || ^8.5")])).manifest.php, "8.6");
  });

  it("an upper bound with a patch leaves that version out, because the server has a later patch", () => {
    for (const range of ["<8.4.5", "<=8.4.5", "8.1 - 8.4.5", "<8.4.5-dev"]) assert.equal(php(phpRepo([locked("example/lib", range)])).manifest.php, "8.3", range);
    for (const range of ["<=8.4.99", "<8.4.99", "<=8.4.*"]) assert.equal(php(phpRepo([locked("example/lib", range)])).manifest.php, "8.4", range);
  });

  it("stability suffixes without a hyphen", () => {
    for (const range of ["<8.5.0RC1", "<8.5.0beta2", "<8.5.0-rc.1", "<8.5RC1"]) assert.equal(php(phpRepo([locked("example/lib", range)])).manifest.php, "8.4", range);
  });

  it("<= keeps the Laravel major it names", () => {
    for (const [range, version] of [[">=10 <=12", "8.5"], [">=10 <=11.0", "8.4"], [">=10 <12", "8.4"], ["<12.5.3", "8.5"]]) assert.equal(php(laravelRepo(range ?? "", [])).manifest.php, version, range);
  });
});
