// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codes, composer, DENY, json, laravelRepo, NODE_SERVER, parsed, php, run, shared, text } from "./detect-helpers.js";
import { STARTERS } from "./detect-starters.js";

/** @typedef {import("./detect-helpers.js").Detection} Detection */

describe("folders the app writes to", () => {
  it("a folder with only marker files is proposed as shared, the topmost one", () => {
    const base = { "composer.json": composer(), "public/index.php": 1 };
    /** @type {[Record<string, string | number>, string[] | undefined][]} */
    const cases = [
      [{ "writable/.htaccess": 9, "writable/index.html": 131, "writable/cache/index.html": 131, "writable/logs/index.html": 131, "writable/uploads/index.html": 131 }, ["writable"]],
      [{ "runtime/.gitignore": 13, "public/assets/.gitignore": 13, "public/css/a.css": 1 }, ["public/assets", "runtime"]],
      [{ "logs/README.md": 40, "var/cache/.gitkeep": 0 }, ["logs", "var"]],
      [{ "app/cache/.gitkeep": 0, "app/log/.gitkeep": 0, "app/x.php": 1 }, ["app/cache", "app/log"]],
      [{ "public/uploads/2026/a/b/c/.gitkeep": 0 }, ["public/uploads"]],
      [{ "storage/foto-siswa/.keep": 0, "storage/a.txt": 1 }, ["storage/foto-siswa"]],
      [{ "berkas/.gitignore": 14, "gambar/.empty": 0, "templates_c/.gitkeep": 0 }, ["berkas", "gambar", "templates_c"]],
      // An unknown name with a .gitignore that has content: what is in it is not part of the repository.
      [{ "surat-masuk/.gitignore": 14 }, ["surat-masuk"]],
      [{ "surat-masuk/.gitignore": 0 }, undefined],
      [{ "a/b/c/uploads/.gitkeep": 0 }, undefined],
      [{ "public/Uploads/.gitkeep": 0, "Upload/.gitkeep": 0, "app/Logs/.gitkeep": 0, "app/a.php": 1 }, ["Upload", "public/Uploads"]],
      // The engine refuses a marker file above 8 KB.
      [{ "logs/README.md": 9000 }, undefined],
    ];
    for (const [files, wanted] of cases) assert.deepEqual(shared(php({ ...base, ...files })), wanted, Object.keys(files).join(" "));
  });

  it("empty folders for code, the build, tests, or hidden ones are not proposed", () => {
    const r = php({
      "composer.json": composer(), "public/index.php": 1, "app/x.php": 1,
      ...Object.fromEntries(["app/Models", "app/Database", "app/helpers", "src/Model", "plugins", "resources", "bin", "templates/cell", "public/js", "public/css"].map((dir) => [`${dir}/.gitkeep`, 0])),
      ...Object.fromEntries(["vendor", "node_modules", "dist", "build", "tests/tmp", "test/uploads", "docs/files", "examples/uploads", "themes", "web/modules", "vagrant/nginx/log", ".cache/logs", "app/.tmp", "public/dist"].map((dir) => [`${dir}/.gitignore`, 14])),
    });
    assert.equal(shared(r), undefined);
    assert.equal(codes(r).includes("writable-folder"), false);
  });

  it("the build may fill an ignored folder: with a build script only names of written folders count", () => {
    const repo = { "composer.json": composer(), "public/index.php": 1, "public/assets/.gitignore": 14, "public/uploads/.gitignore": 14, "surat/.gitignore": 14 };
    assert.deepEqual(shared(php(repo)), ["public/assets", "public/uploads", "surat"]);
    assert.deepEqual(shared(php({ ...repo, "package.json": json({ scripts: { build: "vite build" } }) })), ["public/uploads"]);
  });

  it("a page called index.html is not a marker file", () => {
    const files = (/** @type {number} */ size) => shared(php({ "composer.json": composer(), "public/index.php": 1, "files/index.html": size }));
    assert.deepEqual([files(1024), files(1025), files(20_000)], [["files"], undefined, undefined]);
  });

  it("Laravel keeps storage and adds only its own upload folders; bootstrap/cache is filled by the build", () => {
    const r = php({ ...laravelRepo("^12.0"), "bootstrap/cache/.gitignore": 14, "storage/logs/.gitignore": 14, "storage/app/.gitignore": 14, "public/uploads/.gitkeep": 0 });
    assert.deepEqual(shared(r), ["storage", "public/uploads"]);
    assert.deepEqual(shared(php({ ...laravelRepo("^12.0"), "bootstrap/cache/.gitignore": 14, "storage/logs/.gitignore": 14 })), ["storage"]);
  });

  it("Symfony ships the whole var of the build, which makes it", () => {
    const r = php({ "composer.json": composer({ "symfony/framework-bundle": "7.*" }), "bin/console": 1, "public/index.php": 1, "var/.gitkeep": 0, "public/uploads/.gitkeep": 0, "data/app.sqlite": 1 });
    assert.deepEqual(shared(r), ["public/uploads"]);
    // Which folders are below var depends on the bundles: cache, assets, translations, … Listed twice they would clash.
    assert.deepEqual(r.manifest.package.filter((/** @type {string} */ name) => /^var\b/.test(name)), ["var"]);
    assert.equal(codes(r).includes("writable-folder"), false);
    // Without bin/console nothing is warmed, so var may not exist and packing would fail.
    const bare = php({ "composer.json": composer({ "symfony/framework-bundle": "7.*", "symfony/asset-mapper": "7.*" }), "public/index.php": 1, "var/.gitkeep": 0 });
    assert.equal(bare.manifest.package.includes("var"), false);
    assert.doesNotMatch(bare.manifest.build, /bin\/console|\bvar\b/);
  });

  it("CakePHP writes to logs and tmp; they stay in the package only when the engine accepts what is in them", () => {
    const cake = (/** @type {Record<string, string | number>} */ files) => php({ "composer.json": composer({ "cakephp/cakephp": "5.3.*" }), "index.php": 1, "webroot/index.php": 1, ...files });
    const packed = (/** @type {Detection} */ r) => r.manifest.package.filter((/** @type {string} */ name) => ["logs", "tmp"].includes(name));
    for (const [files, wanted] of /** @type {[Record<string, string | number>, string[]][]} */ ([
      [{ "tmp/cache/models/.gitkeep": 0 }, ["tmp"]],
      [{ "logs/empty": 0, "tmp/cache/models/empty": 0, "tmp/sessions/empty": 0 }, []],
      [{ "logs/error.log": 200, "tmp/.gitkeep": 0 }, ["tmp"]],
      [{ "logs/.gitkeep": 0, "tmp/cache/a.php": 90 }, ["logs"]],
      [{}, []],
    ])) {
      const r = cake(files);
      assert.deepEqual([r.manifest.root, shared(r), packed(r)], ["webroot", ["logs", "tmp"], wanted], Object.keys(files).join(" "));
      assert.equal(codes(r).includes("writable-folder"), false);
      parsed(r);
    }
  });

  it("a file called empty keeps a folder too, but the engine does not know it", () => {
    const base = { "composer.json": composer(), "public/index.php": 1 };
    const top = php({ ...base, "logs/empty": 0 });
    assert.deepEqual([shared(top), top.manifest.package.includes("logs")], [["logs"], false]);
    // Inside a packaged folder, or with subfolders that only the package brings, it cannot be left out.
    for (const files of [{ "app/a.php": 1, "app/logs/empty": 0 }, { "cache/views/empty": 0 }]) {
      const r = php({ ...base, ...files });
      assert.equal(shared(r), undefined);
      assert.match(text(r, "writable-folder"), /app\/logs|cache/);
    }
  });

  it("a folder the proposed build fills is never shared, in any language", () => {
    for (const dir of ["assets", "public", "static_root", "media"]) {
      for (const marker of [".gitkeep", ".gitignore"]) {
        const django = run({ "manage.py": 1, "web/wsgi.py": 1, "web/settings.py": `STATIC_ROOT = BASE_DIR / "${dir}"\nALLOWED_HOSTS = ["*"]\n`, "requirements.txt": "django\nwhitenoise\n", [`${dir}/${marker}`]: 14, "uploads/.gitkeep": 0 });
        assert.match(django.manifest.build, /collectstatic/);
        assert.deepEqual(shared(django), ["uploads"], `${dir}/${marker}`);
        parsed(django);
      }
    }
    const below = run({ "site/manage.py": 1, "site/web/wsgi.py": 1, "site/web/settings.py": 'STATIC_ROOT = BASE_DIR / "media"\n', "requirements.txt": "django\nwhitenoise\n", "site/media/.gitkeep": 0 });
    assert.equal(shared(below), undefined);
    const symfony = php({ "composer.json": composer({ "symfony/framework-bundle": "7.*", "symfony/asset-mapper": "7.*" }), "bin/console": 1, "public/index.php": 1, "public/assets/.gitignore": 14, "public/bundles/.gitignore": 14, "public/media/.gitkeep": 0 });
    assert.deepEqual(shared(symfony), ["public/media"]);
    // The frontend of a PHP project, with an output folder of its own choice.
    const vite = { "package.json": json({ scripts: { build: "vite build" }, devDependencies: { vite: "8" } }), "package-lock.json": 1, "vite.config.js": 'outDir: "public/media",\n', "public/index.php": 1, "public/media/.gitkeep": 0, "public/uploads/.gitkeep": 0 };
    assert.deepEqual(shared(php({ ...laravelRepo("^13.0"), ...vite })), ["storage", "public/uploads"]);
    assert.deepEqual(shared(php({ "composer.json": composer({ "symfony/framework-bundle": "7.*" }), ...vite })), ["public/uploads"]);
    const astro = run({ "package.json": json({ scripts: { build: "astro build" }, dependencies: { astro: "7", "@astrojs/node": "10" } }), "package-lock.json": 1, "astro.config.mjs": 'outDir: "./data/site",\n', "data/.gitkeep": 0, "uploads/.gitkeep": 0 });
    assert.deepEqual(shared(astro), ["uploads"]);
    parsed(astro);
    const node = (/** @type {string} */ build, /** @type {Record<string, string | number>} */ files) => shared(run({ "package.json": json({ scripts: { start: "node storage/app/server.js", build }, dependencies: { express: "5" } }), "package-lock.json": 1, ...files }));
    assert.equal(node("tsc", { "storage/.gitkeep": 0 }), undefined);
    assert.equal(node("esbuild src/a.ts --outdir=public/media && tsc --outDir ./cache", { "public/media/.gitkeep": 0, "cache/.gitkeep": 0 }), undefined);
    assert.equal(shared(run({ "package.json": json({ scripts: { start: "node server.js", build: "vite build" }, dependencies: { express: "5" }, devDependencies: { vite: "8" } }), "server.js": NODE_SERVER, "vite.config.js": 'outDir: "public/media",\n', "public/media/.gitkeep": 0 })), undefined);
  });

  it("Next.js standalone runs from its own copy: a note, never a proposal", () => {
    const next = { "package.json": json({ scripts: { build: "next build" }, dependencies: { next: "16" } }), "package-lock.json": 1, "public/uploads/.gitkeep": 0, "public/a.svg": 1, "data/.gitkeep": 0 };
    const standalone = run({ ...next, "next.config.js": 'output: "standalone",\n' });
    assert.equal(shared(standalone), undefined);
    assert.match(text(standalone, "writable-folder"), /Folder data dan public\/uploads .*\.\.\/\.\.\/data/);
    // Pictures of the site itself often wait for their files with a .gitkeep.
    for (const config of [{ "next.config.js": 'output: "standalone",\n' }, { "package.json": json({ scripts: { build: "nuxt build" }, dependencies: { nuxt: "4" } }) }]) {
      const names = ["images", "media", "files", "documents", "gambar", "cache"];
      const quiet = run({ ...next, "data/.gitkeep": "x", "public/uploads/.gitkeep": "x", ...Object.fromEntries(names.map((name) => [`public/${name}/.gitkeep`, 0])), "public/foto-upload/a/.gitkeep": 0, ...config });
      assert.match(text(quiet, "writable-folder"), /public\/foto-upload/);
      assert.doesNotMatch(text(quiet, "writable-folder"), /images|media|files|documents|gambar|cache/);
      assert.equal(shared(quiet)?.some((/** @type {string} */ dir) => dir.startsWith("public/")) ?? false, false);
    }
    const plain = run(next);
    assert.deepEqual(shared(plain), ["data", "public/uploads"]);
    // Nuxt serves a copy of public, but runs from the root of the release.
    const nuxt = run({ ...next, "package.json": json({ scripts: { build: "nuxt build" }, dependencies: { nuxt: "4" } }) });
    assert.deepEqual(shared(nuxt), ["data"]);
    assert.match(text(nuxt, "writable-folder"), /Folder public\/uploads /);
  });

  it("holds for every language with a server, and not for a static site", () => {
    const uploads = { "uploads/.gitkeep": 0 };
    const nested = { "public/uploads/.gitkeep": 0, "public/a.css": 1 };
    assert.deepEqual(shared(run({ "package.json": json({ scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "server.js": NODE_SERVER, ...uploads, ...nested })), ["public/uploads", "uploads"]);
    assert.deepEqual(shared(run({ "app.py": "app = Flask(__name__)\n", "requirements.txt": "flask\n", ...uploads })), ["uploads"]);
    assert.deepEqual(shared(run({ "go.mod": "module shop\n", "main.go": 1, ...uploads, "internal/cache/.gitkeep": 0, "internal/a.go": 1 })), ["uploads"]);
    assert.deepEqual(shared(run({ "Cargo.toml": '[package]\nname = "shop"\n', "src/main.rs": 1, ...uploads })), ["uploads"]);
    assert.equal(shared(run({ "index.html": 1, ...uploads })), undefined);
    assert.equal(shared(run({ "pom.xml": 1, ...uploads })), undefined);
    assert.deepEqual(shared(run({ "app.py": "app = Flask(__name__)\n", "requirements.txt": "flask\n", "static/uploads/.gitkeep": 0, "static/a.css": 1 })), ["static/uploads"]);
    // A folder that is already proposed for another reason is not listed twice.
    assert.deepEqual(shared(run({ ...STARTERS["Django (django-admin startproject)"].repo, "data/.gitkeep": 0 })), ["data"]);
  });

  it("at most ten, and the rest is named", () => {
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`uploads-${String.fromCharCode(97 + i)}/.gitkeep`, 0]));
    const r = php({ "composer.json": composer(), "public/index.php": 1, ...many });
    assert.equal(shared(r).length, 10);
    assert.match(text(r, "writable-folder"), /uploads-k dan uploads-l/);
  });

  it("a folder with files of the repository is only noted", () => {
    const base = { "composer.json": composer(), "public/index.php": 1 };
    for (const dir of ["uploads", "writable", "logs", "tmp", "cache", "runtime", "public/uploads", "public/media/uploads"]) {
      const r = php({ ...base, [`${dir}/a.png`]: 1, [`${dir}/.gitkeep`]: 0 });
      assert.equal(shared(r), undefined, dir);
      assert.match(text(r, "writable-folder"), new RegExp(`Folder ${dir} .*folder bersama`), dir);
      assert.equal(codes(r).filter((c) => c === "writable-folder").length, 1);
    }
    // The outer folder wins: both at once would contradict each other.
    const mixed = php({ ...base, "uploads/a.png": 1, "uploads/tmp/.gitkeep": 0 });
    assert.deepEqual([shared(mixed), codes(mixed)], [undefined, ["writable-folder"]]);
    // Code with such a name, another place, tests: nothing.
    for (const files of [{ "cache/redis.php": 1, "cache/a.txt": 1 }, { "src/uploads/a.png": 1 }, { "tests/uploads/a.png": 1 }, { "public/css/a.css": 1 }]) {
      assert.equal(codes(php({ ...base, ...files })).includes("writable-folder"), false, Object.keys(files)[0]);
    }
    assert.equal(codes(run({ "go.mod": "module a\n", "main.go": 1, "log/log.go": 1, "cache/a/b.go": 1 })).includes("writable-folder"), false);
    // index.php only guards the folder against listing, but the engine counts it as a file.
    assert.match(text(php({ ...base, "uploads/index.php": 1 }), "writable-folder"), /uploads/);
  });

  it("a SQLite file in the repository gets the same note, once", () => {
    const node = { "package.json": json({ scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "package-lock.json": 1, "server.js": NODE_SERVER };
    for (const file of ["data.db", "db/app.sqlite", "src/app.sqlite3"]) assert.match(text(run({ ...node, [file]: 1 }), "writable-folder"), new RegExp(file), file);
    for (const file of ["tests/a.db", "Thumbs.db", "public/img/Thumbs.db", "vendor/a.sqlite", "a.dbx"]) assert.deepEqual(codes(run({ ...node, [file]: 1 })), [], file);
    const both = run({ ...node, "app.db": 1, "uploads/a.png": 1 });
    assert.deepEqual(codes(both), ["writable-folder"]);
    assert.match(text(both, "writable-folder"), /uploads.*app\.db/);
    // Laravel and Django already say it in their own words.
    assert.equal(codes(php({ ...laravelRepo("^12.0"), "database/database.sqlite": 1 })).includes("writable-folder"), false);
    const django = run({ ...STARTERS["Django (django-admin startproject)"].repo, "db.sqlite3": 1 });
    assert.deepEqual([codes(django).includes("django-sqlite"), codes(django).includes("writable-folder")], [true, false]);
  });

  it("the proposals pass parseManifest, also inside a packaged folder", () => {
    parsed(php({ "composer.json": composer(), "public/index.php": 1, "writable/cache/.gitkeep": 0, "public/uploads/.gitkeep": 0 }));
  });
});

describe("daily backup", () => {
  /** @param {Detection} r */
  const backup = (r) => r.manifest.backup;
  const laravel = (/** @type {Record<string, string | number>} */ extra = {}) => php({ ...laravelRepo("^12.0"), artisan: 1, "storage/app/.gitignore": 14, "storage/framework/cache/.gitignore": 14, "storage/logs/.gitignore": 14, ...extra });

  it("Laravel: storage/app and the upload folders, without cache, logs and sessions", () => {
    assert.deepEqual([shared(laravel()), backup(laravel())], [["storage"], ["storage/app"]]);
    const uploads = laravel({ "public/uploads/.gitkeep": 0, "storage/foto/.gitkeep": 0, "storage/debugbar/.gitignore": 14, "storage/clockwork/.gitignore": 14 });
    assert.deepEqual([shared(uploads), backup(uploads)], [["storage", "public/uploads"], ["storage/app", "storage/foto", "public/uploads"]]);
    // The engine makes storage/app for every Laravel, also when the repository does not have it.
    assert.deepEqual(backup(php({ ...laravelRepo("^12.0"), artisan: 1 })), ["storage/app"]);
    // storage does not come from the package, so a folder with files of the repository would be missing every night.
    assert.deepEqual(backup(laravel({ "storage/fonts/a.ttf": 9000 })), ["storage/app"]);
    // That does not hold for storage/app itself.
    assert.deepEqual(backup(laravel({ "storage/app/demo.json": 9000, "storage/pail/.gitignore": 14 })), ["storage/app"]);
  });

  it("a part is only named when the deployment makes it, otherwise the whole folder", () => {
    assert.deepEqual(backup(php(laravelRepo("^12.0"))), ["storage"]);
    const plain = php({ "composer.json": composer(), "public/index.php": 1, "storage/cache/.gitkeep": 0, "storage/uploads/.gitkeep": 0 });
    assert.deepEqual([shared(plain), backup(plain)], [["storage"], ["storage"]]);
  });

  it("CodeIgniter 4: writable/uploads and what else is not made again; the whole folder with SQLite", () => {
    const page = "<html>403</html>";
    const repo = { "composer.json": composer({ "codeigniter4/framework": "^4.6" }), "public/index.php": 1, "writable/index.html": page, "writable/.htaccess": DENY };
    const inner = Object.fromEntries(["cache", "debugbar", "logs", "session", "uploads"].map((name) => [`writable/${name}/index.html`, page]));
    const r = php({ ...repo, ...inner });
    assert.deepEqual([shared(r), backup(r)], [["writable"], ["writable/uploads"]]);
    assert.deepEqual(backup(php({ ...repo, ...inner, "writable/invoices/.gitkeep": 0 })), ["writable/uploads", "writable/invoices"]);
    assert.deepEqual(backup(php(repo)), ["writable"]);
    const sqlite = php({ ...repo, ...inner, "composer.json": composer({ "codeigniter4/framework": "^4.6", "ext-sqlite3": "*" }) });
    assert.deepEqual(backup(sqlite), ["writable"]);
  });

  it("CodeIgniter 4: its own settings say that the database is SQLite, in writable", () => {
    // As in a new project: the connection for tests is SQLite, and so is an example in the comments.
    const settings = (/** @type {string} */ driver, group = "default") =>
      [
        "<?php", "class Database extends Config", "{",
        `    public string $defaultGroup = '${group}';`,
        `    public array $${group} = [`, "        'database' => '',", "        // 'DBDriver' => 'SQLite3',", `        'DBDriver'     => '${driver}',`, "    ];",
        "    //    public array $default = [", "    //        'DBDriver'    => 'SQLite3',", "    //    ];",
        "    /* 'DBDriver' => 'SQLite3' */",
        "    public array $tests = [", "        'database'    => ':memory:',", "        'DBDriver'    => 'SQLite3',", "    ];",
        "    public function __construct()", "    {", "        if (ENVIRONMENT === 'testing') $this->defaultGroup = 'tests';", "    }", "}", "",
      ].join("\n");
    const example = (/** @type {string} */ line) => `# database.default.DBDriver = SQLite3\n${line}\n# database.tests.DBDriver = SQLite3\n`;
    const DATABASE = "app/Config/Database.php";
    const base = { "public/index.php": 1, "writable/uploads/index.html": 100, "writable/cache/index.html": 100, [DATABASE]: settings("MySQLi") };
    /** @type {[Record<string, string | number>, string[]][]} */
    const cases = [
      [{}, ["writable/uploads"]],
      [{ [DATABASE]: settings("SQLite3") }, ["writable"]],
      [{ [DATABASE]: settings("SQLite3", "toko") }, ["writable"]],
      [{ [DATABASE]: settings("Postgre", "toko") }, ["writable/uploads"]],
      [{ env: example("database.default.DBDriver = SQLite3") }, ["writable"]],
      [{ ".env.example": example("database_default_DBDriver='SQLite3'") }, ["writable"]],
      [{ env: example("database.default.DBDriver = MySQLi\ndatabase.tests.DBDriver = SQLite3") }, ["writable/uploads"]],
      [{ [DATABASE]: settings("MySQLi", "toko"), env: example("database.toko.DBDriver = SQLite3") }, ["writable"]],
    ];
    for (const project of [{ "composer.json": composer({ "codeigniter4/framework": "^4.6" }) }, { "system/CodeIgniter.php": 1 }]) {
      for (const [files, wanted] of cases) {
        const r = php({ ...base, ...project, ...files });
        assert.deepEqual([shared(r), backup(r)], [["writable"], wanted], JSON.stringify(files));
      }
    }
  });

  it("the whole folder too when a part cannot be listed, or when the package has no room for the folder", () => {
    const repo = { "composer.json": composer(), "public/index.php": 1, "writable/uploads/.gitkeep": 0, "writable/cache/.gitkeep": 0 };
    const named = php({ ...repo, "writable/foto.siswa/.gitkeep": 0, "writable/.tmp/.gitkeep": 0 });
    assert.deepEqual(backup(named), ["writable/uploads", "writable/foto.siswa"]);
    parsed(named);
    const odd = php({ ...repo, "writable/foto siswa/.gitkeep": 0 });
    assert.deepEqual([shared(odd), backup(odd)], [["writable"], ["writable"]]);
    parsed(odd);
    // Without the folder in the package, nothing makes its parts on the server.
    const many = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`a${i}/x.php`, 1]));
    const full = php({ ...repo, ...many });
    assert.deepEqual([full.manifest.package.includes("writable"), shared(full), backup(full)], [false, ["writable"], ["writable"]]);
  });

  it("nothing when only caches, logs, logins and temporary files are proposed", () => {
    const cake = php({ "composer.json": composer({ "cakephp/cakephp": "^5" }), "webroot/index.php": 1 });
    assert.deepEqual([shared(cake), "backup" in cake.manifest], [["logs", "tmp"], false]);
    const yii = php({ "composer.json": composer({ "yiisoft/yii2": "*" }), "web/index.php": 1, "runtime/.gitignore": 14, "web/assets/.gitignore": 14 });
    assert.deepEqual([shared(yii), "backup" in yii.manifest], [["runtime", "web/assets"], false]);
    const old = php({ "index.php": 1, "application/cache/index.html": 100, "application/logs/index.html": 100, "templates_c/.gitkeep": 0, "sessions/.gitkeep": 0, "temp/.gitkeep": 0 });
    assert.deepEqual([shared(old).length, "backup" in old.manifest], [5, false]);
    assert.equal("backup" in php({ "composer.json": composer(), "public/index.php": 1 }).manifest, false);
  });

  it("uploads kept in such a folder are data all the same", () => {
    const r = php({ "composer.json": composer(), "web/index.php": 1, "runtime/uploads/.gitkeep": 0, "runtime/foto siswa_uploads/.gitkeep": 0, "runtime/logs/.gitkeep": 0, "tmp/.gitkeep": 0 });
    assert.deepEqual([shared(r), backup(r)], [["runtime", "tmp"], ["runtime/uploads"]]);
    parsed(r);
  });

  it("a data folder as a whole, in every language", () => {
    const wordpress = php({ "index.php": 1, "wp-includes/a.php": 1, "wp-content/uploads/.gitkeep": 0, "wp-content/cache/.gitkeep": 0 });
    assert.deepEqual([shared(wordpress), backup(wordpress)], [["wp-content/cache", "wp-content/uploads"], ["wp-content/uploads"]]);
    const django = run({ "manage.py": 1, "shop/settings.py": '"ENGINE": "django.db.backends.sqlite3",\n', "shop/wsgi.py": 1, "requirements.txt": "django\ngunicorn\nwhitenoise\n" });
    assert.deepEqual(backup(django), ["data"]);
    const flask = run({ "requirements.txt": "flask\ngunicorn", "app.py": "app = Flask(__name__, instance_relative_config=True)" });
    assert.deepEqual(backup(flask), ["instance"]);
    const go = run({ "go.mod": "module a\ngo 1.27\n", "main.go": "package main", "uploads/.gitkeep": 0, "logs/.gitkeep": 0 });
    assert.deepEqual([shared(go), backup(go)], [["logs", "uploads"], ["uploads"]]);
    const node = run({ "package.json": json({ scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "package-lock.json": 1, "server.js": NODE_SERVER, "data/.gitkeep": 0, "tmp/.gitkeep": 0 });
    assert.deepEqual([shared(node), backup(node)], [["data", "tmp"], ["data"]]);
    for (const r of [laravel(), wordpress, django, flask, go, node]) parsed(r);
  });

  it("more parts than deploy.json accepts: whole folders", () => {
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`writable/part${i}/.gitkeep`, 0]));
    const r = php({ "composer.json": composer(), "public/index.php": 1, "writable/logs/.gitkeep": 0, "uploads/.gitkeep": 0, "tmp/.gitkeep": 0, ...many });
    assert.deepEqual(backup(r), ["uploads", "writable"]);
    parsed(r);
  });
});
