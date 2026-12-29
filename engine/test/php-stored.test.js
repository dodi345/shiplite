// @ts-check
// Which data of a PHP app a visitor can reach through its public folder (lib/php-stored.js), and with deployments and
// rollbacks the rules in web.caddy and the line in the log that come from it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { main } from "../lib/cli.js";
import { deploy, rollback, writePhpFiles } from "../lib/deploy.js";
import { parseManifest } from "../lib/manifest.js";
import { deniesEveryone, folderAccess, isForVisitors, isNeverServed } from "../lib/php-stored.js";
import { appPaths } from "../lib/registry.js";
import { createTestEnv, fakeSystem, makeArchive, PHP_FILES, phpManifest } from "./helpers.js";

describe("isNeverServed", () => {
  it("PHP, SQLite and SQL dumps, by the end of the name", () => {
    for (const name of ["x.php", "X.PHP", "x.php/y", "app.db", "a/b.DB3", "x.sqlite", "x.sqlite3-journal", "a\nb.db-wal", ".db", "a.sql", "A.SQL.gz", "a.sql.zip", "a.sql.bz2", "a.sql.xz", "a.sql.tar.gz", "a.sql.bak", "x.sqlite.bak", "x.sqlite.gz", "app.db.zip", "app.db_old", "app.db.2"]) assert.equal(isNeverServed(name), true, name);
    for (const name of ["foto.jpg", "x.php.jpg", "db", "x.db/info", "x.db.txt", "x.dbx", "uploads", "sqlite", "sql", "a.sqlx", "a.sql.jpg", "a.gz", "db.zip", "x.inc", "db.js", "peta.db.json", "foto.new.jpg"]) assert.equal(isNeverServed(name), false, name);
  });
});

describe("isForVisitors", () => {
  it("private words win, then words for visitors, and everything else is closed", () => {
    for (const folder of [
      "uploads", "Upload", "assets/img/produk", "foto_siswa", "product-images", "wp-content/uploads", "files", "berkas", "media", "galeri/2/a", "storage/app/public", "storagePublic",
      "public/data", "web/assets", "web/x", "webroot/x", "static", "fotosiswa", "ProductImages", "userfiles", "attachments", "videos", "banner", "lampiran", "unggahan", "file.d", "PUBLIC/x",
    ]) {
      assert.equal(isForVisitors(folder), true, folder);
    }
    for (const folder of [
      "data", "src/data", "htdocs/data", "cache", "application/cache", "writable", "tmp", "dokumen", "profile", "publicdata", "website", "download", "downloads", "unduhan", "", ".",
      "database", "db", "storage", "application/logs", "backup", "sessions", "backup_files", "session_files", "private/files", "protected/uploads", "Secrets/img", "rahasia.foto", "public/logs",
      "uploadsBackup", "DBUploads", "uploads/dbFiles", "system/storage/download", "public/storage", "storage/uploads", "storage/public/private", "databases/img",
    ]) {
      assert.equal(isForVisitors(folder), false, folder);
    }
  });
});

