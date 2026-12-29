// @ts-check
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conflicts, covers, ManifestError, parseManifest } from "../lib/manifest.js";
import { nodeManifest, pythonManifest } from "./helpers.js";

/** @param {unknown} value */
function problems(value) {
  try {
    parseManifest(value);
  } catch (error) {
    if (error instanceof ManifestError) return error.problems;
    throw error;
  }
  return [];
}

describe("parseManifest", () => {
  it("binary menerima rust atau bun; dua sekaligus ditolak; type lain menolak keduanya", () => {
    const binary = { name: "api", type: "binary", domains: [], package: ["api"], port: 4900, start: ["./api"] };
    for (const [field, version] of [["rust", "1.90"], ["rust", "1.100.1"], ["bun", "1.5"], ["bun", "1.3.14"], ["go", "1.27"]]) {
      const m = /** @type {Record<string, unknown>} */ (parseManifest({ ...binary, [field]: version }));
      assert.equal(m[field], version);
      for (const other of ["go", "rust", "bun"].filter((k) => k !== field)) assert.equal(m[other], null, other);
    }
    for (const field of ["rust", "bun"]) {
      for (const bad of ["latest", "1", "2.0", "1.1000", "1.90\n", " 1.90", "stable", 1.9, ["1.90"]]) {
        assert.ok(problems({ ...binary, [field]: bad }).some((p) => p.startsWith(`${field}:`)), `${field}=${JSON.stringify(bad)}`);
      }
    }
    for (const pair of [{ rust: "1.90", bun: "1.5" }, { go: "1.27", rust: "1.90" }, { go: "1.27", bun: "1.5" }]) {
      assert.ok(problems({ ...binary, ...pair }).includes("go, rust, bun: isi paling banyak satu"), JSON.stringify(pair));
    }
    for (const base of [nodeManifest("api"), pythonManifest("tools"), { name: "situs", type: "static", domains: ["a.com"], package: ["dist"] }]) {
      for (const field of ["rust", "bun"]) {
        assert.ok(problems({ ...base, [field]: "1.90" }).some((p) => p.startsWith(`${field}: field tidak dikenal`)), `${base.type} ${field}`);
      }
    }
  });

  it("app node: default health, shared, memory, required_env", () => {
    const m = parseManifest({
      name: "api",
      type: "node",
      domains: ["API.example.com"],
      node: "24",
      package: ["dist/", "package.json"],
      port: 4500,
      start: ["node", "dist/server.js"],
    });
    assert.equal(m.type, "node");
    assert.deepEqual(m.domains, ["api.example.com"]);
    assert.deepEqual(m.package, ["dist", "package.json"]);
    if (m.type !== "node") return;
    assert.equal(m.health, "/");
    assert.deepEqual(m.shared, []);
    assert.equal(m.memory, "300M");
    assert.deepEqual(m.required_env, []);
  });

  it("situs statis dengan redirect www", () => {
    const m = parseManifest({
      name: "situs",
      type: "static",
      domains: ["contoh.com", "www.contoh.com"],
      redirect_www: true,
      package: ["dist"],
      root: "dist",
      spa: true,
      not_found: "404.html",
    });
    assert.equal(m.type, "static");
    if (m.type !== "static") return;
    assert.equal(m.root, "dist");
    assert.equal(m.spa, true);
    assert.equal(m.node, null);
  });

  it("menolak nilai yang bisa menyisipkan config Caddy/systemd", () => {
    const base = nodeManifest("api");
    for (const [field, value] of /** @type {[string, unknown][]} */ ([
      ["domains", ["a.com {\n}"]],
      ["domains", ["contoh.com, evil.com"]],
      ["domains", ["-bad.com"]],
      ["start", ["node", "dist/server.js; rm -rf /"]],
      ["start", ["node", "a b"]],
      ["start", ["bash", "-c", "x"]],
      ["health", "/health {"],
      ["memory", "300M\nUser=root"],
      ["package", ["../etc"]],
      ["package", ["/etc/passwd"]],
      ["name", "Api"],
      ["name", "a"],
      ["port", 80],
      ["port", 70000],
      ["shared", ["../data"]],
    ])) {
      assert.ok(problems({ ...base, [field]: value }).some((p) => p.startsWith(field)), `${field}=${JSON.stringify(value)}`);
    }
  });

  it("field tidak dikenal, field static di app node, dan data shared ikut paket ditolak", () => {
    assert.ok(problems({ ...nodeManifest("api"), porr: 1 }).some((p) => p.startsWith("porr")));
    assert.ok(problems({ ...nodeManifest("api"), root: "dist" }).some((p) => p.startsWith("root")));
    assert.ok(
      problems({ ...nodeManifest("api"), package: ["dist", "data/app.db"] }).some((p) => p.includes('"data"')),
    );
  });

  it("shared: a folder up to three levels deep, with upper-case letters; the folder itself may be in the package", () => {
    const shared = ["data", "public/uploads", "web/assets/Produk", "App_Data"];
    const m = parseManifest(nodeManifest("api", { package: ["dist", "public", "data"], shared, backup: ["public/uploads", "web/assets/Produk/a.db"] }));
    assert.deepEqual("shared" in m && m.shared, shared);
    assert.deepEqual("backup" in m && m.backup, ["public/uploads", "web/assets/Produk/a.db"]);
  });

  it("shared: no hidden folder (also that of Shiplite), no way out, nothing that could change a config file", () => {
    const bad = [
      "a/b/c/d", "/data", "data/", "a//b", "./data", "data/.", "../data", "public/../data", "public/..", ".shiplite", "public/.shiplite/x", ".env",
      "public/.well-known", "1data", "a/1b", "a b", "a/b\nc", "a/b\n", "a.b", "a/{x}", "a/$HOME", 'a/"b"', `a/${"b".repeat(32)}`, "",
    ];
    for (const folder of [...bad, 1, null]) {
      const found = problems(nodeManifest("api", { shared: [folder] }));
      assert.deepEqual(found, ['shared[0]: folder relatif, paling dalam tiga tingkat dan tanpa titik, misalnya "data" atau "public/uploads"'], JSON.stringify(folder));
    }
  });

  it("shared: folders may not contain each other; backup must lie in one of them", () => {
    assert.deepEqual(problems(nodeManifest("api", { shared: ["public/uploads/foto", "data", "public/uploads"] })), [
      'shared: "public/uploads" memuat "public/uploads/foto"; tulis salah satunya saja',
    ]);
    assert.deepEqual(problems(nodeManifest("api", { shared: ["public/upload", "public/uploads"] })), []);
    assert.deepEqual(problems(nodeManifest("api", { shared: ["public/uploads", "public/uploads"] })), ["shared: ada folder ganda"]);
    for (const file of ["public", "public/uploads2", "public/x.db", "uploads"]) {
      assert.deepEqual(problems(nodeManifest("api", { shared: ["public/uploads"], backup: [file] })), ["backup[0]: harus di dalam folder shared (public/uploads)"]);
    }
    assert.ok(problems(nodeManifest("api", { package: ["dist", "public/uploads/a.jpg"], shared: ["public/uploads"] })).some((p) => p.includes('"public/uploads" juga ada di package')));
  });

  it("path_param: the name of one query parameter, only for PHP with a root", () => {
    const php = (/** @type {Record<string, unknown>} */ over) => ({ name: "toko", type: "php", php: "8.4", domains: [], package: ["public"], port: 4800, root: "public", ...over });
    const parsed = (/** @type {Record<string, unknown>} */ over) => /** @type {any} */ (parseManifest(php(over))).path_param;
    for (const name of ["url", "_q", "Halaman_2", "a".repeat(31)]) assert.equal(parsed({ path_param: name }), name);
    assert.equal(parsed({}), null);
    assert.equal(parsed({ path_param: null }), null);
    for (const name of ["", "1a", "a-b", "a b", "a[]", "a.b", "a&b", "a\n", "{path}", "é", "a".repeat(32), 1, ["url"]]) {
      assert.deepEqual(problems(php({ path_param: name })), ['path_param: nama parameter, misalnya "url" (huruf, angka, atau "_", paling panjang 31 karakter, tidak diawali angka)'], JSON.stringify(name));
    }
    assert.deepEqual(problems(php({ path_param: "url", root: undefined, start: ["php", "server.php"] })), ['path_param: hanya untuk PHP dengan "root"']);
    assert.deepEqual(problems(nodeManifest("api", { path_param: "url" })), ["path_param: field tidak dikenal untuk type node"]);
  });

  it("app node tanpa domain lolos validasi; static tanpa domain ditolak", () => {
    assert.deepEqual(parseManifest(nodeManifest("panel", { domains: [] })).domains, []);
    assert.deepEqual(problems({ ...nodeManifest("panel"), domains: [], redirect_www: true }).filter((p) => p.startsWith("redirect_www")).length > 0, true);
    assert.ok(problems({ ...nodeManifest("api"), domains: Array.from({ length: 11 }, (_, i) => `a${i}.example.com`) }).includes("domains: daftar 0–10 domain"));
    const staticBase = { name: "situs", type: "static", package: ["dist"] };
    assert.ok(problems({ ...staticBase, domains: [] }).includes("domains: daftar 1–10 domain"));
    assert.ok(problems(staticBase).includes("domains: daftar 1–10 domain"));
  });

  it("redirect_www butuh domain utama dan pasangan www-nya", () => {
    const base = { name: "situs", type: "static", package: ["dist"], redirect_www: true };
    assert.ok(problems({ ...base, domains: ["contoh.com"] }).some((p) => p.startsWith("redirect_www")));
    assert.ok(problems({ ...base, domains: ["www.contoh.com"] }).some((p) => p.startsWith("redirect_www")));
    assert.deepEqual(problems({ ...base, domains: ["contoh.com", "www.contoh.com"] }), []);
  });

  it("fitur situs statis: nilai yang bisa memecah config Caddy ditolak", () => {
    const base = { name: "situs", type: "static", domains: ["a.com"], package: ["dist"] };
    for (const [field, value] of /** @type {[string, unknown][]} */ ([
      ["headers", { "X-A": 'nilai "kutip"' }],
      ["headers", { "X-A": "a\nb" }],
      ["headers", { "X-A": "{env.SECRET}" }],
      ["headers", { "X-A": "a`b" }],
      ["headers", { "Nama Header": "x" }],
      ["headers", { "Cache-Control": "no-store" }],
      ["file_headers", { "/a/*": { "Content-Type": "x" } }],
      ["file_headers", { "relatif": { "Content-Type": "x" } }],
      ["immutable", ["_astro/*"]],
      ["immutable", ["/a b/*"]],
      ["not_found", { "/id": "id/404.html" }],
      ["not_found", { "/": "../404.html" }],
      ["redirects", [{ from: "/a", to: "/b", status: 200 }]],
      ["redirects", [{ from: "/a b", to: "/b" }]],
      ["redirects", [{ from: "/a", to: "http://x.com/" }]],
      ["redirects", [{ from: "/a", to: "/b\n}" }]],
      ["redirects", [{ from: "/", to: "/id/", when: { cookie: "lang=i d" } }]],
      ["redirects", [{ from: "/", to: "/id/", when: { header: "Accept-Language" } }]],
      ["redirects", [{ from: "/", to: "/id/", when: { cookie: "a=b", header: "X", prefix: "y" } }]],
    ])) {
      assert.ok(problems({ ...base, [field]: value }).some((p) => p.startsWith(field)), `${field}=${JSON.stringify(value)}`);
    }
    assert.ok(problems({ ...base, spa: true, clean_urls: true }).length > 0);
  });

  it("not_found string = semua path; objek diurutkan dari awalan terpanjang", () => {
    const base = { name: "situs", type: "static", domains: ["a.com"], package: ["dist"] };
    const one = parseManifest({ ...base, not_found: "404.html" });
    const many = parseManifest({ ...base, not_found: { "/": "404.html", "/id/": "id/404.html" } });
    if (one.type !== "static" || many.type !== "static") throw new Error("static");
    assert.deepEqual(one.not_found, [{ prefix: "/", file: "404.html" }]);
    assert.deepEqual(many.not_found.map((e) => e.prefix), ["/id/", "/"]);
    const redirect = parseManifest({ ...base, redirects: [{ from: "/x", to: "https://b.com/y" }] });
    if (redirect.type !== "static") throw new Error("static");
    assert.deepEqual(redirect.redirects, [{ from: "/x", to: "https://b.com/y", status: 301, when: null }]);
  });

  it("app python: versi Python, start modul atau file, field service sama dengan node", () => {
    const m = parseManifest(pythonManifest("tools", { shared: ["data"], backup: ["data/app.db"], memory: "350M" }));
    assert.equal(m.type, "python");
    if (m.type !== "python") return;
    assert.equal(m.python, "3.12");
    assert.equal(m.node, null);
    assert.equal(m.port, 4700);
    assert.equal(m.health, "/api/health");
    assert.deepEqual(m.shared, ["data"]);
    assert.deepEqual(m.backup, ["data/app.db"]);
    assert.equal(m.memory, "350M");
    assert.equal(parseManifest(pythonManifest("tools", { start: ["python", "app.py"] })).type, "python");
  });

  it("app python: versi, perintah start, dan field yang salah ditolak", () => {
    assert.ok(problems(pythonManifest("tools", { python: undefined })).some((p) => p.startsWith("python:")));
    assert.ok(problems(pythonManifest("tools", { python: "3" })).some((p) => p.startsWith("python:")));
    assert.ok(problems(pythonManifest("tools", { python: 3.12 })).some((p) => p.startsWith("python:")));
    assert.ok(problems(pythonManifest("tools", { start: ["node", "app.js"] })).some((p) => p.startsWith("start:")));
    assert.ok(problems(pythonManifest("tools", { start: ["python", "-m"] })).some((p) => p.startsWith("start:")));
    assert.ok(problems(pythonManifest("tools", { start: ["python", "-m", "app; rm -rf /"] })).some((p) => p.startsWith("start[2]")));
    assert.ok(problems(pythonManifest("tools", { spa: true })).includes("spa: field tidak dikenal untuk type python"));
    assert.ok(problems(nodeManifest("words", { python: "3.12" })).includes("python: field tidak dikenal untuk type node"));
    assert.ok(problems({ ...pythonManifest("tools"), type: "ruby" }).some((p) => p.startsWith("type:")));
  });

  it("bukan objek", () => {
    assert.throws(() => parseManifest([]), ManifestError);
    assert.throws(() => parseManifest(null), ManifestError);
  });
});

