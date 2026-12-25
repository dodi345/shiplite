// @ts-check
// Files that run a PHP app in "root" mode (lib/php.js). The web config also runs in a real Caddy (official Docker image,
// behind the main Caddyfile of the server) with a small FastCGI server in place of PHP-FPM; skipped without Docker.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseManifest } from "../lib/manifest.js";
import { fpmChildren, PHP_EXTENSIONS, PHP_INI, PHP_SERVE, phpFiles, phpPackages, renderFpmConfig, renderWebConfig } from "../lib/php.js";
import { renderCaddySite } from "../lib/render.js";
import { realRun } from "../lib/system.js";

const CURRENT = "/srv/apps/toko/current";
/** An app without data in its public folder. */
const NONE = { open: [], closed: [] };

/** @param {Record<string, unknown>} [fields] */
function phpManifest(fields = {}) {
  const m = parseManifest({
    name: "toko",
    type: "php",
    php: "8.4",
    domains: ["toko.localhost"],
    package: ["public"],
    root: "public",
    port: 4800,
    memory: "300M",
    ...fields,
  });
  if (m.type !== "php") throw new Error("php");
  return m;
}

describe("phpPackages", () => {
  it("fpm, cli, and every extension of that version", () => {
    assert.deepEqual(phpPackages("8.4").slice(0, 3), ["php8.4-fpm", "php8.4-cli", "php8.4-bcmath"]);
    assert.deepEqual(phpPackages("8.3").slice(2), PHP_EXTENSIONS.map((name) => `php8.3-${name}`));
    assert.equal(
      PHP_EXTENSIONS.join(" "),
      "bcmath bz2 curl gd gmp intl mbstring mysql opcache pgsql readline redis soap sqlite3 xml zip apcu",
    );
  });

  it("no opcache package from 8.5 on: it is part of PHP there, and apt would refuse the name", () => {
    for (const version of ["8.5", "8.6"]) {
      assert.deepEqual(
        phpPackages(version),
        ["fpm", "cli", ...PHP_EXTENSIONS.filter((name) => name !== "opcache")].map((name) => `php${version}-${name}`),
      );
    }
  });
});

describe("fpmChildren", () => {
  it("one process per 40 MB above the first 50 MB, at least 2 and at most 20", () => {
    assert.equal(fpmChildren("300M"), 6);
    assert.equal(fpmChildren("64M"), 2);
    assert.equal(fpmChildren("10M"), 2);
    assert.equal(fpmChildren("170M"), 3);
    assert.equal(fpmChildren("169M"), 2);
    assert.equal(fpmChildren("1G"), 20);
    assert.equal(fpmChildren("1.5G"), 20);
  });
});

describe("renderFpmConfig", () => {
  it("socket and log in the runtime folder of the app, output to the journal, environment kept", () => {
    const lines = renderFpmConfig(phpManifest()).split("\n");
    for (const line of [
      "error_log = /run/app-toko/php-fpm.log",
      "listen = /run/app-toko/php.sock",
      "pm = ondemand",
      "pm.max_children = 6",
      "pm.process_idle_timeout = 30s",
      "clear_env = no",
      // PHP-FPM itself would take both from /etc/passwd, and a value in .env would be lost.
      "env[HOME] = $HOME",
      "env[USER] = $USER",
      "catch_workers_output = yes",
      "decorate_workers_output = no",
    ]) {
      assert.ok(lines.includes(line), line);
    }
    assert.ok(renderFpmConfig(phpManifest({ memory: "1G" })).includes("pm.max_children = 20\n"));
  });

  it("php-serve gives both programs the time they need to stop, and stays below TimeoutStopSec of the unit", () => {
    const unit = fs.readFileSync(new URL("../systemd/app@.service", import.meta.url), "utf8");
    const limit = Number(/^TimeoutStopSec=(\d+)$/m.exec(unit)?.[1]);
    const caddy = Number(/^\tgrace_period (\d+)s$/m.exec(renderWebConfig(phpManifest(), CURRENT, NONE))?.[1]);
    const fpm = Number(/^process_control_timeout = (\d+)s$/m.exec(renderFpmConfig(phpManifest()))?.[1]);
    const given = (/** @type {string} */ stop) => Number(new RegExp(`^finish ${stop} (\\d+)$`, "m").exec(PHP_SERVE)?.[1]);
    const [caddyLimit, fpmLimit] = [given('"\\$web" TERM'), given('"\\$fpm" QUIT')];
    assert.equal(caddy, 20);
    assert.ok(fpm > 0 && caddyLimit > caddy && fpmLimit > fpm, `${caddyLimit} > ${caddy}, ${fpmLimit} > ${fpm}`);
    assert.ok(caddyLimit + fpmLimit < limit, `${caddyLimit} + ${fpmLimit} < ${limit}`);
  });
});