describe("deniesEveryone", () => {
  it("a .htaccess for the whole folder, not one for some files, methods, or addresses", () => {
    for (const text of [
      "Deny from all", "deny FROM all\n", "\uFEFFRequire all denied", "  REQUIRE   ALL   DENIED  \r\n", "Order allow,deny\rDeny from all", "Options -Indexes\nOrder deny,allow\nDeny from all",
      "<IfModule !mod_authz_core.c>\nDeny from all\n</IfModule>\n<IfModule mod_authz_core.c>\nRequire all denied\n</IfModule>", "<Files *>\nDeny from all\n</Files>", '<FilesMatch ".*">\nRequire all denied\n</FilesMatch>',
      "<Limit GET POST>\nDeny from all\n</Limit>",
      // Sections that deny more, or that let nobody or not everybody in.
      'Deny from all\n<FilesMatch "\\.php$">\nDeny from all\n</FilesMatch>', '<Files "a">\nAllow from 192.0.2.1\nRequire ip 192.0.2.1\n</Files>\nDeny from all', "Require all denied\n<LimitExcept GET>\nRequire all granted\n</LimitExcept>",
      "Require all denied\n<If \"%{REMOTE_ADDR} == '192.0.2.1'\">\nRequire all granted\n</If>", '<Files "a">\n<RequireNone>\nRequire all granted\n</RequireNone>\n</Files>\nRequire all denied',
    ]) {
      assert.equal(deniesEveryone(text), true, text);
    }
    for (const text of [
      "", "# Deny from all", "Require all granted", "Deny from 192.0.2.1", "Options -Indexes", "Require all deniedx", '<FilesMatch "\\.(php|phtml)$">\nDeny from all\n</FilesMatch>', '<Files "*.php">\nRequire all denied\n</Files>',
      "<Limit PUT DELETE>\nDeny from all\n</Limit>", "<LimitExcept GET POST>\nDeny from all\n</LimitExcept>", "Order deny,allow\nDeny from all\nAllow from 192.0.2.1", "<If \"%{HTTP_HOST} == 'x'\">\nRequire all denied\n</If>",
      // The usual protection of a folder for pictures.
      'Deny from all\n<FilesMatch "\\.(jpg|png)$">\nAllow from all\n</FilesMatch>', 'Require all denied\r\n<FilesMatch "\\.(jpg|png)$">\r\n  require all GRANTED\r\n</FilesMatch>', '<Files "x">\nAllow from all\n</Files>\nDeny from all',
      'Order deny,allow\nDeny from all\n<Files ~ "\\.(gif|png)$">\n<IfModule !mod_authz_core.c>\nOrder deny,allow\nAllow from all\n</IfModule>\n<IfModule mod_authz_core.c>\nRequire all granted\n</IfModule>\n</Files>',
      "<RequireNone>\nRequire all denied\n</RequireNone>", '<FilesMatch "\\.php$">\n<IfModule mod_authz_core.c>\nRequire all denied\n</IfModule>\n</FilesMatch>',
    ]) {
      assert.equal(deniesEveryone(text), false, text);
    }
  });
});

describe("folderAccess", () => {
  it("denied or granted to everyone, or nothing about everyone", () => {
    for (const [text, expected] of /** @type {[string, string | null][]} */ ([
      ["Require all denied", "denied"],
      ["Require all granted", "granted"],
      ["Order allow,deny\nAllow from all", "granted"],
      // With both, the last word of Order decides; without Order that is allow.
      ["Order deny,allow\nDeny from all\nAllow from all", "granted"],
      ["ORDER Deny,Allow\nAllow from all\nDeny from all", "granted"],
      ["Allow from all\nDeny from all", "granted"],
      ["Order allow,deny\nAllow from all\nDeny from all", "denied"],
      ["Deny from all\nAllow from all\norder Allow,Deny", "denied"],
      ["Order allow,deny\nDeny from all\nAllow from 192.0.2.1", "denied"],
      ["Order allow,deny\nOrder deny,allow\nDeny from all\nAllow from all", "granted"],
      ["Order allow,deny\nAllow from all\nDeny from 192.0.2.1", "granted"],
      ["<Limit PUT>\nOrder allow,deny\n</Limit>\nDeny from all\nAllow from all", "granted"],
      ['Deny from all\n<Files "a.jpg">\nAllow from all\n</Files>', "granted"],
      ['<FilesMatch "\\.jpg$">\nRequire all granted\n</FilesMatch>', "granted"],
      // Not both for one folder; the safe one counts.
      ["Require all denied\nRequire all granted", "denied"],
      ["Deny from all\nRequire all granted", "denied"],
      ["", null],
      ["Options -Indexes", null],
      ["Deny from all\nAllow from 192.0.2.1", null],
      ["Require ip 192.0.2.1", null],
      ['<FilesMatch "\\.php$">\nRequire all denied\n</FilesMatch>', null],
      ["<Limit PUT>\nRequire all granted\n</Limit>", null],
      ["<RequireNone>\nRequire all granted\n</RequireNone>", null],
    ])) {
      assert.equal(folderAccess(text), expected, text);
    }
  });
});