const PHP = {
  name: "toko",
  type: "php",
  php: "8.4",
  domains: ["toko.example.com"],
  build: "composer install --no-dev --optimize-autoloader",
  package: ["app", "public", "vendor", "artisan"],
  root: "public",
  port: 4800,
  health: "/up",
  shared: ["storage"],
  memory: "256M",
};
const BINARY = {
  name: "api",
  type: "binary",
  domains: ["api.example.com"],
  build: "CGO_ENABLED=0 go build -o api ./cmd/api",
  package: ["api"],
  port: 4900,
  start: ["./api", "--port", "4900"],
  health: "/health",
};

describe("parseManifest: php, binary, workers, release", () => {
  it("app php mode root: versi, root, default health, tanpa worker", () => {
    const m = parseManifest({ ...PHP, health: undefined });
    assert.equal(m.type, "php");
    if (m.type !== "php") return;
    assert.equal(m.php, "8.4");
    assert.equal(m.root, "public");
    assert.equal(m.start, null);
    assert.equal(m.health, "/");
    assert.equal(m.php_ini, null);
    assert.equal(m.node, null);
    assert.deepEqual(m.workers, []);
    assert.equal(m.release, null);
  });

  it("app php: root dan start sekaligus, atau tanpa keduanya, ditolak", () => {
    assert.throws(() => parseManifest({ ...PHP, start: ["php", "server.php"] }), /tepat satu dari "root" atau "start"/);
    assert.throws(() => parseManifest({ ...PHP, root: undefined }), /tepat satu dari "root" atau "start"/);
  });

  it("app php mode start: start[0] harus php", () => {
    const base = { ...PHP, root: undefined };
    assert.throws(() => parseManifest({ ...base, start: ["node", "server.js"] }), /start/);
    const m = parseManifest({ ...base, start: ["php", "server.php"] });
    assert.equal(m.type, "php");
    if (m.type !== "php") return;
    assert.deepEqual(m.start, ["php", "server.php"]);
    assert.equal(m.root, null);
  });

  it("app php: versi PHP harus 8.x", () => {
    assert.throws(() => parseManifest({ ...PHP, php: "7.4" }), /php: versi PHP 8\.x, misalnya "8\.6"/);
    assert.throws(() => parseManifest({ ...PHP, php: "8" }), /php:/);
    assert.throws(() => parseManifest({ ...PHP, php: undefined }), /php:/);
  });

  it("app php: php_ini folder relatif dan node untuk build", () => {
    const m = parseManifest({ ...PHP, php_ini: "config/php", node: "24" });
    assert.equal(m.type, "php");
    if (m.type !== "php") return;
    assert.equal(m.php_ini, "config/php");
    assert.equal(m.node, "24");
    assert.throws(() => parseManifest({ ...PHP, php_ini: "../x" }), /php_ini/);
  });

  it("app binary: ./ di depan dibuang, path keluar release ditolak", () => {
    const m = parseManifest(BINARY);
    assert.equal(m.type, "binary");
    if (m.type !== "binary") return;
    assert.deepEqual(m.start, ["api", "--port", "4900"]);
    assert.equal(m.go, null);
    assert.equal(m.node, null);
    assert.equal(parseManifest({ ...BINARY, go: "1.23" }).type, "binary");
    for (const start of [["../api"], ["/usr/bin/api"], ["."], ["./"]]) {
      assert.throws(() => parseManifest({ ...BINARY, start }), /start/, JSON.stringify(start));
    }
    assert.throws(() => parseManifest({ ...BINARY, go: "2.0" }), /go: versi Go untuk build, misalnya "1\.27"/);
  });

  it("workers: nama, jumlah, start mengikuti tipe app, memory default dari app", () => {
    const w = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`w${i}`, { start: ["php", "artisan", "x"] }]));
    assert.throws(() => parseManifest({ ...PHP, workers: w(6) }), /maks 5 worker/);
    assert.equal(parseManifest({ ...PHP, workers: w(5) }).workers.length, 5);
    assert.throws(() => parseManifest({ ...PHP, workers: { Queue: { start: ["php", "a.php"] } } }), /workers/);
    assert.throws(() => parseManifest({ ...PHP, workers: { queue: { start: ["node", "x.js"] } } }), /workers\.queue\.start/);
    assert.throws(() => parseManifest({ ...PHP, workers: { queue: { start: ["php", "a.php"], port: 1 } } }), /workers\.queue\.port: field tidak dikenal/);
    const m = parseManifest({
      ...PHP,
      workers: {
        queue: { start: ["php", "artisan", "queue:work"], memory: "128M" },
        jadwal: { start: ["php", "artisan", "schedule:work"] },
      },
    });
    assert.deepEqual(m.type === "php" ? m.workers : [], [
      { name: "jadwal", start: ["php", "artisan", "schedule:work"], memory: "256M" },
      { name: "queue", start: ["php", "artisan", "queue:work"], memory: "128M" },
    ]);
    const b = parseManifest({ ...BINARY, workers: { jobs: { start: ["./api", "--jobs"] } } });
    assert.deepEqual(b.type === "binary" ? b.workers[0]?.start : [], ["api", "--jobs"]);
  });

  it("release: aturan start tipe app; tidak dikenal di situs statis", () => {
    const m = parseManifest(nodeManifest("api", { release: ["node", "migrate.js"] }));
    assert.equal(m.type === "node" ? m.release?.[0] : null, "node");
    assert.throws(() => parseManifest(nodeManifest("api", { release: ["python", "m.py"] })), /release/);
    assert.throws(() => parseManifest(nodeManifest("api", { workers: [] })), /workers/);
    const site = { name: "situs", type: "static", domains: ["s.com"], package: ["dist"] };
    assert.throws(() => parseManifest({ ...site, release: ["node", "x.js"] }), /release: field tidak dikenal/);
    assert.throws(() => parseManifest({ ...site, workers: {} }), /workers: field tidak dikenal/);
  });

  it("app node dan python lama tanpa field baru tetap valid", () => {
    const n = parseManifest(nodeManifest("lajur"));
    assert.deepEqual(n, {
      name: "lajur",
      domains: ["lajur.example.com"],
      redirect_www: false,
      build: "npm ci && npm run build",
      directory: null,
      build_env: {},
      package: ["dist", "package.json"],
      port: 4300,
      paths: [],
      start: ["node", "dist/server.js"],
      health: "/api/health",
      shared: ["data"],
      memory: "300M",
      required_env: [],
      backup: [],
      workers: [],
      release: null,
      type: "node",
      node: "24",
    });
    const p = parseManifest(pythonManifest("grammar"));
    assert.deepEqual(p, {
      name: "grammar",
      domains: ["grammar.example.com"],
      redirect_www: false,
      build: 'python -m pip install --target vendor ".[server]"',
      directory: null,
      build_env: {},
      package: ["vendor"],
      port: 4700,
      paths: [],
      start: ["python", "-m", "gunicorn", "--bind", "127.0.0.1:4700", "tools_work.web.wsgi:app"],
      health: "/api/health",
      shared: [],
      memory: "300M",
      required_env: [],
      backup: [],
      workers: [],
      release: null,
      type: "python",
      python: "3.12",
      node: null,
    });
  });
});

