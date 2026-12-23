// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { codes, composer, DENY, laravelRepo, php, text } from "./detect-helpers.js";

describe("PHP public folder", () => {
  it("a known public folder wins over index.php in the root, in a fixed order", () => {
    for (const dir of ["public", "web", "webroot", "www", "htdocs", "public_html", "html"]) {
      const r = php({ "composer.json": composer(), "index.php": 1, [`${dir}/index.php`]: 1 });
      assert.equal(r.manifest.root, dir);
      assert.equal(codes(r).includes("php-public-root"), false);
    }
    assert.equal(php({ "webroot/index.php": 1, "web/index.php": 1, "html/index.php": 1 }).manifest.root, "web");
    assert.equal(php({ "index.php": 1, "public/style.css": 1 }).manifest.root, ".");
  });

  it("Laravel without public/index.php uses the folder that has one", () => {
    const { "public/index.php": _, ...bare } = laravelRepo("^12.0");
    const october = php({ ...bare, "index.php": 1 });
    assert.equal(october.manifest.root, ".");
    assert.ok(codes(october).includes("php-public-root"));
    const open = php({ ...bare, "index.php": 1, "dump.sql": 1, "deploy.sh": 1, artisan: 1 }).manifest.package;
    assert.deepEqual(["dump.sql", "deploy.sh", "artisan", "composer.json"].map((name) => open.includes(name)), [false, false, true, true]);
    assert.equal(php({ ...bare, "index.php": 1, "public_html/index.php": 1 }).manifest.root, "public_html");
    assert.equal(php({ ...laravelRepo("^12.0"), "index.php": 1 }).manifest.root, "public");
    assert.equal(codes(php(laravelRepo("^12.0"))).includes("entry-missing"), false);
  });

  it("Laravel without any index.php says so", () => {
    const { "public/index.php": _, ...bare } = laravelRepo("^12.0");
    const r = php(bare);
    assert.match(text(r, "entry-missing"), /index\.php/);
    assert.equal(r.manifest.root, "public");
  });
});

describe("index.php in the main folder: its files can be opened", () => {
  const plain = (/** @type {Record<string, string | number>} */ extra = {}) => php({ "index.php": 1, "style.css": 1, ...extra });
  const [GENERAL, FILES] = ["php-public-root", "php-public-files"];

  it("said for every such project, with what is not served", () => {
    for (const r of [plain(), plain({ "composer.json": composer() }), plain({ "lib/db.php": 1, "data/.gitkeep": 0 })]) {
      assert.match(text(r, GENERAL), /\.txt, \.json, \.log, dan \.csv, dapat dibuka dari internet\. Kode PHP, .*SQLite.*tidak disajikan\..*folder public\.$/);
      assert.equal(codes(r).includes(FILES), false);
    }
    assert.equal(codes(php({ "composer.json": composer(), "public/index.php": 1, "data.csv": 1 })).some((code) => [GENERAL, FILES].includes(code)), false);
  });

  it("files that look private are named instead, keys and passwords first, at most three", () => {
    const r = plain({ "data/nilai.xlsx": 1, "siswa.csv": 1, "error_log.log": 1, "config/database.ini": 1 });
    assert.match(text(r, FILES), /^Berkas config\/database\.ini, siswa\.csv, error_log\.log dan 1 lainnya dapat dibuka dari internet, .*Hapus .* dari repositori, atau pindahkan index\.php/);
    assert.equal(codes(r).includes(GENERAL), false);
    for (const name of ["users.csv", "a/b.xls", "server.key", "cert/server.pem", "config.ini", "conf/koneksi.ini", "config.yml", "credentials.json", "toko-firebase-adminsdk-x1.json", "client_secret_12.json", "password.txt", "app/app.log"]) {
      assert.ok(text(plain({ [name]: 1 }), FILES).includes(`Berkas ${name} dapat`), name);
    }
  });

  it("an archive is private wherever visitors would not look for a download", () => {
    for (const name of ["backup.zip", "public_html.tar.gz", "db.rar", "site.7z", "lama.TAR", "web.tgz", "data/arsip.zip", "backup/files/a.zip", "private-downloads/a.zip"]) {
      assert.ok(text(plain({ [name]: 1 }), FILES).includes(`Berkas ${name} dapat`), name);
    }
    for (const name of ["downloads/brosur.zip", "download/a/app.zip", "files/formulir.rar", "unduhan/a.zip", "uploads/foto.zip", "assets/icons.zip", "contoh-data.zip", "docs/a.zip", "user_guide_src/source/documentation/a.zip", "dump.sql.zip", "sitemap.xml.gz"]) {
      assert.equal(codes(plain({ [name]: 1 })).includes(FILES), false, name);
    }
    // Other files in such a folder count as before.
    assert.match(text(plain({ "downloads/siswa.csv": 1 }), FILES), /downloads\/siswa\.csv/);
    assert.deepEqual(codes(php({ "composer.json": composer(), "public/index.php": 1, "backup.zip": 1 })).filter((code) => code.startsWith("php-p")), []);
  });

  it("not named: what is not served or not sent, and what visitors usually may have", () => {
    for (const name of [
      ...[".env", ".secret/a.key", "a/.data.csv", "users.sql", "app.sqlite", "credentials.php.txt", "tests/data.csv", "docs/a.csv", "composer.lock"],
      ...["assets/data/list.csv", "js/config.ini", "build/settings.json", "secretary/a.json", "lib/x/server.pem", "import/contoh-siswa.xlsx", "template_nilai.xls", "lang/id.ini", "manifest.json", "cacert.pem"],
    ]) {
      const r = plain({ [name]: 1 });
      assert.deepEqual([codes(r).includes(FILES), codes(r).includes(GENERAL)], [false, true], name);
    }
  });

  it("an application that is made this way: only what its owner can do something about", () => {
    const made = {
      WordPress: { "wp-includes/version.php": 1 },
      "WordPress without its core": { "wp-config-sample.php": 1 },
      Joomla: { "libraries/src/Version.php": 1 },
      Drupal: { "composer.json": composer(), "core/lib/Drupal.php": 1 },
      "CodeIgniter 3": { "system/core/CodeIgniter.php": 1, "application/.htaccess": DENY },
      PrestaShop: { "classes/PrestaShopAutoload.php": 1 },
    };
    for (const [name, files] of Object.entries(made)) {
      assert.equal(codes(plain(files)).some((code) => [GENERAL, FILES].includes(code)), false, name);
      const note = text(plain({ ...files, "users.csv": 1 }), FILES);
      assert.match(note, /^Berkas users\.csv dapat dibuka dari internet.*Hapus/, name);
      assert.doesNotMatch(note, /pindahkan/, name);
    }
  });

  it("a folder closed by .htaccess already gets that advice; private files elsewhere are still named", () => {
    const closed = { "app/.htaccess": DENY, "app/a.csv": 1 };
    assert.deepEqual(codes(plain(closed)).filter((code) => code.startsWith("php-p")), ["php-protected-folder"]);
    assert.match(text(plain({ ...closed, "b.csv": 1 }), FILES), /^Berkas b\.csv dapat/);
    // With a public folder of its own, only what is in that folder can be opened.
    const own = php({ "composer.json": composer(), "public/index.php": 1, "public/app/.htaccess": DENY, "b.csv": 1 });
    assert.deepEqual(codes(own).filter((code) => code.startsWith("php-p")), ["php-protected-folder"]);
  });
});