describe("data of the app below its public folder", () => {
  /** @type {ReturnType<typeof createTestEnv>} */
  let env;
  beforeEach(() => {
    env = createTestEnv();
  });
  afterEach(() => env.cleanup());

  const SHA = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
  const register = async (/** @type {string} */ name) => assert.equal(await main(["register", name], { paths: env.paths, sys: fakeSystem().sys }), 0);
  /** The rules for stored files in web.caddy: [open, closed]. */
  const rules = () => {
    const config = fs.readFileSync(path.join(appPaths(env.paths, "toko").current, ".shiplite", "web.caddy"), "utf8");
    return ["open", "closed"].map((kind) => new RegExp(`^\\t@stored_${kind} path_regexp \\^/\\(\\?s:(\\S+)\\)\\(\\?:/\\|\\$\\)$`, "m").exec(config)?.[1] ?? "");
  };
  let n = 0;
  /**
   * @param {Record<string, unknown>} over
   * @param {Record<string, string>} [links]
   * @param {Record<string, string>} [files]
   */
  const send = async (over, links = {}, files = {}) => {
    const fake = fakeSystem();
    const own = over.root === undefined || over.root === "web" || over.root === "./public/" ? PHP_FILES : { [path.join(String(over.root), "index.php")]: "<?php\n" };
    const archive = makeArchive(env.root, phpManifest("toko", over), { ...own, ...files }, links);
    n += 1;
    await deploy({ paths: env.paths, sys: fake.sys, name: "toko", sha: `${String(n).padStart(3, "0")}${SHA.slice(3)}`, archive, stableMs: 0 });
    return fake.logs.filter((line) => /pengunjung/.test(line));
  };

  it("a shared folder in the public folder, however the root is written", async () => {
    await register("toko");
    for (const [over, links, expected] of /** @type {[Record<string, unknown>, Record<string, string>, string[]][]} */ ([
      [{ shared: ["public/uploads", "storage"] }, {}, ["uploads", ""]],
      [{ shared: ["public/uploads"], root: "./public/" }, {}, ["uploads", ""]],
      [{ shared: ["public/uploads"], root: "web" }, { web: "public" }, ["uploads", ""]],
      [{ shared: ["storage"] }, {}, ["", ""]],
      // One rule for every public folder, for the whole path of the shared folder.
      [{ shared: ["public/data", "public/cadangan", "public/backup"] }, {}, ["cadangan|data", "backup"]],
      [{ shared: ["src/data", "src/foto_siswa"], root: "src" }, {}, ["foto_siswa", "data"]],
      [{ shared: ["data", "uploads", "app/cache", "img/Produk"], root: "." }, {}, ["img/Produk|uploads", "app/cache|data"]],
    ])) {
      await send(over, links);
      assert.deepEqual(rules(), expected, JSON.stringify([over, links]));
    }
  });

  it("links of the package: open or closed by the path in shared/ they lead to", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    for (const [links, expected] of /** @type {[Record<string, string>, string[]][]} */ ([
      // First, so without a version that is active: this path leads nowhere yet.
      [{ "public/storage": path.join(app.current, "storage/app/public") }, ["storage", ""]],
      [{ "public/storage": path.join(app.current, "storage/app/public") }, ["storage", ""]],
      [{ "public/storage": "../storage/app/public" }, ["storage", ""]],
      [{ "public/uploads": "../storage/logs", "public/x": "../storage" }, ["", "uploads|x"]],
      [{ "public/files": "../../data/not-there-yet", "public/x": "../data/foto/2024" }, ["x", "files"]],
      [{ "public/a/foto {x}\nb": "../../data" }, ["", "a/foto..x..b"]],
      [{ "public/b": path.join(app.shared, "data"), "public/c": app.shared, "public/app.db": "../data/app.db" }, ["", "app.db|b|c"]],
      [{ "public/b": "../artisan", "public/c": "../not-there", "public/d": path.join(app.current, "artisan"), "public/e.php": "index.php" }, ["", ""]],
      // A link to one file: its own name counts, and that of the file. PHP decides by the first, a visitor gets the second.
      [{ "public/foto": "../data/foto/a.sqlite", "public/x.php": "../data/foto/a.jpg", "public/y.jpg": "../data/foto/b.jpg", "public/z.sqlite": "../data/foto/c.jpg", "public/w.php": "../data/foto" }, ["y.jpg", "foto|w.php|x.php|z.sqlite"]],
      // Nobody can say what is there: outside of the release, a circle, a way out of a folder that the app can change.
      [{ "public/a": "/tmp", "public/b": "b", "public/c": "../data/x/../../../public", "public/d": "../../..", "public/e": "../artisan/x" }, ["", "a|b|c|d|e"]],
    ])) {
      await send({ shared: ["storage", "data"] }, links);
      assert.deepEqual(rules(), expected, JSON.stringify(links));
    }
  });

  it("a link to a folder with a shared folder in it, also in a circle and over more links", async () => {
    await register("toko");
    for (const [shared, links, expected] of /** @type {[string[], Record<string, string>, string[]][]} */ ([
      [["public/uploads", "public/backup"], { "public/blog": "." }, ["blog/(?:.*/)?uploads|uploads", "backup|blog/(?:.*/)?backup"]],
      [["assets/uploads", "assets/app/cache"], { "public/assets": "../assets" }, ["assets/app/cache|assets/uploads", ""]],
      [["lib/uploads", "lib/tmp"], { "public/a": "../b", "b/c": "../lib", "b/d": "../storage" }, ["a/(?:.*/)?uploads", "a/(?:.*/)?tmp|a/d"]],
      [["lib/uploads"], { "public/a": "../b", "b/c": "../d", "d/e": "../lib" }, ["a/(?:.*/)?uploads", ""]],
      [["data"], { "public/app": "..", "public/vendor": "../vendor" }, ["", "app/(?:.*/)?data"]],
    ])) {
      await send({ shared: [...shared, "storage"].filter((folder) => folder !== "storage" || "b/d" in links) }, links, { "assets/app.css": "", "vendor/x.php": "" });
      assert.deepEqual(rules(), expected, JSON.stringify([shared, links]));
    }
  });

  it("random packages with links: every address of stored data has a rule, and none is open that should be closed", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    let seed = 20261223; // fixed: the same packages every time
    const random = (/** @type {number} */ n) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const pick = (/** @type {string[]} */ from) => /** @type {string} */ (from[random(from.length)]);
    const release = path.join(app.releases, "r");
    fs.symlinkSync("releases/r", app.current);

    /** One package as it is on disk after linkSharedFolder. */
    const make = () => {
      for (const folder of [release, app.shared]) {
        fs.rmSync(folder, { recursive: true, force: true });
        fs.mkdirSync(folder);
      }
      const root = pick(["public", "public", ".", "app/web"]);
      const code = ["public/a/b", "public/a", "public", "lib/x", "lib", "app/web/c", "app/web", "app"];
      for (const folder of code) fs.mkdirSync(path.join(release, folder), { recursive: true });
      const shared = [
        pick(["uploads", "data", "storage"]),
        pick(["public/uploads", "public/data", "lib/foto", "app/web/uploads", "app/cache", "lib/x/uploads"]),
        pick(["app/web/backup", "public/a/img", "lib/tmp"]),
      ];
      const link = (/** @type {string} */ at, /** @type {string} */ to) => fs.symlinkSync(path.relative(path.dirname(at), to) || ".", at);
      for (const folder of shared) {
        fs.mkdirSync(path.join(app.shared, folder, "sub"), { recursive: true });
        fs.writeFileSync(path.join(app.shared, folder, "f.txt"), "");
        link(path.join(release, folder), path.join(app.shared, folder));
      }
      const targets = [...code, ...code, ...shared, `${shared[0]}/sub`, `${shared[1]}/f.txt`, "public/l1", "lib/l2", "app/l1/x", "."];
      for (let i = random(5); i >= 0; i -= 1) {
        const at = path.join(release, pick(code), pick(["l1", "l2", "l3", "uploads", "x"]));
        if (fs.lstatSync(at, { throwIfNoEntry: false }) !== undefined) continue;
        if (random(3) === 0) fs.symlinkSync(path.join(app.current, pick(targets)), at);
        else link(at, path.join(release, pick(targets)));
      }
      return { root, shared, denied: shared.filter(() => random(6) === 0) };
    };

    const seen = { open: 0, closed: 0 };
    for (let round = 0; round < 200; round += 1) {
      const { root, shared, denied } = make();
      writePhpFiles({ paths: env.paths, sys: fakeSystem().sys }, release, parseManifest(phpManifest("toko", { root, shared })), denied);
      const [open, closed] = rules().map((rule) => (rule === "" ? /(?!)/ : new RegExp(`^/(?s:${rule})(?:/|$)`)));
      const data = fs.realpathSync(app.shared);
      /** Asks the file system itself where each address leads, five folders deep. */
      const visit = (/** @type {string} */ folder, /** @type {number} */ depth) => {
        for (const name of fs.readdirSync(path.join(app.current, root, folder))) {
          const address = `${folder}/${name}`;
          const file = path.join(app.current, root, address);
          if (name === ".shiplite" || !fs.existsSync(file)) continue;
          const stored = path.relative(data, fs.realpathSync(file));
          if (!stored.startsWith("..")) {
            const own = shared.find((item) => `${stored}/`.startsWith(`${item}/`)) ?? "";
            const expected = isForVisitors(own) && !denied.includes(own) ? "open" : "closed";
            const what = `round ${round}, root ${root}: ${address} is shared/${stored}`;
            assert.ok(open?.test(address) || closed?.test(address), `${what}, without a rule`);
            if (expected === "closed") assert.ok(closed?.test(address), `${what}, open`);
            seen[expected] += 1;
          }
          if (depth < 5 && fs.statSync(file).isDirectory()) visit(address, depth + 1);
        }
      };
      visit("", 0);
    }
    assert.ok(seen.open > 500 && seen.closed > 500, JSON.stringify(seen));
  });

  it("folders in shared/ that are links of the administrator to another disk", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    const disk = path.join(env.root, "disk");
    for (const folder of ["data", "uploads", "storage"]) {
      fs.mkdirSync(path.join(disk, folder), { recursive: true });
      fs.symlinkSync(path.join(disk, folder), path.join(app.shared, folder));
    }
    await send({ shared: ["data", "uploads"], root: "." });
    assert.deepEqual(rules(), ["uploads", "data"]);
    await send({ shared: ["storage", "data"] }, { "public/storage": "../storage/app/public", "public/x": path.join(disk, "storage/app/public/foto"), "public/y": path.join(disk, "data/foto"), "public/z": path.join(disk, "data") });
    assert.deepEqual(rules(), ["storage|x|y", "z"]);
  });

  it("many links: one look at each folder, and a package with too many ways to its data is refused", { timeout: 10_000 }, async () => {
    await register("toko");
    const links = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`public/l${i}`, "."]));
    await send({ shared: ["data"] }, links);
    assert.deepEqual(rules(), ["", ""]);
    const few = Object.fromEntries(Object.entries(links).slice(0, 199));
    await send({ shared: ["public/uploads"] }, few);
    assert.equal(rules()[0]?.split("|").length, 200);
    for (const [shared, more] of /** @type {[string, Record<string, string>][]} */ ([["public/uploads", links], ["public/uploads", { ...few, "public/x": "." }], ["data", Object.fromEntries(Object.keys(links).map((link) => [link, "../data"]))]])) {
      await assert.rejects(send({ shared: [shared] }, more), /folder publik di paket memiliki lebih dari 200 jalan ke folder data melalui symlink\. Hapus symlink yang tidak diperlukan/);
    }
  });

  it("links that lead to far more than an app can need: refused before it takes long; a node_modules of pnpm is not", { timeout: 20_000 }, async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    fs.mkdirSync(path.join(app.shared, "data"));
    /** @param {string} root @param {(at: (rel: string) => string, link: (rel: string, to: string) => void) => void} fill */
    const check = (root, fill) => {
      const release = path.join(app.releases, "r");
      fs.rmSync(release, { recursive: true, force: true });
      const at = (/** @type {string} */ rel) => {
        fs.mkdirSync(path.dirname(path.join(release, rel)), { recursive: true });
        return path.join(release, rel);
      };
      fill(at, (rel, to) => fs.symlinkSync(to, at(rel)));
      const fake = fakeSystem();
      writePhpFiles({ paths: env.paths, sys: fake.sys }, release, parseManifest(phpManifest("toko", { root, shared: ["data"] })), []);
      return fake.logs;
    };
    const refused = /^DeployError: symlink di folder publik paket menuju terlalu banyak folder dan berkas untuk diperiksa\. Hapus symlink yang tidak diperlukan, atau keluarkan folder yang dituju dari "package" jika aplikasi tidak memakainya$/;
    // The same files again for every link.
    assert.throws(() => check("public", (at, link) => {
      const folder = (/** @type {number} */ i) => `t/${"n/".repeat(i)}`;
      for (let i = 0; i < 200; i += 1) link(`public/l${i}`, `../${folder(i)}`);
      for (let i = 0; i < 1200; i += 1) fs.writeFileSync(at(`${folder(200)}f${i}`), "");
    }), refused);
    // Few files, but from every folder the way goes on through all that follow.
    assert.throws(() => check("public", (_, link) => {
      for (let i = 0; i < 2500; i += 1) {
        link(`f${i}/next`, `../f${i + 1}`);
        link(`public/l${i}`, `../f${i}`);
      }
      link("f2500/next", "../data");
    }), refused);
    // Links that take long to follow.
    assert.throws(() => check("public", (at, link) => {
      at("public/a/x");
      for (let i = 0; i < 300; i += 1) link(`public/l${i}`, `${"a/../".repeat(790)}a`);
    }), refused);

    // Nobody can change the links of a version that is there already.
    const release = path.join(app.releases, "r");
    const again = (/** @type {string} */ root, /** @type {string} */ shared) => () => writePhpFiles({ paths: env.paths, sys: fakeSystem().sys }, release, parseManifest(phpManifest("toko", { root, shared: [shared] })));
    assert.throws(again("public", "data"), /^DeployError: versi ini tidak dapat diaktifkan lagi: symlink di folder publik paket menuju terlalu banyak folder dan berkas untuk diperiksa\. Perbaiki symlink itu di kode aplikasi, lalu lakukan deployment baru$/);
    fs.rmSync(path.join(release, "public"), { recursive: true });
    fs.mkdirSync(path.join(release, "public"));
    for (let i = 0; i < 201; i += 1) fs.symlinkSync("../data", path.join(release, `public/l${i}`));
    fs.symlinkSync("../../shared/data", path.join(release, "data"));
    assert.throws(again("public", "data"), /^DeployError: versi ini tidak dapat diaktifkan lagi: folder publik di paket memiliki lebih dari 200 jalan ke folder data melalui symlink\. Perbaiki symlink itu di kode aplikasi, lalu lakukan deployment baru$/);

    const logs = check(".", (at, link) => {
      const place = (/** @type {number} */ i) => `node_modules/.pnpm/p${i % 400}@1.0.0/node_modules/`;
      for (let i = 0; i < 400; i += 1) {
        for (const file of ["package.json", "dist/index.js", "dist/lib/a.js"]) fs.writeFileSync(at(`${place(i)}p${i}/${file}`), "");
        for (const needs of [i + 1, i + 7, i + 50]) link(`${place(i)}p${needs % 400}`, `../../p${needs % 400}@1.0.0/node_modules/p${needs % 400}`);
        if (i < 40) link(`node_modules/p${i}`, `.pnpm/p${i}@1.0.0/node_modules/p${i}`);
      }
      link("data", "../../shared/data");
    });
    assert.deepEqual(logs, ["[deploy] Folder data yang ditutup untuk pengunjung: data."]);
  });

  it("a public folder that is a link to something outside of the package is refused", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    fs.mkdirSync(path.join(app.shared, "data"));
    fs.writeFileSync(path.join(app.shared, "data", "index.php"), "<?php\n");
    await assert.rejects(send({ shared: ["data"], root: "web" }, { web: path.join(app.shared, "data") }), /folder root "web" di paket menunjuk ke luar paket/);
    assert.deepEqual(fs.readdirSync(app.releases), []);
  });

  it("a rollback to a version with such a public folder is allowed, and the log says what cannot be protected", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    await send({ shared: ["data"], root: "web" }, { web: "public" });
    fs.writeFileSync(path.join(app.shared, "data", "index.php"), "<?php\n");
    fs.unlinkSync(path.join(app.current, "web")); // 0.6.0 accepted this
    fs.symlinkSync(path.join(app.shared, "data"), path.join(app.current, "web"));
    await send({ shared: ["data"] });
    const fake = fakeSystem();
    await rollback({ paths: env.paths, sys: fake.sys, name: "toko", stableMs: 0 });
    assert.equal(fs.readlinkSync(path.join(app.current, "web")), path.join(app.shared, "data"));
    assert.deepEqual(rules(), ["", ""]);
    assert.deepEqual(fake.logs.filter((line) => /peringatan|pengunjung/.test(line)), [
      '[deploy] peringatan: folder root "web" di versi ini menunjuk ke luar paket, sehingga berkas yang disimpan aplikasi di sana tidak dapat dilindungi dari pengunjung. Pakai folder biasa di dalam paket, lalu deploy ulang.',
    ]);
  });

  it("a link that the app made in a folder of its own does not stop its rollback or change the rules", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    await send({ shared: ["public/uploads"] });
    await send({ shared: ["storage"] });
    fs.rmdirSync(path.join(app.shared, "public", "uploads"));
    for (const target of [app.dir, "/", path.join(app.shared, "public", "uploads")]) {
      fs.symlinkSync(target, path.join(app.shared, "public", "uploads"));
      await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "toko", stableMs: 0 });
      assert.deepEqual(rules(), ["uploads", ""], target);
      await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "toko", stableMs: 0 });
      fs.unlinkSync(path.join(app.shared, "public", "uploads"));
    }
  });

  it("the nearest .htaccess that opens or closes a folder to everyone decides, up to the public folder", async () => {
    await register("toko");
    // As CodeIgniter 3 has it in application/.
    const deny = "<IfModule authz_core_module>\n\tRequire all denied\n</IfModule>\n<IfModule !authz_core_module>\n\tDeny from all\n</IfModule>\n";
    const open = "Require all granted\n";
    const pictures = 'Deny from all\n<FilesMatch "\\.jpg$">\nAllow from all\n</FilesMatch>\n';
    for (const [over, files, expected, links] of /** @type {[Record<string, unknown>, Record<string, string>, string[], Record<string, string>?][]} */ ([
      [{ root: ".", shared: ["app/uploads"] }, { "app/.htaccess": deny }, ["", "app/uploads"]],
      [{ root: ".", shared: ["app/a/uploads"] }, { "app/.htaccess": deny }, ["", "app/a/uploads"]],
      [{ root: ".", shared: ["app/a/uploads"] }, { "app/.htaccess": deny, "app/a/uploads/.gitkeep": "", "app/a/.htaccess": "Options -Indexes" }, ["", "app/a/uploads"]],
      [{ root: ".", shared: ["uploads", "app/data"] }, { ".htaccess": deny }, ["", "app/data|uploads"]],
      [{ root: "./", shared: ["uploads", "app/data"] }, { ".htaccess": deny }, ["", "app/data|uploads"]],
      [{ shared: ["public/uploads"] }, { "public/.htaccess": deny }, ["", "uploads"]],
      [{ shared: ["public/uploads"], root: "./public/" }, { "public/.htaccess": deny }, ["", "uploads"]],
      // Nearer ones that open it: the name decides.
      [{ root: ".", shared: ["app/uploads", "app/data"] }, { "app/.htaccess": deny, "app/uploads/.htaccess": open, "app/data/.htaccess": open }, ["app/uploads", "app/data"]],
      [{ root: ".", shared: ["app/uploads"] }, { "app/.htaccess": deny, "app/uploads/.htaccess": pictures }, ["app/uploads", ""]],
      [{ root: ".", shared: ["app/a/uploads"] }, { "app/.htaccess": deny, "app/a/.htaccess": open }, ["app/a/uploads", ""]],
      [{ root: ".", shared: ["app/a/uploads"] }, { "app/.htaccess": open, "app/a/.htaccess": deny }, ["", "app/a/uploads"]],
      // One that only denies more opens nothing.
      [{ root: ".", shared: ["app/uploads"] }, { "app/.htaccess": deny, "app/uploads/.htaccess": '<FilesMatch "\\.php$">\nDeny from all\n</FilesMatch>' }, ["", "app/uploads"]],
      // Above the public folder Apache does not look either; a folder beside it is closed.
      [{ shared: ["public/uploads"] }, { ".htaccess": deny }, ["uploads", ""]],
      [{ root: "app/web", shared: ["app/web/uploads"] }, { "app/.htaccess": deny }, ["uploads", ""]],
      [{ root: "./app/web/", shared: ["app/web/uploads"] }, { "app/.htaccess": deny }, ["uploads", ""]],
      [{ shared: ["lib/uploads"] }, { "lib/.htaccess": deny }, ["", "x"], { "public/x": "../lib/uploads" }],
      // Never through a link.
      [{ root: ".", shared: ["app/uploads"] }, { "app/x.php": "", "rules": deny }, ["app/uploads", ""], { "app/.htaccess": "../rules" }],
    ])) {
      await send(over, links, files);
      assert.deepEqual(rules(), expected, JSON.stringify([over, files]));
    }
    await send({ root: ".", shared: ["app/uploads"] }, {}, { "app/.htaccess": deny });
    await send({ root: ".", shared: ["app/uploads"] });
    assert.deepEqual(rules(), ["app/uploads", ""]);
    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "toko", stableMs: 0 });
    assert.deepEqual(rules(), ["", "app/uploads"]);
  });

  it("a damaged list of closed folders: all of them are closed, and the log says so", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    await send({ root: ".", shared: ["uploads", "img/ktp"] }, {}, { "img/ktp/.htaccess": "Require all denied" });
    assert.deepEqual(rules(), ["uploads", "img/ktp"]);
    const list = path.join(fs.realpathSync(app.current), ".shiplite", "denied.json");
    await send({ shared: ["public/uploads"] });
    for (const damage of ["", "{", '{"a":1}', "[1]", "null", null]) {
      fs.rmSync(list, { recursive: true });
      if (damage === null) fs.mkdirSync(list);
      else fs.writeFileSync(list, damage);
      const fake = fakeSystem();
      await rollback({ paths: env.paths, sys: fake.sys, name: "toko", stableMs: 0 });
      assert.deepEqual(rules(), ["", "img/ktp|uploads"], String(damage));
      assert.deepEqual(fake.logs.filter((line) => /peringatan|pengunjung/.test(line)), [
        "[deploy] peringatan: daftar folder tertutup di versi ini rusak, sehingga semua folder data ditutup untuk pengunjung. Deploy ulang untuk memperbaikinya.",
        "[deploy] Folder data yang ditutup untuk pengunjung: img/ktp, uploads.",
      ]);
      await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "toko", stableMs: 0 });
    }
  });

  it("a .htaccess in the package that denies everything closes its folder, also after a rollback", async () => {
    await register("toko");
    const files = {
      "uploads/.htaccess": "Order allow,deny\r\nDENY FROM ALL\r\n",
      "img/produk/.htaccess": '<FilesMatch "\\.php$">\n  Require all denied\n</FilesMatch>\n',
      "img/produk/a b/.htaccess": "<IfModule mod_authz_core.c>\nRequire all denied\n</IfModule>\n",
      "storage/app/public/ktp/.htaccess": "Require all denied",
    };
    const expected = ["foto|img/produk", "foto/ktp|img/produk/a.b|storage|uploads"];
    await send({ shared: ["uploads", "img/produk", "storage"], root: "." }, { foto: "storage/app/public" }, files);
    assert.deepEqual(rules(), expected);
    await send({ shared: ["uploads", "img/produk", "storage"], root: "." });
    assert.deepEqual(rules(), ["img/produk|uploads", "storage"]);
    await rollback({ paths: env.paths, sys: fakeSystem().sys, name: "toko", stableMs: 0 });
    assert.deepEqual(rules(), expected);
  });

  it("the deployment log names the open and the closed folders in one line, if there are any", async () => {
    await register("toko");
    assert.deepEqual(await send({ shared: ["data", "uploads", "img/produk"], root: "." }), ["[deploy] Folder data yang dapat dibuka pengunjung: img/produk, uploads. Ditutup untuk pengunjung: data."]);
    assert.deepEqual(await send({ shared: ["public/uploads", "data"] }), ["[deploy] Folder data yang dapat dibuka pengunjung: uploads."]);
    assert.deepEqual(await send({ shared: ["data"] }, { "public/a\nb": "../data" }), ["[deploy] Folder data yang ditutup untuk pengunjung: a?b."]);
    assert.deepEqual(await send({ shared: ["public/uploads"] }, { "public/blog": "." }), ["[deploy] Folder data yang dapat dibuka pengunjung: blog/uploads, uploads."]);
    assert.deepEqual(await send({ shared: ["data", "storage"] }), []);
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`public/x${String(i).padStart(2, "0")}`, "../data"]));
    assert.deepEqual(await send({ shared: ["data"] }, many), ["[deploy] Folder data yang ditutup untuk pengunjung: x00, x01, x02, x03, x04, x05, x06, x07, x08, x09, dan 2 lainnya."]);
  });

  it("a rollback writes the same rules", async () => {
    await register("toko");
    const app = appPaths(env.paths, "toko");
    await send({ shared: ["public/uploads"] });
    fs.rmSync(path.join(app.current, ".shiplite"), { recursive: true }); // as a release from before 0.6.1
    await send({});
    assert.deepEqual(rules(), ["", ""]);
    const fake = fakeSystem();
    await rollback({ paths: env.paths, sys: fake.sys, name: "toko", stableMs: 0 });
    assert.deepEqual(rules(), ["uploads", ""]);
    assert.deepEqual(fake.logs.filter((line) => /pengunjung/.test(line)), ["[deploy] Folder data yang dapat dibuka pengunjung: uploads."]);
  });
});