describe("renderWebConfig", () => {
  it("listens on 127.0.0.1 only, serves the root folder of the active release, and has no admin API", () => {
    const out = renderWebConfig(phpManifest(), CURRENT, NONE);
    assert.match(out, /^http:\/\/:4800 \{\n\tbind 127\.0\.0\.1\n/m);
    assert.match(out, /^\troot \* \/srv\/apps\/toko\/current\/public$/m);
    assert.match(out, /^\tphp_fastcgi unix\/\/run\/app-toko\/php\.sock \{$/m);
    for (const option of ["admin off", "auto_https off", "persist_config off", "grace_period 20s"]) {
      assert.ok(out.includes(`\t${option}\n`), option);
    }
  });

  it("tells the app about https and the visitor, and trusts only the main Caddy", () => {
    const out = renderWebConfig(phpManifest(), CURRENT, NONE);
    assert.match(out, /^\t\ttrusted_proxies static 127\.0\.0\.1\/32$/m);
    assert.match(out, /^\t\tclient_ip_headers X-Real-IP$/m);
    assert.match(out, /^\t\tenv HTTPS \{/m);
    assert.match(out, /^\t\tenv REMOTE_ADDR \{client_ip\}$/m);
  });

  it("answers 404 for hidden files and folders", () => {
    const out = renderWebConfig(phpManifest(), CURRENT, NONE);
    assert.match(out, /^\t@hidden .*\\\.well-known/m);
    assert.match(out, /^\trespond @hidden 404$/m);
  });
});

describe("renderWebConfig with stored data", () => {
  it("a closed folder never looks for a file to serve, not even one that appears after the check", () => {
    const out = renderWebConfig(phpManifest(), CURRENT, { open: ["uploads"], closed: ["data"] });
    const files = [...out.matchAll(/^\tphp_fastcgi (\S+) \S+ \{\n(?:\t\ttry_files (.*)\n)?/gm)].map((m) => [m[1], m[2]]);
    assert.deepEqual(files, [["@stored_closed", "index.php"], ["@stored_open", "{path} index.php"], ["@code", undefined]]);
  });

  it("no rules for an app without data in its public folder", () => {
    const out = renderWebConfig(phpManifest(), CURRENT, NONE);
    assert.doesNotMatch(out, /stored|@code/);
    assert.equal(out.match(/php_fastcgi/g)?.length, 1);
  });
});

describe("renderWebConfig with path_param", () => {
  it("without the field, or with null, nothing is different; with it, one rule more, and two with stored data", () => {
    const stored = { open: ["uploads"], closed: ["data"] };
    for (const folders of [NONE, stored]) {
      const plain = renderWebConfig(phpManifest(), CURRENT, folders);
      assert.equal(renderWebConfig(phpManifest({ path_param: null }), CURRENT, folders), plain);
      assert.doesNotMatch(plain, /rewrite|@front/);
      const out = renderWebConfig(phpManifest({ path_param: "halaman" }), CURRENT, folders);
      const rules = out.match(/^\trewrite .*$/gm) ?? [];
      assert.equal(rules.length, folders === NONE ? 1 : 2);
      for (const rule of rules) assert.match(rule, /^\trewrite @front\S* \?\{query\}&halaman=\{re\.front\S*\.1\}$/);
    }
  });
});

describe("PHP_INI", () => {
  it("errors in the log and not in the page, uploads up to 20 MB, sessions that can be written, nothing set by visitors", () => {
    const lines = PHP_INI.split("\n");
    for (const line of [
      "display_errors=0",
      "log_errors=1",
      "error_reporting=E_ALL & ~E_DEPRECATED",
      "register_argc_argv=0",
      "user_ini.filename=",
      "output_buffering=4096",
      "expose_php=0",
      "upload_max_filesize=20M",
      "post_max_size=25M",
      "session.save_path=/tmp",
      "session.gc_probability=1",
      "zend.exception_ignore_args=1",
    ]) {
      assert.ok(lines.includes(line), line);
    }
  });
});

describe("phpFiles", () => {
  it("four files; only php-serve can be executed", () => {
    const m = phpManifest();
    assert.deepEqual(phpFiles(m, CURRENT, NONE), [
      { name: "php-serve", content: PHP_SERVE, mode: 0o755 },
      { name: "php-fpm.conf", content: renderFpmConfig(m), mode: 0o644 },
      { name: "web.caddy", content: renderWebConfig(m, CURRENT, NONE), mode: 0o644 },
      { name: "php.ini", content: PHP_INI, mode: 0o644 },
    ]);
  });
});

/**
 * FastCGI server that answers every request with its parameters and the length of its body, as JSON.
 * @param {string} socket
 * @returns {Promise<net.Server>}
 */
function paramsServer(socket) {
  const server = net.createServer((conn) => {
    let input = Buffer.alloc(0);
    let params = Buffer.alloc(0);
    let bodyLength = 0;
    conn.on("error", () => {});
    conn.on("data", (chunk) => {
      input = Buffer.concat([input, chunk]);
      while (input.length >= 8) {
        const type = input.readUInt8(1);
        const id = input.readUInt16BE(2);
        const length = input.readUInt16BE(4);
        const end = 8 + length + input.readUInt8(6);
        if (input.length < end) return;
        const content = input.subarray(8, 8 + length);
        input = input.subarray(end);
        if (type === 4) params = Buffer.concat([params, content]);
        if (type !== 5) continue;
        bodyLength += length;
        if (length > 0) continue;
        const body = JSON.stringify({ params: readParams(params), bodyLength });
        conn.end(Buffer.concat([record(6, id, Buffer.from(`Content-Type: application/json\r\n\r\n${body}`)), record(3, id, Buffer.alloc(8))]));
      }
    });
  });
  return new Promise((resolve) => server.listen(socket, () => resolve(server)));
}

/** @param {number} type @param {number} id @param {Buffer} content */
function record(type, id, content) {
  const head = Buffer.from([1, type, 0, 0, 0, 0, 0, 0]);
  head.writeUInt16BE(id, 2);
  head.writeUInt16BE(content.length, 4);
  return Buffer.concat([head, content]);
}

/** @param {Buffer} data @returns {Record<string, string>} */
function readParams(data) {
  let at = 0;
  const size = () => {
    if (data.readUInt8(at) < 128) return data.readUInt8(at++);
    at += 4;
    return data.readUInt32BE(at - 4) & 0x7fffffff;
  };
  const text = (/** @type {number} */ length) => data.toString("utf8", at, (at += length));
  /** @type {Record<string, string>} */
  const out = {};
  while (at < data.length) {
    const [name, value] = [size(), size()];
    out[text(name)] = text(value);
  }
  return out;
}

/** An app whose public folder is its main folder. */
const KIOS = phpManifest({ name: "kios", domains: ["kios.localhost"], package: ["index.php"], root: ".", port: 4801, path_param: "url" });
const KIOS_CURRENT = "/srv/apps/kios/current";

/** Files of SQLite and SQL dumps, and names that only look like them. */
const DATABASES = [
  "app.db", "app.db-wal", "app.db-shm", "app.db-journal", "a.db3", "a.sqlite", "sub/a.sqlite3", "sub/A.SQLite3-WAL", "B.DB", "foto.jpg.db",
  "a.sql", "sub/A.SQL", "a.sql.gz", "a.sql.zip", "a.sql.bz2", "a.Sql.XZ", "a.sql.tar.gz", "a.sql.7z", "a.sql.zst", "a.sql.rar",
  "a.sql.bak", "a.sql~", "a.sql.2026-12-24", "app.sqlite.bak", "app.db_old", "app.db.1", "app.db-wal.bak2", "APP.DB-Copy",
  "app.sqlite.gz", "app.db.zip", "sub/App.DB3.tar.GZ", "app.db-wal.xz",
];
const NO_DATABASES = [
  "sql.css", "db.js", "peta.db.json", "foto.new.jpg", "app.db.new.txt", "app.db.gz.txt", "app.db.tar", "app.dbx.gz", "db.zip", "a.sql.gz.txt", "a.sql.tar", "app.db.1x", "app.db.backups", "app.db.jpg", "db", "adb", "app.dbx", "app.db-walx", "app-db", "a.sqlite4", "sql", "a.sqlx", "a.sql.jpg", "asql.gz", "a.gz",
];
/** What nobody should get from the package either, and names that only look like it. */
const SOURCES = [
  "config.inc", "Config.INC", "index.phps", "view.phtml", "index.php.bak", "index.php.old", "index.php.orig", "index.php.save", "index.php.swp", "index.php.txt", "INDEX.PHP.Bak", "index.php~",
  "config.php.1", "config.php_old", "config.php-bak", "config.php.bak2", "config.php.backup", "sub/config.PHP.New", "config.php.dist", "config.php.copy", "config.php-20261224", "config.php.2026-12-24",
  "config.inc.bak", "config.inc~", "index.phps.old", "view.phtml_orig",
  "deploy.json", "sub/deploy.json",
];
const NO_SOURCES = [
  "config.incx", "inc", "a.inc.txt", "index.php.jpg", "index.php.bak.jpg", "config.php.bakery", "config.php.1a", "config.php-", "php.bak", "a.bak", "a~", "a.1", "a.txt", "mydeploy.json", "my-deploy.json", "deploy.json5", "composer.json",
];

const hasDocker = realRun("docker", ["info", "--format", "{{.ServerVersion}}"]).status === 0;

describe("web config in a real Caddy", { skip: hasDocker ? false : "Docker is not available" }, () => {
  const run = promisify(execFile);
  /** @type {string} */
  let dir;
  /** @type {string} */
  let container;
  /** @type {string} */
  let port;
  /** @type {net.Server} */
  let fpm;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "php-web-"));
    const files = {
      "etc/sites/toko.caddy": String(renderCaddySite(phpManifest(), CURRENT)),
      "app/web.caddy": renderWebConfig(phpManifest(), CURRENT, { open: ["blog/(?:.*/)?uploads", "uploads", "a/foto..x.", "new.line"], closed: ["da.ta"] }),
      "etc/sites/kios.caddy": String(renderCaddySite(KIOS, KIOS_CURRENT)),
      "kios/web.caddy": renderWebConfig(KIOS, KIOS_CURRENT, { open: ["blog/(?:.*/)?uploads", "img/Produk", "new.line", "uploads"], closed: ["app/cache", "blog/(?:.*/)?data", "blog/(?:.*/)?uploads/ktp", "data", "uploads/ktp"] }),
      ...Object.fromEntries(
        ["app/public/uploads", "app/public/a/foto {x}", "app/public/uploads2", "app/public/new\nline", "app/public/da\nta", "kios/uploads", "kios/uploads/ktp", "kios/img/Produk", "kios/data", "kios/data/uploads", "kios/app/cache", "kios/new\nline"].flatMap((folder) => [
          ...["x.php", "X.PHP", "index.php", "sub/index.php", "sub/x.phP", "a\nb/x.php", "a.php.d/x.php"].map((file) => [`${folder}/${file}`, "stored-code"]),
          ...["foto.jpg", "photo.php.jpg", ".env", "sub/foto.jpg", "php", ...DATABASES, ...NO_DATABASES].map((file) => [`${folder}/${file}`, "stored"]),
        ]),
      ),
      // Folders of code.
      ...Object.fromEntries(["kios", "kios/isi", "app/public/isi"].flatMap((folder) => [...DATABASES, ...NO_DATABASES, ...SOURCES, ...NO_SOURCES].map((file) => [`${folder}/${file}`, "stored"]))),
      ...Object.fromEntries(["config.inc", "index.php.bak", "config.php_old", "a.txt"].map((file) => [`kios/uploads/${file}`, "stored"])),
      "kios/isi/folder.db/index.php": "source-of-folder",
      "kios/isi/folder.db/foto.jpg": "stored",
      "kios/index.php": "source-of-index",
      "kios/tool.php": "source-of-tool",
      "kios/admin/index.php": "source-of-admin",
      "kios/style.css": "css",
      "app/public/index.php": "source-of-index",
      "app/public/tool.php": "source-of-tool",
      "app/public/style.css": "css",
      "app/public/.env": "secret",
      "app/public/.git/config": "secret",
      "app/public/assets/.hidden": "secret",
      "app/public/.well-known/security.txt": "contact",
      "app/public/.well-known/.git/config": "secret",
    };
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    for (const folder of ["app/public", "kios"]) fs.symlinkSync(".", path.join(dir, folder, "blog"));
    fs.copyFileSync(fileURLToPath(new URL("../caddy/Caddyfile", import.meta.url)), path.join(dir, "etc", "Caddyfile"));
    fs.mkdirSync(path.join(dir, "run"));
    fs.chmodSync(dir, 0o755);
    fpm = await paramsServer(path.join(dir, "run", "php.sock"));
    const started = realRun("docker", [
      "run", "-d", "--rm", "-p", "127.0.0.1::443", "--tmpfs", "/run/caddy",
      "-v", `${path.join(dir, "etc")}:/etc/caddy:ro`,
      "-v", `${path.join(dir, "app")}:${CURRENT}:ro`,
      "-v", `${path.join(dir, "kios")}:${KIOS_CURRENT}:ro`,
      "-v", `${path.join(dir, "run")}:/run/app-toko`,
      "-v", `${path.join(dir, "run")}:/run/app-kios`,
      "caddy:2",
    ]);
    assert.equal(started.status, 0, started.stderr);
    container = started.stdout.trim();
    port = realRun("docker", ["port", container, "443/tcp"]).stdout.trim().split(":").at(-1) ?? "";
    for (const current of [CURRENT, KIOS_CURRENT]) {
      const web = realRun("docker", ["exec", "-d", container, "caddy", "run", "--config", `${current}/web.caddy`, "--adapter", "caddyfile"]);
      assert.equal(web.status, 0, web.stderr);
    }
    for (let i = 0; i < 50; i += 1) {
      if ((await get("/style.css")).status === 200 && (await get("/style.css", [], "kios")).status === 200) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Caddy is not ready: ${realRun("docker", ["logs", container]).stderr.slice(-1500)}`);
  });

  after(() => {
    if (container) realRun("docker", ["rm", "-f", container]);
    fpm?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * One request of a visitor to the main Caddy.
   * @param {string} urlPath
   * @param {string[]} [args]
   * @param {string} [app]
   */
  async function get(urlPath, args = [], app = "toko") {
    const { stdout } = await run("curl", [
      "-sk", "--max-time", "5", "--path-as-is", "-w", "\n%{http_code}",
      "--resolve", `${app}.localhost:${port}:127.0.0.1`, ...args, `https://${app}.localhost:${port}${urlPath}`,
    ]).catch((error) => error);
    const at = stdout.lastIndexOf("\n");
    return { status: Number(stdout.slice(at + 1)), body: stdout.slice(0, at) };
  }

  it("a visitor on https: HTTPS, port, scheme, and an address that forged headers cannot change", async () => {
    const forged = ["X-Real-IP: 192.0.2.6", "X-Forwarded-For: 192.0.2.7", "CF-Connecting-IP: 192.0.2.8", "X-Forwarded-Proto: http"];
    const { params } = JSON.parse((await get("/page?a=1", forged.flatMap((h) => ["-H", h]))).body);
    assert.equal(params.HTTPS, "on");
    assert.equal(params.SERVER_PORT, "443");
    assert.equal(params.REQUEST_SCHEME, "https");
    assert.match(params.REMOTE_ADDR, /^[\d.]+$/);
    assert.ok(!params.REMOTE_ADDR.startsWith("192.0.2.") && params.REMOTE_ADDR !== "127.0.0.1", params.REMOTE_ADDR);
    assert.equal(params.HTTP_X_FORWARDED_FOR, params.REMOTE_ADDR, "an app that reads the header gets the same address");
    assert.equal(params.HTTP_X_FORWARDED_PROTO, "https");
    assert.equal(params.SCRIPT_FILENAME, `${CURRENT}/public/index.php`);
    assert.equal(params.REQUEST_URI, "/page?a=1");
  });

  it("behind Cloudflare the visitor is not the first name in X-Forwarded-For, and http stays http", async () => {
    const direct = async (/** @type {string} */ proto) => {
      const { stdout } = await run("docker", [
        "exec", container, "wget", "-qO-", "--header", "Host: toko.example.com", "--header", "X-Real-IP: 198.51.100.7",
        "--header", "X-Forwarded-For: 192.0.2.66, 198.51.100.7, 203.0.113.5", "--header", `X-Forwarded-Proto: ${proto}`,
        "http://127.0.0.1:4800/",
      ]);
      return JSON.parse(stdout).params;
    };
    const secure = await direct("https");
    assert.deepEqual([secure.REMOTE_ADDR, secure.HTTP_X_FORWARDED_FOR, secure.HTTPS], ["198.51.100.7", "198.51.100.7", "on"]);
    const plain = await direct("http");
    assert.deepEqual([plain.HTTPS, plain.SERVER_PORT, plain.REQUEST_SCHEME], ["", "80", "http"]);
  });

  it("static files are served as they are, .php files are run, and other paths go to index.php", async () => {
    assert.deepEqual(await get("/style.css"), { status: 200, body: "css" });
    const script = async (/** @type {string} */ urlPath) => JSON.parse((await get(urlPath)).body).params.SCRIPT_NAME;
    assert.equal(await script("/tool.php"), "/tool.php");
    assert.equal(await script("/index.php"), "/index.php");
    assert.equal(await script("/login/form"), "/index.php");
  });

  it("hidden files and folders are 404, except in /.well-known/", async () => {
    const hidden = ["/.env", "/%2eenv", "/.git/config", "/.git/", "/assets/.hidden", "/x/../.env", "/.well-known/../.env"];
    for (const urlPath of [...hidden, "/.well-known/.git/config", "/.well-known-x/a", "/.env/index.php"]) {
      assert.deepEqual([urlPath, (await get(urlPath)).status], [urlPath, 404]);
    }
    assert.deepEqual(await get("/.well-known/security.txt"), { status: 200, body: "contact" });
    assert.equal((await get("/.well-known/change-password")).status, 200, "an app may answer this itself");
    assert.equal((await get("/v1.2/a.b")).status, 200);
  });

  /** "404", "file" = served as it is, or the script that PHP is asked to run. @param {string} urlPath @param {string} [app] */
  async function outcome(urlPath, app) {
    const { status, body } = await get(urlPath, [], app);
    if (status !== 200) return String(status);
    return body.startsWith("{") ? JSON.parse(body).params.SCRIPT_FILENAME.replace(/^.*\/current\//, "") : body === "stored" ? "file" : body;
  }
  /** Every spelling of a PHP file that php_fastcgi could run, below `folder`. */
  const SCRIPTS = [
    "x.php", "X.PHP", "x.php/", "x.php/y", "x.php/y/z.jpg", "X.PhP/y", "sub/x.phP", "sub/index.php", "index.php", "none.php", "foto.jpg/none.php", "x%2ephp", "x.ph%70", "sub/../x.php", "./x.php", "/x.php",
    "a%0Ab/x.php", "a.php.d/x.php", "x.php?a=1", "x.php%2Fy", "%2e/x.php",
  ];

  it("stored files are never run as PHP and never handed out as its source; others are served", async () => {
    for (const [app, folder] of [["toko", "/uploads"], ["toko", "/a/foto%20%7Bx%7D"], ["kios", "/uploads"], ["kios", "/img/Produk"], ["kios", "/data"], ["kios", "/app/cache"],
      ["toko", "/blog/uploads"], ["toko", "/blog/blog/blog/uploads"], ["toko", "/new%0Aline"], ["toko", "/da%0Ata"], ["kios", "/blog/uploads"], ["kios", "/blog/data"], ["kios", "/blog/data/uploads"], ["kios", "/new%0Aline"], ["kios", "/uploads/ktp"]]) {
      for (const script of SCRIPTS) assert.equal(await outcome(`${folder}/${script}`, app), "404", `${app} ${folder}/${script}`);
    }
    for (const urlPath of ["//uploads/x.php", "/uploads2/../uploads/x.php", "/./uploads/x.php", "/uploads%2Fx.php", "/%75ploads/x.php"]) assert.equal(await outcome(urlPath), "404", urlPath);
    // Their index.php is not that of the folder either: the app answers, as for every path that is not a file.
    for (const folder of ["/uploads", "/uploads/", "/uploads/sub", "/uploads/sub/", "/uploads/none/foto.jpg"]) assert.equal(await outcome(folder), "public/index.php", folder);
    for (const file of ["foto.jpg", "photo.php.jpg", "sub/foto.jpg", "php"]) {
      for (const folder of ["/uploads", "/a/foto%20%7Bx%7D"]) assert.equal(await outcome(`${folder}/${file}`), "file", file);
    }
    assert.equal(await outcome("/uploads/.env"), "404");
    // A folder with a similar name is code of the app.
    assert.equal(await outcome("/uploads2/x.php"), "public/uploads2/x.php");
    assert.equal(await outcome("/uploads2/"), "public/uploads2/index.php");
    assert.equal(await outcome("/tool.php/uploads/x.php"), "public/tool.php");
  });

  it("database files are never handed out, also from an open folder; an address of the app below such a name is the app's", async () => {
    const spellings = ["app%2edb", "app.d%62", "B%2EDB", "/app.db", "./app.db", "sub/../app.db", "app.db/.", "app.db/x/..", "app.db?a=1", "none.db", "none.sqlite-wal", "%2e/a.sqlite", "sub//a.sqlite3", "sub%2Fa.sqlite3"];
    for (const [app, folder] of [["toko", "/uploads"], ["toko", "/blog/uploads"], ["toko", "/new%0Aline"], ["kios", "/uploads"], ["kios", "/img/Produk"], ["kios", "/data"]]) {
      for (const file of [...DATABASES, ...spellings]) assert.equal(await outcome(`${folder}/${file}`, app), "404", `${app} ${folder}/${file}`);
      const index = app === "toko" ? "public/index.php" : "index.php";
      for (const address of ["app.db/info", "app.db/", "app.db-wal/x.jpg", "none.dbx", "none.sqlite/a/b"]) assert.equal(await outcome(`${folder}/${address}`, app), index, `${app} ${folder}/${address}`);
      if (folder !== "/data") for (const file of NO_DATABASES) assert.equal(await outcome(`${folder}/${file}`, app), "file", `${app} ${folder}/${file}`);
    }
    for (const urlPath of ["//uploads//app.db", "/%75ploads/app.db", "/uploads%2Fapp.db", "/uploads2/../uploads/app.db"]) assert.equal(await outcome(urlPath), "404", urlPath);
    assert.equal(await query("/uploads/app.db/info?x=1"), "x=1&url=uploads%2Fapp.db%2Finfo");
  });

  it("databases, dumps, PHP source and deploy.json of the package are never handed out; an address without a file is the app's", async () => {
    for (const [app, folder, index] of [["kios", "", "index.php"], ["kios", "/isi", "index.php"], ["kios", "/blog/isi", "index.php"], ["toko", "/isi", "public/index.php"]]) {
      for (const file of [...DATABASES, ...SOURCES]) assert.equal(await outcome(`${folder}/${file}`, app), "404", `${app} ${folder}/${file}`);
      for (const file of [...NO_DATABASES, ...NO_SOURCES]) assert.equal(await outcome(`${folder}/${file}`, app), "file", `${app} ${folder}/${file}`);
      for (const address of ["none.db", "none.sql", "none.sql.gz", "none.inc", "none.php.bak", "none.php.1", "none.db.old", "sub/sub/deploy.json", "a.sql/", "a.sql/info", "config.inc/x"]) assert.equal(await outcome(`${folder}/${address}`, app), index, `${app} ${folder}/${address}`);
    }
    for (const urlPath of [
      "/a%2esql", "/a.s%71l", "//a.sql", "/./a.sql", "/isi/../a.sql", "/isi%2Fa.sql", "/isi//a.sql", "/isi/%2e/a.sql", "/a.sql?x=1", "/a.sql/.", "/index.php%7E", "/index%2Ephp%2Ebak", "/%64eploy.json", "//deploy.json", "/isi/%2e%2e/deploy.json",
    ]) {
      assert.equal(await outcome(urlPath, "kios"), "404", urlPath);
    }
    for (const args of [["-I"], ["-r", "0-3"], ["-X", "POST", "-d", "a=b"], ["-H", "Accept-Encoding: gzip"]]) {
      for (const file of ["/a.sqlite", "/a.sql", "/deploy.json", "/index.php.bak"]) assert.equal((await get(file, args, "kios")).status, 404, `${args} ${file}`);
    }
    assert.equal(await query("/laporan/2026.sql?x=1"), "x=1&url=laporan%2F2026.sql");
    assert.equal(await outcome("/isi/folder.db/", "kios"), "isi/folder.db/index.php");
    assert.equal(await outcome("/isi/folder.db/foto.jpg", "kios"), "file");
    // Also in an open folder with stored data, where databases are 404 without a file as well.
    for (const file of ["config.inc", "index.php.bak", "config.php_old"]) assert.equal(await outcome(`/uploads/${file}`, "kios"), "404", file);
    assert.equal(await outcome("/uploads/a.txt", "kios"), "file");
    assert.equal(await outcome("/uploads/none.inc", "kios"), "index.php");
    for (const file of ["none.sql", "none.sql.bak"]) assert.equal(await outcome(`/uploads/${file}`, "kios"), "404", file);
  });

  it("root \".\": a folder with data is closed, one for visitors is open, the rest is as before", async () => {
    for (const folder of ["/data", "/app/cache"]) {
      for (const file of ["foto.jpg", "photo.php.jpg", "app.db", "sub/foto.jpg", "php", ".env", "sub/../app.db", "app%2edb"]) assert.equal(await outcome(`${folder}/${file}`, "kios"), "404", `${folder}/${file}`);
      for (const other of ["", "/", "/sub", "/sub/", "/siswa/12"]) assert.equal(await outcome(`${folder}${other}`, "kios"), "index.php", `${folder}${other}`);
    }
    for (const urlPath of ["//data/app.db", "/uploads/../data/app.db", "/data//app.db", "/%64ata/app.db", "/data%2Fapp.db"]) assert.equal(await outcome(urlPath, "kios"), "404", urlPath);
    for (const folder of ["/uploads", "/img/Produk"]) assert.equal(await outcome(`${folder}/foto.jpg`, "kios"), "file");
    assert.equal(await outcome("/tool.php", "kios"), "tool.php");
    assert.equal(await outcome("/", "kios"), "index.php");
    assert.equal(await outcome("/style.css", "kios"), "css");
  });

  it("a closed folder inside an open one, and both behind a link to a folder above them", async () => {
    for (const folder of ["/uploads/ktp", "/blog/uploads/ktp", "/blog/data", "/blog/data/uploads", "/blog/blog/data", "/data/uploads"]) {
      assert.equal(await outcome(`${folder}/foto.jpg`, "kios"), "404", folder);
      assert.equal(await outcome(`${folder}/none`, "kios"), "index.php", folder);
    }
    for (const folder of ["/uploads", "/blog/uploads", "/blog/blog/uploads", "/new%0Aline"]) {
      assert.equal(await outcome(`${folder}/foto.jpg`, "kios"), "file", folder);
      assert.equal(await outcome(`${folder}/sub/`, "kios"), "index.php", folder);
    }
    assert.equal(await outcome("/da%0Ata/foto.jpg"), "404");
    assert.equal(await outcome("/da%0Ata/sub/"), "public/index.php");
    assert.equal(await outcome("/blog/tool.php", "kios"), "blog/tool.php");
    assert.equal(await query("/new%0Aline/sub/"), "url=new%0Aline%2Fsub%2F");
  });

  /** QUERY_STRING that PHP gets from kios. @param {string} urlPath @param {string[]} [args] */
  const query = async (urlPath, args = []) => JSON.parse((await get(urlPath, args, "kios")).body).params.QUERY_STRING;

  it("path_param: index.php of the app gets the path, and the path cannot add or change another parameter", async () => {
    for (const [urlPath, expected] of [
      ["/produk/12", "url=produk%2F12"],
      ["/produk/12?x=1", "x=1&url=produk%2F12"],
      ["/produk/12/?url=evil", "url=evil&url=produk%2F12%2F"], // PHP takes the last one
      ["/a%26b=c/d", "url=a%26b%3Dc%2Fd"],
      ["/a%0Ab%2Bc%23d%25e+f%20g", "url=a%0Ab%2Bc%23d%25e%2Bf+g"],
      ["/x%3Furl=evil", "url=x%3Furl%3Devil"],
      ["/x?a=%26url%3Devil", "a=%26url%3Devil&url=x"],
      ["/%7Benv.HOME%7D/%7Bquery%7D", "url=%7Benv.HOME%7D%2F%7Bquery%7D"],
      ["/none.php", "url=none.php"],
      // Below folders with stored data, whose own index.php is never the one that answers.
      ["/uploads/none.jpg?x=1", "x=1&url=uploads%2Fnone.jpg"],
      ["/uploads/", "url=uploads%2F"],
      ["/img/Produk/sub", "url=img%2FProduk%2Fsub"],
      ["/data", "url=data"],
      ["/data/siswa/12?url=evil", "url=evil&url=data%2Fsiswa%2F12"],
      ["/data/sub/", "url=data%2Fsub%2F"],
    ]) {
      assert.equal(await query(String(urlPath)), expected, String(urlPath));
      assert.equal(await outcome(String(urlPath), "kios"), "index.php");
    }
    const post = JSON.parse((await get("/simpan/1?x=1", ["-d", "a=b"], "kios")).body);
    assert.deepEqual([post.params.QUERY_STRING, post.params.REQUEST_METHOD, post.params.REQUEST_URI, post.bodyLength], ["x=1&url=simpan%2F1", "POST", "/simpan/1?x=1", 3]);
  });

  it("path_param: nothing is added for a file, for the index.php of a folder, and for an app without the field", async () => {
    for (const [urlPath, expected] of [["/", ""], ["/?url=a", "url=a"], ["/%2e%2e/", ""], ["/index.php?x=1", "x=1"], ["/index.php/a/b", ""], ["/tool.php?x=1", "x=1"], ["/tool.php/a", ""], ["/admin/?x=1", "x=1"]]) {
      assert.equal(await query(String(urlPath)), expected, String(urlPath));
    }
    assert.equal((await get("/admin", [], "kios")).status, 308);
    assert.equal(JSON.parse((await get("/produk/12?x=1")).body).params.QUERY_STRING, "x=1");
  });

  it("a body without Content-Length reaches the app (webhooks, streamed JSON)", async () => {
    const file = path.join(dir, "body");
    fs.writeFileSync(file, "x".repeat(200_000));
    const answer = await get("/hook", ["-H", "Transfer-Encoding: chunked", "--http1.1", "--data-binary", `@${file}`]);
    assert.equal(answer.status, 200);
    assert.equal(JSON.parse(answer.body).bodyLength, 200_000);
    assert.equal(JSON.parse(answer.body).params.CONTENT_LENGTH, "200000");
  });
});