describe("port tunnel panel", () => {
  it("461 dan 462 ditolak untuk semua app: di bawah 1024", () => {
    for (const port of [461, 462, 1023]) {
      assert.throws(() => parseManifest(nodeManifest("satu", { port })), /port: bilangan bulat 1024–65535/, String(port));
    }
    assert.equal(parseManifest(nodeManifest("satu", { port: 1024 })).type, "node");
  });
});

describe("conflicts", () => {
  it("domain atau port yang sama dengan app lain; app sendiri diabaikan", () => {
    const a = parseManifest(nodeManifest("satu", { domains: ["x.com"], port: 4300 }));
    const b = parseManifest(nodeManifest("dua", { domains: ["x.com"], port: 4300 }));
    const c = parseManifest(nodeManifest("tiga", { domains: ["y.com"], port: 4400 }));
    assert.equal(conflicts(a, [b]).length, 2);
    assert.deepEqual(conflicts(a, [c]), []);
    assert.deepEqual(conflicts(a, [a]), []);
  });

  it("port app python bentrok dengan app node", () => {
    const node = parseManifest(nodeManifest("words", { port: 4700 }));
    const python = parseManifest(pythonManifest("tools"));
    assert.deepEqual(conflicts(python, [node]), ['port 4700 sudah dipakai aplikasi "words"']);
  });

  it("situs statis tidak punya port", () => {
    const site = parseManifest({ name: "situs", type: "static", domains: ["s.com"], package: ["dist"] });
    const api = parseManifest(nodeManifest("api"));
    assert.deepEqual(conflicts(site, [api]), []);
  });

  it("port app php dan binary bentrok dengan app lain", () => {
    const php = parseManifest({ ...PHP, port: 4800 });
    const bin = parseManifest({ ...BINARY, port: 4800 });
    const node = parseManifest(nodeManifest("words", { port: 4800 }));
    assert.deepEqual(conflicts(php, [bin]), ['port 4800 sudah dipakai aplikasi "api"']);
    assert.deepEqual(conflicts(bin, [node]), ['port 4800 sudah dipakai aplikasi "words"']);
    assert.deepEqual(conflicts(node, [php]), ['port 4800 sudah dipakai aplikasi "toko"']);
  });
});

