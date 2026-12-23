// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filesToRead } from "../lib/detect.js";
import { codes, composer, DENY, FRONT, laravelRepo, parsed, php, run, shared, text } from "./detect-helpers.js";

/** @typedef {import("./detect-helpers.js").Detection} Detection */

describe(".htaccess", () => {
  const site = (/** @type {string} */ rules, extra = {}) => php({ "composer.json": composer(), "public/index.php": 1, "public/.htaccess": rules, ...extra });

  it("the files the usual frameworks bring give no note", () => {
    for (const rules of [
      `<IfModule mod_rewrite.c>\n${FRONT}RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]\nRewriteCond %{REQUEST_URI} (.+)/$\nRewriteRule ^ %1 [L,R=301]\nRewriteRule ^ index.php [L]\n</IfModule>\n`,
      `${FRONT}RewriteRule ^([\\s\\S]*)$ index.php/$1 [L,NC,QSA]\nRewriteRule ^ http://%1%{REQUEST_URI} [R=301,L]\n<IfModule !mod_rewrite.c>\nErrorDocument 404 index.php\n</IfModule>\nServerSignature Off\n`,
      `DirectoryIndex index.php\nOptions -Indexes\n${FRONT}RewriteRule ^index\\.php(?:/(.*)|$) %{ENV:BASE}/$1 [R=308,L]\nRewriteRule ^ %{ENV:BASE}/index.php [L]\n<IfModule !mod_rewrite.c>\nRedirectMatch 307 ^/$ /index.php/\n</IfModule>\n`,
      `Require all granted\n${FRONT}RewriteRule ^\\.well-known/ - [L]\nRewriteRule /\\.|^\\.|^wp-(login|admin) - [F]\nRewriteRule . index.php [L]\n`,
      `RewriteCond %{HTTPS} off\nRewriteRule ^(.*)$ https://%{HTTP_HOST}%{REQUEST_URI} [L,R=301]\nRewriteRule (.*) https://www.example.com/$1 [R=301,L]\nRedirect permanent / https://www.example.com/\n`,
      "# Redirect /a /b\nHeader set X-Frame-Options DENY\nExpiresActive on\nAddOutputFilterByType DEFLATE text/html\nAddType image/svg+xml svg\n<FilesMatch \"\\.(jpg|png)$\">\nHeader set Cache-Control \"max-age=60\"\n</FilesMatch>\n<Files .env>\nDeny from all\n</Files>\n<FilesMatch \"^\\.\">\nRequire all denied\n</FilesMatch>\n",
      "<IfModule mod_php5.c>\nphp_value upload_max_filesize 9M\n</IfModule>\n",
      `${FRONT}RewriteRule ^(.*)$ index.php?/$1 [L,QSA]\n`,
    ]) assert.deepEqual(codes(site(rules)), [], rules);
    // In the root of a project with a public folder: sends everything there, or closes the rest.
    for (const rules of ["RewriteRule ^$ public/ [L]\nRewriteRule (.*) public/$1 [L]\n", DENY, "RewriteRule ^(\\.well-known/.*)$ $1 [L]\nRewriteRule ^(.*) /public/$1 [L]\n"]) {
      assert.deepEqual(codes(site("", { ".htaccess": rules })), [], rules);
    }
  });

  it("other rules are named by their kind", () => {
    for (const [rules, kind] of /** @type {[string, RegExp][]} */ ([
      ["RewriteRule ^produk/([0-9]+)$ produk.php?id=$1 [L]\n", /pengalihan alamat/],
      ["RewriteRule ^([^.]+)$ $1.php [NC,L]\n", /pengalihan alamat/],
      ["rewriterule ^lama$ https://example.com/baru [R=301]\n", /pengalihan alamat/],
      ["Redirect 301 /lama /baru\n", /pengalihan alamat/],
      ["RedirectMatch ^/a/(.*)$ /b/$1\n", /pengalihan alamat/],
      ["ErrorDocument 404 /404.php\n", /halaman kesalahan/],
      ['AuthType Basic\nAuthName "x y"\nAuthUserFile /home/a/.htpasswd\nRequire valid-user\n', /kata sandi/],
      ["<FilesMatch \"\\.(sql|log)$\">\nDeny from all\n</FilesMatch>\n", /pembatasan akses/],
      ["Order deny,allow\nDeny from 192.0.2.7\n", /pembatasan akses/],
      ["RewriteRule ^config/ - [F,L]\n", /pembatasan akses/],
      ["php_value upload_max_filesize 64M\n", /pengaturan PHP/],
    ])) {
      const r = site(rules);
      assert.deepEqual(codes(r), ["php-htaccess"], rules);
      assert.match(text(r, "php-htaccess"), kind, rules);
      assert.match(text(r, "php-htaccess"), /^public\/\.htaccess /);
      assert.doesNotMatch(text(r, "php-htaccess"), /example\.com|htpasswd|192\.0/);
    }
    assert.match(text(site("RewriteEngine On\r\n  Redirect /a /b\r\n"), "php-htaccess"), /pengalihan alamat/, "line ends of Windows");
    const both = site("ErrorDocument 404 /a\nRedirect /a /b\nRedirect /c /d\n", { ".htaccess": "AuthType Basic\n" });
    assert.equal(codes(both).length, 1);
    assert.match(text(both, "php-htaccess"), /\.htaccess dan public\/\.htaccess/);
    assert.equal(text(both, "php-htaccess").match(/pengalihan/g)?.length, 1);
  });

  const NOT_FILE = "RewriteEngine On\nRewriteCond %{REQUEST_FILENAME} !-d\nRewriteCond %{REQUEST_FILENAME} !-f\n";
  const param = (/** @type {Detection} */ r) => r.manifest.path_param;

  it("a front controller that gets the whole address as one parameter: path_param, without a note", () => {
    for (const [rule, name] of [
      ["RewriteRule ^(.+)$ index.php?url=$1 [QSA,L]", "url"], ["RewriteRule ^(.*)$ index.php?page=$1 [L]", "page"], ["RewriteRule ^(.*)$ /index.php?q=$1", "q"],
      ["RewriteRule (.*) index.php?url=$1 [NC,L,QSA]", "url"], ['RewriteRule "^/?(.*)$" "index.php?_route_=$1" [L]', "_route_"], ["RewriteRule ^([^?]*) index.php?r=$1 [L,QSA]", "r"],
    ]) {
      for (const rules of [`${NOT_FILE}${rule}\n`, `${NOT_FILE}RewriteCond %{REQUEST_FILENAME} !-l\n${rule}\n`.replaceAll("\n", "\r\n"), `<IfModule mod_rewrite.c>\n${NOT_FILE}${rule}\n</IfModule>\n`]) {
        const root = php({ "index.php": 1, "composer.json": composer(), "vendor.txt": 1, ".htaccess": rules });
        assert.deepEqual([param(root), codes(root)], [name, ["php-public-root"]], rules);
        const inPublic = site(rules, { ".htaccess": "RewriteEngine on\nRewriteRule ^(.*) public/$1 [L]\n" });
        assert.deepEqual([param(inPublic), codes(inPublic)], [name, []], rules);
      }
    }
    // Written with the public folder in front, and next to a rule that does need a note.
    assert.equal(param(site(`${NOT_FILE}RewriteRule ^(.*)$ /public/index.php?url=$1 [L]\n`)), "url");
    const mixed = site(`Redirect /a /b\n${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [L]\n`);
    assert.deepEqual([param(mixed), codes(mixed)], ["url", ["php-htaccess"]]);
    assert.doesNotMatch(text(mixed, "php-htaccess"), /url/);
    // The root sends the same parameter along; it does arrive.
    const twice = site(`${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [L]\n`, { ".htaccess": `${NOT_FILE}RewriteRule ^(.*)$ public/index.php?url=$1 [L]\n` });
    assert.deepEqual([param(twice), codes(twice)], ["url", []]);
    assert.equal("path_param" in site(`${FRONT}RewriteRule ^ index.php [L]\n`).manifest, false);
  });

  it("anything else with a parameter keeps the note", () => {
    for (const rules of [
      `${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1&lang=id [L]\n`, `${NOT_FILE}RewriteRule ^([a-z]+)/(.*)$ index.php?c=$1&m=$2 [L]\n`,
      `${NOT_FILE}RewriteRule ^produk/(.*)$ index.php?id=$1 [L]\n`, `${NOT_FILE}RewriteRule ^([^/]+)/?$ index.php?page=$1 [L]\n`, `${NOT_FILE}RewriteRule ^(.*)$ index.php?url=/$1 [L]\n`,
      `${NOT_FILE}RewriteRule ^(.*)$ app.php?url=$1 [L]\n`, `${NOT_FILE}RewriteRule ^(.*)$ admin/index.php?url=$1 [L]\n`, `${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [R=301,L]\n`,
      `${NOT_FILE}RewriteCond %{REQUEST_URI} !^/api\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n`, `${NOT_FILE}RewriteRule ^(.*)$ index.php?${"a".repeat(32)}=$1 [L]\n`,
      // Without the condition, or with it used up by the rule before, files go there too.
      "RewriteRule ^(.*)$ index.php?url=$1 [L]\n", `${NOT_FILE}RewriteRule ^a$ index.php [L]\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n`,
      "RewriteCond %{REQUEST_FILENAME} !-f [OR]\nRewriteCond %{REQUEST_FILENAME} !-d\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n",
    ]) {
      const r = site(rules, { "public/admin/a.php": 1 });
      assert.deepEqual([param(r), codes(r)], [undefined, ["php-htaccess"]], rules);
    }
    assert.match(text(site("RewriteRule ^(.*)$ index.php?url=$1 [L]\n"), "php-htaccess"), /index\.php\?url=.*Parameter url kosong.*REQUEST_URI/);
    assert.match(text(site("RewriteRule ^([a-z]+)/(.*)$ index.php?c=$1&m=$2&lang=id [L]\n"), "php-htaccess"), /index\.php\?c=, index\.php\?m= dan index\.php\?lang=.*Parameter c, m dan lang kosong/);
  });

  it("rules beside the one for path_param keep their note, also with the same parameter", () => {
    const WHOLE = `${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [QSA,L]\n`;
    for (const [rules, wanted, no] of /** @type {[string, RegExp, RegExp][]} */ ([
      ["RewriteRule ^admin/(.*)$ admin/index.php?url=$1 [L]\n", /(?:pengalihan alamat|public\/admin\/index\.php).*index\.php\?url=.*Parameter url selalu berisi alamat lengkap/, /kosong/],
      ["RewriteRule ^produk/(.*)$ index.php?url=$1&tipe=produk [L]\n", /index\.php\?url= dan index\.php\?tipe=.*Parameter tipe kosong.*Parameter url selalu berisi alamat lengkap/, /url (?:dan tipe )?kosong/],
      ["RewriteRule ^blog/(.*)$ index.php?url=$1 [L]\n", /index\.php\?url=.*Parameter url selalu berisi alamat lengkap/, /kosong/],
      ["RewriteRule ^a/(.*)$ index.php?url=$1 [L]\nRewriteRule ^b/(.*)$ index.php?id=$1 [L]\n", /index\.php\?url= dan index\.php\?id=.*Parameter id kosong/, /url kosong/],
    ])) {
      for (const [all, extra] of /** @type {[string, Record<string, string>][]} */ ([[rules + WHOLE, {}], [WHOLE + rules, {}], [WHOLE, { ".htaccess": rules }]])) {
        const r = site(all, { "public/admin/index.php": 1, ...extra });
        assert.deepEqual([param(r), codes(r)], ["url", ["php-htaccess"]], all);
        assert.match(text(r, "php-htaccess"), wanted);
        assert.doesNotMatch(text(r, "php-htaccess"), no);
      }
    }
    // A second whole rule with another name does not arrive.
    const second = site(WHOLE, { ".htaccess": `${NOT_FILE}RewriteRule ^(.*)$ public/index.php?page=$1 [L]\n` });
    assert.equal(param(second), "url");
    assert.match(text(second, "php-htaccess"), /Parameter page kosong/);
  });

  it("a root .htaccess that sends everything to the index.php of the public folder: path_param too", () => {
    const front = `${NOT_FILE}RewriteRule ^(.*)$ public/index.php?url=$1 [QSA,L]\n`;
    const above = (/** @type {string} */ rules, own = "") => site(own, { ".htaccess": rules });
    // Its files had addresses with public/ in them, unless a rule adds that.
    const r = above(front);
    assert.deepEqual([param(r), codes(r)], ["url", ["php-htaccess"]]);
    assert.match(text(r, "php-htaccess"), /tanpa public\//);
    assert.doesNotMatch(text(r, "php-htaccess"), /url|kosong|tidak dibaca/);
    const other = above(`Redirect /a /b\n${front}`);
    assert.match(text(other, "php-htaccess"), /pengalihan alamat.*tanpa public\//);
    for (const assets of ["RewriteRule ^(css|js|img)/(.*)$ public/$1/$2 [L]\n", "RewriteCond %{DOCUMENT_ROOT}/public/$1 -f\nRewriteRule ^(.*)$ public/$1 [L]\n", "RewriteRule ^(.+\\.css)$ /public/$1 [L]\n"]) {
      const quiet = above(assets + front);
      assert.deepEqual([param(quiet), codes(quiet)], ["url", []], assets);
    }
    assert.deepEqual(codes(above(`RewriteRule ^(.+\\.css)$ /public/$1 [R=301,L]\n${front}`)), ["php-htaccess"]);
    // The public folder has its own front controller without a parameter.
    assert.equal(param(above(front, `${FRONT}RewriteRule ^ index.php [L]\n`)), "url");
    // Another index.php, or for a part of the addresses: only the note.
    for (const rules of [`${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [L]\n`, `${NOT_FILE}RewriteRule ^(.*)$ web/index.php?url=$1 [L]\n`, `${NOT_FILE}RewriteRule ^a/(.*)$ public/index.php?url=$1 [L]\n`, "RewriteRule ^(.*)$ public/index.php?url=$1 [L]\n"]) {
      const note = above(rules);
      assert.deepEqual([param(note), codes(note)], [undefined, ["php-htaccess"]], rules);
      assert.match(text(note, "php-htaccess"), /Parameter url kosong/);
    }
    parsed(r);
  });

  it("other ways to write the rule for the whole address", () => {
    const PASS = "RewriteCond %{REQUEST_FILENAME} -f [OR]\nRewriteCond %{REQUEST_FILENAME} -d\nRewriteRule ^ - [L]\n";
    for (const rules of [
      `${NOT_FILE}RewriteRule ^(.*)/?$ index.php?url=$1 [QSA,L]\n`, `${NOT_FILE}RewriteRule ^(.+)/?$ index.php?url=$1 [L]\n`,
      `${PASS}RewriteRule ^(.*)$ index.php?url=$1 [QSA,L]\n`, `${PASS}RewriteCond %{REQUEST_FILENAME} !-l\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n`,
      "RewriteCond %{REQUEST_FILENAME} -l [NC,OR]\nRewriteCond %{REQUEST_FILENAME} -f\nRewriteRule ^.*$ - [NC,L]\nRewriteRule ^(.*)$ index.php?url=$1\n",
      "RewriteCond %{REQUEST_FILENAME} -f\nRewriteRule .* - [END]\nRewriteRule ^(.*)$ index.php?url=$1\n",
    ]) assert.deepEqual([param(site(rules)), codes(site(rules))], ["url", []], rules);
    for (const rules of [
      // Without the slash at the end, a part of the files, both at once, or no end of the rules.
      `${NOT_FILE}RewriteRule ^(.*?)/?$ index.php?url=$1 [L]\n`, `${NOT_FILE}RewriteRule ^(.*)/$ index.php?url=$1 [L]\n`,
      "RewriteCond %{REQUEST_FILENAME} -d\nRewriteRule ^ - [L]\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n",
      "RewriteCond %{REQUEST_FILENAME} -f\nRewriteCond %{REQUEST_FILENAME} -d\nRewriteRule ^ - [L]\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n",
      "RewriteCond %{REQUEST_FILENAME} -f\nRewriteRule ^css/ - [L]\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n",
      "RewriteCond %{REQUEST_FILENAME} -f\nRewriteRule ^ - [E=a:b]\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n",
      "RewriteCond %{REQUEST_FILENAME} -f [OR]\nRewriteCond %{HTTP_HOST} ^a\nRewriteRule ^ - [L]\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n",
      `RewriteRule ^(.*)$ index.php?url=$1 [L]\n${PASS}`, `${PASS}RewriteCond %{REQUEST_URI} !^/api\nRewriteRule ^(.*)$ index.php?url=$1 [L]\n`,
    ]) assert.deepEqual([param(site(rules)), codes(site(rules))], [undefined, ["php-htaccess"]], rules);
  });

  it("a second front controller only gets its own address: named, with what still works", () => {
    const MAIN = `${NOT_FILE}RewriteRule ^ index.php [L]\n`;
    const admin = { "public/admin/index.php": 1 };
    for (const rule of [
      "RewriteRule ^admin/(.*)$ admin/index.php [QSA,L]", "RewriteRule ^admin/(.*)$ admin/index.php/$1 [L]", "RewriteRule ^admin /admin/index.php", "RewriteRule ^masuk$ admin/index.php [L]",
      "RewriteCond %{REQUEST_URI} ^/admin\nRewriteRule ^(.*)$ admin/index.php [L]", "RewriteRule ^admin/(.*)$ /toko/admin/index.php [L]", "RewriteBase /toko/\nRewriteRule ^admin/(.*)$ admin/index.php [L]",
    ]) {
      const r = site(`${rule}\n${MAIN}`, admin);
      assert.deepEqual(codes(r), ["php-htaccess"], rule);
      assert.match(text(r, "php-htaccess"), /^public\/\.htaccess .*public\/admin\/index\.php\. .*hanya menjawab \/admin\/.*index\.php utama.*aplikasi tersendiri/, rule);
      assert.doesNotMatch(text(r, "php-htaccess"), /pengalihan|Parameter/, rule);
    }
    // Its own address works here too, and without that file there is no second one.
    for (const pattern of ["^admin$", "^admin/$", "^admin/?$", "^/?admin(/)?$", "^admin/(index\\.php)?$", "^admin/index\\.php$"]) {
      assert.deepEqual(codes(site(`RewriteRule ${pattern} admin/index.php [L]\n${MAIN}`, admin)), [], pattern);
    }
    assert.deepEqual(codes(site(`RewriteRule ^admin/(.*)$ admin/index.php [L]\n${MAIN}`, { "public/admin/a.css": 1 })), []);
    assert.deepEqual(codes(site(MAIN, { ...admin, ".htaccess": "RewriteRule ^admin/?$ public/admin/index.php [L]\nRewriteRule ^(.*)$ public/$1 [L]\n" })), []);
    assert.match(text(site(`RewriteRule ^admin/(.*)$ admin/index.php [R=301,L]\n${MAIN}`, admin), "php-htaccess"), /pengalihan alamat/);

    const asked = site(`RewriteRule ^admin/(.*)$ admin/index.php?p=$1 [L]\n${MAIN}`, admin);
    assert.match(text(asked, "php-htaccess"), /hanya menjawab \/admin\/.*Parameter p kosong/);
    assert.doesNotMatch(text(asked, "php-htaccess"), /pengalihan/);

    // The .htaccess of the folder itself.
    const api = (/** @type {string} */ rules, extra = {}) => site(MAIN, { "public/api/index.php": 1, "public/api/.htaccess": rules, ...extra });
    for (const rules of [
      "RewriteRule ^ index.php [L]\n", MAIN, "RewriteRule ^(.*)$ index.php?url=$1 [QSA,L]\n", "RewriteRule ^v1/(.*)$ index.php/$1 [L]\n",
      "RewriteBase /api/\nRewriteRule ^index\\.php$ - [L]\nRewriteRule . /api/index.php [L]\n", "RewriteBase /toko/api/\nRewriteRule ^ index.php [L]\n", "RewriteRule ^ /toko/public/api/index.php [L]\n",
      // Symfony writes the address of the folder itself in front.
      "RewriteBase /\nRewriteCond %{REQUEST_URI}::$0 ^(/.+)/(.*)::\\2$\nRewriteRule .* - [E=BASE:%1]\nRewriteRule ^ %{ENV:BASE}/index.php [L]\n",
    ]) {
      const r = api(rules);
      assert.deepEqual(codes(r), ["php-htaccess"], rules);
      assert.match(text(r, "php-htaccess"), /^public\/api\/\.htaccess .*public\/api\/index\.php\. .*hanya menjawab \/api\//, rules);
    }
    // To the main one, to a file that is not there, or for its own address only.
    for (const rules of ["RewriteRule ^ /index.php [L]\n", "RewriteRule ^ ../index.php [L]\n", "RewriteBase /\nRewriteRule ^ index.php [L]\n", "RewriteRule ^ /toko/index.php [L]\n", "RewriteRule ^$ index.php [L]\n", "RewriteRule ^(index\\.php)?$ index.php [L]\n"]) {
      assert.deepEqual(codes(api(rules)), [], rules);
    }
    assert.deepEqual(codes(site(MAIN, { "public/api/a.txt": 1, "public/api/.htaccess": MAIN })), []);

    // Without a public folder, from the root .htaccess, in Laravel, and more than one.
    assert.match(text(php({ "index.php": 1, "admin/index.php": 1, "admin/.htaccess": MAIN }), "php-htaccess"), /^admin\/\.htaccess .*hanya menjawab \/admin\//);
    assert.match(text(site(MAIN, { ...admin, ".htaccess": "RewriteRule ^admin/(.*)$ public/admin/index.php [L]\nRewriteRule ^(.*)$ public/$1 [L]\n" }), "php-htaccess"), /^\.htaccess .*hanya menjawab \/admin\//);
    assert.match(text(php({ ...laravelRepo("^13.0"), "public/api/index.php": 1, "public/api/.htaccess": MAIN }), "php-htaccess"), /\/api\//);
    assert.match(text(api(MAIN, { ...admin, "public/admin/.htaccess": MAIN }), "php-htaccess"), /hanya menjawab \/admin\/ dan \/api\//);
    // Outside the public folder nothing of it can be opened.
    const outside = site(MAIN, { "api/index.php": 1, ".htaccess": "RewriteRule ^api/(.*)$ api/index.php [L]\nRewriteRule ^(.*)$ public/$1 [L]\n" });
    assert.match(text(outside, "php-htaccess"), /Folder api berada di luar folder public.*aplikasi tersendiri/);
    assert.doesNotMatch(text(outside, "php-htaccess"), /hanya menjawab/);
    // With one in both places, a slash in front means the folder of the file with the rule.
    const slash = "RewriteRule ^admin/(.*)$ /admin/index.php [L]\n";
    assert.match(text(site(MAIN, { ...admin, "admin/index.php": 1, ".htaccess": slash }), "php-htaccess"), /untuk admin\/index\.php/);
    assert.match(text(site(slash + MAIN, { ...admin, "admin/index.php": 1 }), "php-htaccess"), /untuk public\/admin\/index\.php/);
    // An index.php next to the public folder is the old main one, not a second one; a static site runs none.
    assert.deepEqual(codes(site(MAIN, { "index.php": 1, ".htaccess": MAIN })), []);
    assert.deepEqual(codes(run({ "index.html": 1, "api/index.php": 1, ".htaccess": "RewriteRule ^api/(.*)$ api/index.php [L]\n" })), []);
  });

  it("the folder of the project on the old server is left out of a target", () => {
    const seen = (/** @type {Detection} */ r) => [param(r), codes(r)];
    for (const [name, base, rule] of [
      [undefined, "", "RewriteRule ^(.*)$ /toko/index.php/$1 [L]\n"], [undefined, "RewriteBase /toko/\n", "RewriteRule . /toko/index.php [L]\n"], ["url", "", "RewriteRule ^(.*)$ /toko/index.php?url=$1 [QSA,L]\n"],
      ["url", "RewriteBase /toko/\n", "RewriteRule ^(.*)$ index.php?url=$1 [L]\n"], ["url", 'RewriteBase "/toko"\n', "RewriteRule ^(.*)$ index.php?url=$1 [L]\n"], ["url", "", "RewriteRule ^(.*)$ /~budi/toko-baru/index.php?url=$1 [L]\n"],
    ]) {
      // RewriteBase counts for the whole file, wherever it stands.
      for (const rules of [`${base}${NOT_FILE}${rule}`, `${NOT_FILE}${rule}${base}`]) {
        assert.deepEqual(seen(site(rules)), [name, []], rules);
        assert.deepEqual(seen(php({ "index.php": 1, "composer.json": composer(), ".htaccess": rules })), [name, ["php-public-root"]], rules);
      }
    }
    // With the public folder behind it, in both files. A base that is only a folder with other files changes nothing.
    const front = `${NOT_FILE}RewriteRule ^(.*)$ /toko/public/index.php?url=$1 [L]\n`;
    assert.deepEqual(seen(site("", { ".htaccess": `RewriteRule ^(css|js)/(.*)$ /toko/public/$1/$2 [L]\n${front}` })), ["url", []]);
    assert.deepEqual(seen(site(front)), ["url", []]);
    assert.deepEqual(seen(site(`RewriteBase /toko/public/\n${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [L]\n`)), ["url", []]);
    assert.deepEqual(seen(site(`RewriteBase /app/\n${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [L]\n`, { "app/a.php": 1 })), ["url", []]);
    // The last RewriteBase counts.
    assert.deepEqual(seen(site(`RewriteBase /admin/\n${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [L]\nRewriteBase /toko/\n`, { "public/admin/index.php": 1 })), ["url", []]);
    // Another address of the app, a folder that is there, and a part of the addresses.
    for (const rules of ["RewriteRule ^lama/(.*)$ /baru/$1 [L]\n", `${NOT_FILE}RewriteRule ^(.*)$ /lib/index.php?url=$1 [L]\n`, `${NOT_FILE}RewriteRule ^blog/(.*)$ /toko/index.php?url=$1 [L]\n`]) {
      assert.deepEqual(seen(site(rules, { "public/lib/a.php": 1 })), [undefined, ["php-htaccess"]], rules);
    }
  });

  it("a target with a scheme is a redirect, without a word about parameters", () => {
    for (const target of ["https://example.com/index.php?id=7", "http://%{HTTP_HOST}/index.php?page=$1", "%{REQUEST_SCHEME}://example.com/toko/index.php?id=$1", "https://example.com/index.php"]) {
      const r = site(`RewriteRule ^produk/(.*)$ ${target} [R=301,L]\n`);
      assert.match(text(r, "php-htaccess"), /pengalihan alamat/, target);
      assert.doesNotMatch(text(r, "php-htaccess"), /Parameter|index\.php\?|example/, target);
      assert.equal(param(r), undefined);
    }
  });

  it("the public folder with the address of the visitor behind it is what happens here", () => {
    for (const target of ["public%{REQUEST_URI}", "public/%{REQUEST_URI}", "/public%{REQUEST_URI}", "/toko/public%{REQUEST_URI}"]) {
      const rules = `RewriteCond %{REQUEST_URI} !^/public/\nRewriteRule ^(.*)$ ${target} [L]\n`;
      assert.deepEqual(codes(site("", { ".htaccess": rules })), [], target);
      assert.deepEqual([param(site("", { ".htaccess": `${rules}${NOT_FILE}RewriteRule ^(.*)$ public/index.php?url=$1 [L]\n` }))], ["url"]);
    }
    assert.deepEqual(codes(site("", { ".htaccess": "RewriteRule ^(.*)$ arsip%{REQUEST_URI} [L]\n" })), ["php-htaccess"]);
    assert.match(text(site("Redirect 301 /produk https://example.com/index.php?id=7\n"), "php-htaccess"), /pengalihan alamat/);
  });

  it("a proposal with path_param passes parseManifest", () => {
    assert.equal(/** @type {any} */ (parsed(site(`${NOT_FILE}RewriteRule ^(.*)$ index.php?url=$1 [QSA,L]\n`))).path_param, "url");
  });

  it("a static site: the same note, except for what Shiplite does itself", () => {
    const note = run({ "index.html": 1, ".htaccess": "Redirect /a /b\n" });
    assert.deepEqual(codes(note), ["php-htaccess"]);
    assert.deepEqual(codes(run({ "index.html": 1, "404.html": 1, ".htaccess": "ErrorDocument 404 /404.html\nRewriteRule ^([^.]+)$ $1.html [L]\n" })), []);
    // Not read for other languages.
    assert.deepEqual(filesToRead([{ path: "package.json", size: 1 }, { path: ".htaccess", size: 1 }]), ["package.json"]);
  });

  it("a folder closed by its own .htaccess inside the served root must be handled first, in one warning", () => {
    const ci3 = { "index.php": 1, "application/.htaccess": DENY, "application/config/a.php": 1, "application/logs/index.html": 131, "system/.htaccess": "Deny from all\n" };
    for (const repo of [ci3, { ...ci3, "composer.json": composer() }]) {
      const r = php(repo);
      assert.match(text(r, "php-protected-folder"), /Folder application dan system .*\.htaccess.*folder public/);
      // PHP is run there and never shown.
      assert.match(text(r, "php-protected-folder"), /Kode PHP di sana dijalankan dan tidak tampil, tetapi berkas lain dapat dibuka dari internet\./);
      assert.equal(codes(r).includes("php-public-root"), false);
      assert.equal(codes(r).includes("php-htaccess"), false);
      assert.deepEqual(shared(r), ["application/logs"]);
    }
    assert.match(text(php({ "index.php": 1, "admin/.htaccess": "AuthType Basic\nRequire valid-user\n", "admin/index.php": 1 }), "php-protected-folder"), /admin/);
    // Harmless content, and a folder outside the served one.
    assert.equal(codes(php({ "index.php": 1, "img/.htaccess": "Options -Indexes\n<FilesMatch \"\\.php$\">\nDeny from all\n</FilesMatch>\n", "img/a.png": 1 })).includes("php-protected-folder"), false);
    assert.deepEqual(codes(php({ "composer.json": composer(), "public/index.php": 1, "app/.htaccess": DENY, "app/a.php": 1 })), []);
  });

  it("also below another public folder, and in Laravel", () => {
    for (const rules of ["AuthType Basic\nAuthUserFile /home/a/.htpasswd\nRequire valid-user\n", "Require all denied\n"]) {
      for (const base of [{ "composer.json": composer(), "public/index.php": 1 }, laravelRepo("^13.0")]) {
        const r = php({ ...base, "public/admin/.htaccess": rules, "public/admin/index.php": 1 });
        assert.match(text(r, "php-protected-folder"), /Folder public\/admin ditutup/);
        assert.doesNotMatch(text(r, "php-protected-folder"), /htpasswd/);
      }
    }
    assert.match(text(php({ "composer.json": composer(), "webroot/index.php": 1, "webroot/a/b/.htaccess": DENY }), "php-protected-folder"), /webroot\/a\/b/);
  });

  it("every spelling that closes a folder counts, and none that leaves it open", () => {
    const closes = (/** @type {string} */ rules) => codes(site("", { "public/x/.htaccess": rules, "public/x/a.txt": 1 })).includes("php-protected-folder");
    for (const rules of [
      "DENY  FROM\tALL\n", "order allow,deny\n", "Order Deny,Allow\nDeny from all\nAllow from 192.0.2.1\n", "Require   ALL   denied\r\n", "Require ip 192.0.2.0/24\n", "Require local\n",
      "<Limit GET POST>\ndeny from all\n</Limit>\n", "<LimitExcept POST>\ndeny from all\n</LimitExcept>\n", "<Files *>\nDeny from all\n</Files>\n", '<FilesMatch ".*">\nRequire all denied\n</FilesMatch>\n',
      "<RequireNone>\nRequire all granted\n</RequireNone>\n",
      "RewriteEngine On\nRewriteRule .* - [F]\n", "RewriteRule ^ - [F,L]\n", "RewriteRule ^(.*)$ - [R=403,L]\n", 'RewriteRule "^.*$" "-" [forbidden]\n', "Redirect 403 /\n", "RedirectMatch 404 .*\n", "RedirectMatch 403 ^/.*$\n",
    ]) assert.equal(closes(rules), true, rules);
    for (const rules of [
      "Allow from all\n", "Order allow,deny\nAllow from all\n", "Order deny,allow\nDeny from all\nAllow from all\n", "Require all granted\n", "Require not ip 192.0.2.1\nRequire all granted\n", "Deny from 192.0.2.1\n", "<Limit PUT DELETE>\nDeny from all\n</Limit>\n",
      "RewriteCond %{HTTP_USER_AGENT} bad\nRewriteRule .* - [F]\n", "RewriteRule \\.sql$ - [F]\n", "Redirect 403 /x/secret\n", "php_flag engine off\n",
    ]) assert.equal(closes(rules), false, rules);
  });

  it("a protected folder that is shared needs no warning, because the engine closes it", () => {
    const base = { "composer.json": composer(), "web/index.php": 1 };
    for (const files of [
      { "index.php": 1, "logs/.htaccess": DENY, "writable/.htaccess": DENY, "writable/cache/.htaccess": DENY, "writable/index.html": 9 },
      { "index.php": 1, "writable/.gitkeep": 0, "writable/cache/.htaccess": DENY }, { ...base, "web/media/.htaccess": "Require all denied\n" },
      // A folder in an open one, and a name that keeps visitors out whatever the file says.
      { ...base, "web/uploads/.gitkeep": 0, "web/uploads/ktp/.htaccess": DENY }, { "composer.json": composer(), "public/index.php": 1, "public/logs/.htaccess": "AuthType Basic\nRequire valid-user\n" },
      { "index.php": 1, "uploads/.htaccess": DENY, "uploads/old/.htaccess": DENY }, { ...base, "web/cache/.htaccess": DENY },
      { ...base, "web/uploads/.htaccess": "<IfModule authz_core_module>\nRequire all denied\n</IfModule>\n<IfModule !authz_core_module>\nDeny from all\n</IfModule>\n" },
    ]) {
      const r = php(files);
      assert.deepEqual([(shared(r) ?? []).length > 0, codes(r).includes("php-protected-folder")], [true, false], Object.keys(files).join(" "));
    }
    // With composer.json the note about the open root stays.
    assert.deepEqual(codes(php({ "composer.json": composer(), "index.php": 1, "logs/.htaccess": DENY })), ["php-public-root"]);
  });

  it("it does need one when the engine keeps the folder open", () => {
    const base = { "composer.json": composer(), "web/index.php": 1 };
    const named = (/** @type {Record<string, string | number>} */ files) => {
      const r = php({ ...base, ...files });
      return [shared(r), text(r, "php-protected-folder").split(" ditutup")[0]];
    };
    // A password, some visitors only, or a spelling that the engine may not know.
    for (const rules of ["AuthType Basic\nRequire valid-user\n", "Require ip 192.0.2.0/24\n", "Order deny,allow\nDeny from all\nAllow from 192.0.2.1\n", "RewriteRule .* - [F]\n"]) {
      assert.deepEqual(named({ "web/uploads/.htaccess": rules }), [["web/uploads"], "Folder web/uploads"], rules);
    }
    // Only a folder in it is closed, with a password.
    assert.deepEqual(named({ "web/uploads/.gitkeep": 0, "web/uploads/ktp/.htaccess": "AuthType Basic\n" }), [["web/uploads"], "Folder web/uploads/ktp"]);
    // The file does not reach the server: the marker file "empty" keeps the folder out of the package.
    const left = php({ "composer.json": composer(), "index.php": 1, "uploads/.htaccess": DENY, "uploads/empty": 0 });
    assert.deepEqual([shared(left), left.manifest.package.includes("uploads")], [["uploads"], false]);
    assert.match(text(left, "php-protected-folder"), /Folder uploads ditutup/);
    // Not shared, because it holds files of the repository.
    assert.deepEqual(named({ "web/config/.htaccess": DENY, "web/config/a.php": 1 }), [undefined, "Folder web/config"]);
  });

  it("reads .htaccess files below the public folder with the places that are left, asset folders last", () => {
    const at = (/** @type {string[]} */ ...paths) => paths.map((path) => ({ path, size: 9 }));
    assert.deepEqual(filesToRead(at("index.php", ".htaccess", "css/.htaccess", "a/b/.htaccess", "a/.htaccess", "b/.htaccess", "tests/.htaccess", "vendor/.htaccess", ".git/.htaccess")), ["index.php", ".htaccess", "a/.htaccess", "b/.htaccess", "a/b/.htaccess", "css/.htaccess"]);
    assert.deepEqual(filesToRead(at("index.php", "public/index.php", "public/.htaccess", "a/.htaccess", "public/img/.htaccess", "public/a/.htaccess")).filter((p) => p.endsWith(".htaccess")), ["public/.htaccess", "public/a/.htaccess", "public/img/.htaccess"]);
    assert.deepEqual(filesToRead([{ path: "index.php", size: 1 }, { path: "a/.htaccess", size: 100_000 }]), ["index.php"]);
    const many = at("composer.json", "composer.lock", "package.json", "public/index.php", ...Array.from({ length: 40 }, (_, i) => `public/x${i}/.htaccess`));
    const wanted = filesToRead(many);
    assert.equal(wanted.length, 20);
    assert.ok(["composer.json", "composer.lock", "package.json", "public/index.php"].every((path) => wanted.includes(path)));
    // Plain PHP keeps three places for what index.php includes.
    const plain = at("index.php", "a.php", "b.php", "c.php", ...Array.from({ length: 40 }, (_, i) => `x${i}/.htaccess`));
    const first = filesToRead(plain);
    assert.equal(first.length, 17);
    assert.equal(filesToRead(plain, { ...Object.fromEntries(first.map((path) => [path, ""])), "index.php": "<?php include 'a.php'; include 'b.php'; include 'c.php';" }).length, 3);
  });

  it("says which .htaccess files were not read, or that there are more", () => {
    const base = { "composer.json": composer(), "public/index.php": 1 };
    const few = php({ ...base, "public/a/.htaccess": 100_000, "public/b/c/d/e/.htaccess": 9, "public/admin/.htaccess": DENY });
    assert.match(text(few, "php-protected-folder"), /Folder public\/admin ditutup.*public\/a\/\.htaccess dan public\/b\/c\/d\/e\/\.htaccess/);
    assert.equal(codes(few).includes("php-htaccess"), false);
    const alone = php({ ...base, "public/a/.htaccess": 100_000 });
    assert.deepEqual(codes(alone), ["php-htaccess"]);
    assert.match(text(alone, "php-htaccess"), /public\/a\/\.htaccess belum diperiksa/);
    const many = php({ ...base, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`public/x${i}/.htaccess`, "Options -Indexes\n"])) });
    assert.match(text(many, "php-htaccess"), /Tidak semua berkas \.htaccess/);
    assert.doesNotMatch(text(many, "php-htaccess"), /x3\d/);
    // Names that are not safe to repeat are counted, not shown.
    assert.match(text(php({ ...base, "public/a b/.htaccess": 9 }), "php-htaccess"), /Tidak semua berkas \.htaccess/);
    // Below a folder that is closed anyway there is nothing to add.
    assert.doesNotMatch(text(php({ ...base, "public/admin/.htaccess": DENY, "public/admin/a/.htaccess": 100_000 }), "php-protected-folder"), /belum/);
  });

  it("variables, another first page, and other files that run as PHP are named", () => {
    const env = site('SetEnv APP_ENV production\nSetEnv "DB_PASS" "rahasia1"\nSetEnvIf Request_URI ".*" API_URL=https://example.com/x\nSetEnvIfNoCase Host ^ MODE=live\n');
    assert.deepEqual(codes(env), ["php-htaccess"]);
    assert.match(text(env, "php-htaccess"), /Isi APP_ENV, DB_PASS, API_URL dan MODE di langkah variabel/);
    assert.doesNotMatch(JSON.stringify(env), /rahasia1|example\.com|production|live/);
    for (const rules of ["SetEnvIf X-Forwarded-Proto https HTTPS=on\n", 'SetEnvIf Authorization "(.*)" HTTP_AUTHORIZATION=$1\n', 'SetEnvIf Authorization "(.*)" TOKEN=$1\n', "SetEnv no-gzip 1\nSetEnv HTTP_MOD_REWRITE On\n", "SetEnv PHPRC /home/a/php.ini\nSetEnv PHP_VER 7_4\nSetEnv PHP_INI_SCAN_DIR /home/a\nSetEnv REGISTER_GLOBALS 0\n", "DirectoryIndex index.php index.html\nDirectoryIndex ./index.html\n", "DirectoryIndex disabled\n"]) {
      assert.deepEqual(codes(site(rules)), [], rules);
    }
    for (const rules of ["DirectoryIndex home.php index.php\n", "DirectoryIndex beranda.html\n"]) assert.match(text(site(rules), "php-htaccess"), /halaman pertama/, rules);
    const html = { "public/profil.html": 1, "public/lib/a.inc": 1 };
    for (const rules of [
      "AddHandler application/x-httpd-php .html .htm\n", "AddType application/x-httpd-php html\n", "AddHandler application/x-httpd-ea-php74 .php .inc\n", '<FilesMatch "\\.(html|htm)$">\nSetHandler application/x-httpd-php\n</FilesMatch>\n',
      '<FilesMatch "\\.inc$">\nSetHandler "proxy:unix:/run/php/php8.3-fpm.sock|fcgi://localhost"\n</FilesMatch>\n', "SetHandler application/x-httpd-php\n",
    ]) assert.match(text(site(rules, html), "php-htaccess"), /dijalankan sebagai PHP/, rules);
    // Lines that cPanel writes, images, and types that no file of the repository has.
    for (const rules of ["AddHandler application/x-httpd-ea-php74 .php .php7 .phtml\n", "AddType image/svg+xml .html\n", "AddHandler application/x-httpd-php .shtml\n", '<FilesMatch "\\.php$">\nSetHandler application/x-httpd-php\n</FilesMatch>\n', "AddType application/x-httpd-php-source .html\n"]) {
      assert.deepEqual(codes(site(rules, html)), [], rules);
    }
  });
});