describe("one repository with several apps", () => {
  const app = (/** @type {Record<string, unknown>} */ more, name = "shop-api") => nodeManifest(name, { domains: ["shop.example.com"], ...more });
  const refused = (/** @type {Record<string, unknown>} */ more, /** @type {string} */ field) =>
    assert.ok(problems(app(more)).some((p) => p.startsWith(field)), JSON.stringify(more).slice(0, 120));

  it("directory: a relative folder, for every type; null without one", () => {
    assert.equal(parseManifest(app({ directory: "apps/web" })).directory, "apps/web");
    assert.equal(parseManifest(app({ directory: "apps/web/" })).directory, "apps/web");
    assert.equal(parseManifest(app({})).directory, null);
    assert.equal(parseManifest({ name: "site", type: "static", domains: ["s.com"], package: ["dist"], directory: "web" }).directory, "web");
    for (const directory of ["/x", "../x", "a/../b", "a b", "", ".", "./", "-x", "a//b", 1, ["web"]]) refused({ directory }, "directory:");
  });

  it("build_env: names and values for the build, without secrets", () => {
    assert.deepEqual(parseManifest(app({ build_env: { NEXT_PUBLIC_A: "x", API_URL: "" } })).build_env, { NEXT_PUBLIC_A: "x", API_URL: "" });
    assert.deepEqual(parseManifest(app({})).build_env, {});
    for (const name of ["1A", "A-B", "", "API_SECRET", "next_private_x", "DB_PASSWORD", "VITE_TOKEN", "API_KEY", "APP_KEY", "DATABASE_URL", "DB_PASS", "SMTP_PASSWD", "AWS_ACCESS_KEY_ID", "GOOGLE_CREDENTIALS", "PATH", "HOME", "BASH_ENV", "GITHUB_ENV", "RUNNER_TEMP", "NODE_OPTIONS", "LD_PRELOAD"]) {
      refused({ build_env: { [name]: "x" } }, "build_env");
    }
    for (const name of ["VITE_MAPS_KEY", "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", "PUBLIC_API_KEY", "REACT_APP_FIREBASE_API_KEY", "KEYBOARD", "COMPASS_URL"]) {
      assert.deepEqual(parseManifest(app({ build_env: { [name]: "x" } })).build_env, { [name]: "x" });
    }
    for (const value of [1, null, "a\nb", "a\u0000", "x".repeat(1001)]) refused({ build_env: { A: value } }, "build_env");
    refused({ build_env: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`A${i}`, "x"])) }, "build_env");
    refused({ build_env: ["A"] }, "build_env");
  });

  it("paths: the part of its domains that a service answers", () => {
    const m = parseManifest(app({ paths: ["/api/", "/uploads"] }));
    assert.deepEqual(m.type === "node" && m.paths, ["/api", "/uploads"]);
    const whole = parseManifest(app({}));
    assert.deepEqual(whole.type === "node" && whole.paths, []);
    for (const paths of [[], ["/"], ["//"], ["api"], ["/a*"], ["/a/../b"], ["/a/./b"], ["/a//b"], ["/a b"], ["/a%2Fb"], [1], "/api", Array.from({ length: 11 }, (_, i) => `/a${i}`), ["/api", "/api/v2"], ["/api", "/API"]]) {
      refused({ paths }, "paths");
    }
    refused({ paths: ["/api"], domains: [] }, "paths");
    // Whoever answers there can get a certificate for the whole domain.
    for (const path of ["/.well-known", "/.WELL-known/acme-challenge", "/.well-known/acme-challenge/x", "/.well-known/pki-validation"]) refused({ paths: [path] }, "paths");
    assert.equal(problems(app({ paths: ["/.well-known/openid-configuration"] })).length, 0);
    refused({ paths: ["/api"], domains: ["shop.example.com", "www.shop.example.com"], redirect_www: true }, "paths");
    assert.ok(problems({ name: "site", type: "static", domains: ["s.com"], package: ["dist"], paths: ["/api"] }).some((p) => p.startsWith("paths")));
  });

  it("covers: whole folders of the address, letters of any case, like Caddy", () => {
    for (const path of ["/api", "/api/", "/api/v1", "/API/v1"]) assert.ok(covers("/api", path), path);
    for (const path of ["/apix", "/", "/v1/api"]) assert.ok(!covers("/api", path), path);
  });

  it("apps share a domain when one serves the rest and no parts overlap", () => {
    const web = parseManifest(app({ port: 4301 }, "shop-web"));
    const api = parseManifest(app({ port: 4302, paths: ["/api"] }));
    const v2 = parseManifest(app({ port: 4303, paths: ["/files", "/API/v2"] }, "shop-v2"));
    const second = parseManifest(app({ port: 4304 }, "shop-two"));
    const files = parseManifest(app({ port: 4305, paths: ["/files"] }, "shop-files"));
    assert.deepEqual(conflicts(web, [api]), []);
    assert.deepEqual(conflicts(api, [web, files]), []);
    assert.deepEqual(conflicts(second, [web, api]), ['domain shop.example.com sudah dipakai aplikasi "shop-web"']);
    assert.deepEqual(conflicts(v2, [api]), ['alamat shop.example.com/api sudah dipakai aplikasi "shop-api"']);
    assert.deepEqual(conflicts(api, [v2]), ['alamat shop.example.com/API/v2 sudah dipakai aplikasi "shop-v2"']);
    assert.deepEqual(conflicts(parseManifest(app({ port: 4301, paths: ["/x"] })), [web]), ['port 4301 sudah dipakai aplikasi "shop-web"']);
  });
});
