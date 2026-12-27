// @ts-check
// release/shiplite-install.sh, tanpa root: dengan SL_INSTALL_ROOT (awalan path, juga melewati cek root) dan
// SL_INSTALL_DRY_RUN=1 (tanpa unduhan, skrip setup tidak dijalankan), atau tanpa dry-run dengan curl palsu di PATH
// (unduhan sungguhan dari folder sementara). Paket palsu kecil + SHA256SUMS dibuat di folder sementara; skrip setup di
// dalamnya hanya mencetak argumen. Lalu release/check-package.sh pada paket buatan.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const INSTALLER = path.resolve(import.meta.dirname, "../../release/shiplite-install.sh");
const RELEASES = "https://github.com/dodi345/shiplite/releases";

/** @type {string} */
let tmp;
let counter = 0;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sl-installer-test-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** @param {string} name */
function freshDir(name) {
  counter += 1;
  const dir = path.join(tmp, `${name}-${counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** @param {string} file */
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/**
 * Paket palsu `<dir>/shiplite.tar.gz` (folder atas shiplite/) dan SHA256SUMS di sampingnya.
 * @param {object} [opts]
 * @param {string} [opts.version] isi shiplite/VERSION
 * @param {Record<string, string>} [opts.files] file tambahan (path relatif terhadap folder staging)
 * @param {string[]} [opts.entries] argumen tar untuk isi paket (default: ["shiplite"])
 * @param {((hash: string) => string) | null} [opts.sums] isi SHA256SUMS; null = tidak ada file SHA256SUMS
 */
function makePackage(opts = {}) {
  const dir = freshDir("pkg");
  const stage = freshDir("stage");
  /** @type {Record<string, string>} */
  const files = {
    "shiplite/VERSION": `${opts.version ?? "0.1.0"}\n`,
    "shiplite/engine/setup/install.sh": 'echo "install.sh palsu $*"\n',
    "shiplite/engine/setup/bootstrap.sh": 'echo "bootstrap.sh palsu $*"\n',
    ...opts.files,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(stage, rel)), { recursive: true });
    fs.writeFileSync(path.join(stage, rel), content);
  }
  const tarball = path.join(dir, "shiplite.tar.gz");
  const tar = spawnSync("tar", ["-czf", tarball, "-C", stage, ...(opts.entries ?? ["shiplite"])], { encoding: "utf8" });
  assert.equal(tar.status, 0, tar.stderr);
  const hash = sha256(tarball);
  const sums = opts.sums === undefined ? (/** @type {string} */ h) => `${h}  shiplite.tar.gz\n${"0".repeat(64)}  shiplite-install.sh\n` : opts.sums;
  if (sums !== null) fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums(hash));
  return { dir, tarball, hash };
}

/**
 * Jalankan installer dengan SL_INSTALL_ROOT baru (kosong) dan SL_INSTALL_DRY_RUN=1.
 * @param {string[]} args
 * @param {Record<string, string>} [extraEnv]
 * @param {string} [root] SL_INSTALL_ROOT yang dipakai lagi (mis. untuk pemasangan kedua)
 */
function install(args, extraEnv = {}, root = freshDir("root")) {
  const r = spawnSync("bash", [INSTALLER, ...args], {
    env: { PATH: process.env.PATH ?? "", SL_INSTALL_ROOT: root, SL_INSTALL_DRY_RUN: "1", ...extraEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 20000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr, root, src: path.join(root, "var", "lib", "shiplite", "src") };
}

/** Isi folder src (kosong kalau folder belum ada). @param {string} src */
const srcEntries = (src) => (fs.existsSync(src) ? fs.readdirSync(src).sort() : []);

/** @param {string} out */
const lastLine = (out) => out.trimEnd().split("\n").at(-1);

describe("shiplite-install.sh", () => {
  it("--file dengan checksum cocok: dibuka ke src/<VERSION> dan perintah install dicetak dengan opsi yang diteruskan", () => {
    const pkg = makePackage();
    const r = install(["--file", pkg.tarball, "install", "--runtime", "node:24,php:8.6"]);
    assert.equal(r.code, 0, r.err + r.out);
    const dest = path.join(r.src, "0.1.0");
    assert.equal(fs.readFileSync(path.join(dest, "VERSION"), "utf8"), "0.1.0\n");
    assert.ok(fs.existsSync(path.join(dest, "engine", "setup", "install.sh")));
    assert.deepEqual(srcEntries(r.src), ["0.1.0"], "tidak ada folder sementara yang tertinggal");
    assert.equal(lastLine(r.out), `bash ${dest}/engine/setup/install.sh --runtime node:24,php:8.6`);
    assert.ok(!r.out.includes("palsu"), "dry-run tidak menjalankan skrip setup");
  });

  it("bootstrap: opsi diteruskan apa adanya ke bootstrap.sh", () => {
    const pkg = makePackage();
    const r = install(["--file", pkg.tarball, "bootstrap", "--user", "admin", "--yes"]);
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(lastLine(r.out), `bash ${path.join(r.src, "0.1.0")}/engine/setup/bootstrap.sh --user admin --yes`);
  });

  it("checksum tidak cocok: exit bukan 0, pesan menyebut checksum, folder src/<VERSION> tidak ada", () => {
    const pkg = makePackage({ sums: () => `${"0".repeat(64)}  shiplite.tar.gz\n` });
    const r = install(["--file", pkg.tarball, "install"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /checksum/i);
    assert.ok(!fs.existsSync(path.join(r.src, "0.1.0")));
    assert.deepEqual(srcEntries(r.src), []);
  });

  it("--file tanpa SHA256SUMS di sampingnya: exit bukan 0", () => {
    const pkg = makePackage({ sums: null });
    const r = install(["--file", pkg.tarball, "install"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /SHA256SUMS/);
    assert.deepEqual(srcEntries(r.src), []);
  });

  it("SHA256SUMS tanpa baris shiplite.tar.gz: exit bukan 0, tidak ada yang dibuka", () => {
    const pkg = makePackage({ sums: () => `${"0".repeat(64)}  shiplite-install.sh\n` });
    const r = install(["--file", pkg.tarball, "install"]);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /shiplite\.tar\.gz/);
    assert.deepEqual(srcEntries(r.src), []);
  });

  it("--version v0.1.0 membentuk URL …/releases/download/v0.1.0/shiplite.tar.gz; tanpa versi memakai …/releases/latest/download/", () => {
    const pinned = install(["--version", "v0.1.0", "install"]);
    assert.equal(pinned.code, 0, pinned.err + pinned.out);
    assert.ok(pinned.out.includes(`${RELEASES}/download/v0.1.0/shiplite.tar.gz`), pinned.out);
    assert.ok(pinned.out.includes(`${RELEASES}/download/v0.1.0/SHA256SUMS`), pinned.out);
    assert.equal(lastLine(pinned.out), `bash ${path.join(pinned.src, "0.1.0")}/engine/setup/install.sh`);

    const latest = install(["bootstrap", "--user", "admin"]);
    assert.equal(latest.code, 0, latest.err + latest.out);
    assert.ok(latest.out.includes(`${RELEASES}/latest/download/shiplite.tar.gz`), latest.out);
    assert.ok(latest.out.includes(`${RELEASES}/latest/download/SHA256SUMS`), latest.out);
    assert.match(lastLine(latest.out) ?? "", /^bash \S+\/engine\/setup\/bootstrap\.sh --user admin$/);
    assert.ok(!fs.existsSync(latest.src), "dry-run tanpa --file tidak mengunduh atau membuka apa pun");
  });

  it("perintah selain bootstrap/install: exit 2", () => {
    const pkg = makePackage();
    for (const args of [
      ["upgrade"],
      ["--file", pkg.tarball, "uninstall"],
      ["--version", "v0.1.0", "--file", pkg.tarball, "install"],
      ["--version", "terbaru", "install"],
      ["--file"],
    ]) {
      const r = install(args);
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.err}${r.out}`);
      assert.deepEqual(srcEntries(r.src), [], args.join(" "));
    }
  });

  it("isi paket di luar folder shiplite/ atau VERSION tidak valid: ditolak, tidak ada yang dibuka", () => {
    const outside = makePackage({ files: { "lain.txt": "x\n" }, entries: ["shiplite", "lain.txt"] });
    const absolute = makePackage();
    const absFile = path.join(freshDir("abs"), "mutlak.txt");
    fs.writeFileSync(absFile, "x\n");
    const absTar = spawnSync("tar", ["-czPf", absolute.tarball, "-C", path.dirname(absolute.tarball), absFile], { encoding: "utf8" });
    assert.equal(absTar.status, 0, absTar.stderr);
    fs.writeFileSync(path.join(absolute.dir, "SHA256SUMS"), `${sha256(absolute.tarball)}  shiplite.tar.gz\n`);
    const badVersion = makePackage({ version: "../../etc" });

    for (const [label, pkg] of /** @type {const} */ ([
      ["di luar shiplite/", outside],
      ["path mutlak", absolute],
      ["VERSION tidak valid", badVersion],
    ])) {
      const r = install(["--file", pkg.tarball, "install"]);
      assert.equal(r.code, 1, `${label}: ${r.err}${r.out}`);
      assert.match(r.err, /paket tidak valid/, label);
      assert.deepEqual(srcEntries(r.src), [], label);
      assert.ok(!fs.existsSync(path.join(r.root, "etc")), label);
    }
  });

  it("dijalankan ulang dengan versi yang sama: src/<VERSION> diganti, tidak ada sisa", () => {
    const first = makePackage({ files: { "shiplite/engine/lama.txt": "lama\n" } });
    const root = install(["--file", first.tarball, "install"]).root;
    const second = makePackage({ files: { "shiplite/engine/baru.txt": "baru\n" } });
    const r = install(["--file", second.tarball, "install"], {}, root);
    assert.equal(r.code, 0, r.err + r.out);
    const dest = path.join(r.src, "0.1.0");
    assert.ok(fs.existsSync(path.join(dest, "engine", "baru.txt")));
    assert.ok(!fs.existsSync(path.join(dest, "engine", "lama.txt")));
    assert.deepEqual(srcEntries(r.src), ["0.1.0"]);
  });

  it("tanpa perintah di server baru => bootstrap, argumen diteruskan", () => {
    const pkg = makePackage();
    const r = install(["--file", pkg.tarball, "--runtime", "node:24,php:8.6", "--yes"]);
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^Perintah: bootstrap \(server baru\)$/m);
    assert.equal(lastLine(r.out), `bash ${path.join(r.src, "0.1.0")}/engine/setup/bootstrap.sh --runtime node:24,php:8.6 --yes`);

    // Tanpa argumen sama sekali (curl … | sudo bash): bootstrap dengan default, tanpa opsi.
    const bare = install([]);
    assert.equal(bare.code, 0, bare.err + bare.out);
    assert.match(bare.out, /^Perintah: bootstrap \(server baru\)$/m);
    assert.match(lastLine(bare.out) ?? "", /^bash \S+\/engine\/setup\/bootstrap\.sh$/);

    // Perintah yang ditulis sendiri tidak ditebak ulang.
    const explicit = install(["--file", pkg.tarball, "install"]);
    assert.equal(explicit.code, 0, explicit.err + explicit.out);
    assert.ok(!explicit.out.includes("Perintah:"), explicit.out);
  });

  /** SL_INSTALL_ROOT baru dengan file-file (path relatif terhadap root) yang sudah ada. @param {string[]} files */
  const rootWith = (files) => {
    const root = freshDir("root");
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), "0.1.0\n");
    }
    return root;
  };

  it("tanpa perintah di server terpasang (ada usr/local/lib/shiplite/VERSION) => install", () => {
    const pkg = makePackage();
    const r = install(["--file", pkg.tarball], {}, rootWith(["usr/local/lib/shiplite/VERSION"]));
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^Perintah: install \(update Shiplite yang sudah terpasang\)$/m);
    assert.ok(!r.out.includes("bootstrap"), r.out);
    assert.equal(lastLine(r.out), `bash ${path.join(r.src, "0.1.0")}/engine/setup/install.sh`);
  });

  it("bootstrap.state ada => bootstrap walaupun VERSION ada", () => {
    const pkg = makePackage();
    const root = rootWith(["usr/local/lib/shiplite/VERSION", "var/lib/shiplite/bootstrap.state"]);
    const r = install(["--file", pkg.tarball, "--user", "budi"], {}, root);
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /^Perintah: bootstrap \(server baru\)$/m);
    assert.equal(lastLine(r.out), `bash ${path.join(r.src, "0.1.0")}/engine/setup/bootstrap.sh --user budi`);
  });

  it("--user budi tanpa perintah diteruskan ke bootstrap", () => {
    const r = install(["--user", "budi"]);
    assert.equal(r.code, 0, r.err + r.out);
    assert.ok(r.out.includes(`${RELEASES}/latest/download/shiplite.tar.gz`), r.out);
    assert.match(lastLine(r.out) ?? "", /^bash \S+\/engine\/setup\/bootstrap\.sh --user budi$/);
    const pinned = install(["--version", "v0.1.0", "--user", "budi", "--ssh-password", "no"]);
    assert.equal(pinned.code, 0, pinned.err + pinned.out);
    assert.equal(lastLine(pinned.out), `bash ${path.join(pinned.src, "0.1.0")}/engine/setup/bootstrap.sh --user budi --ssh-password no`);
  });

  it("kata 'upgrade' => exit 2", () => {
    const pkg = makePackage();
    for (const args of [["upgrade"], ["--file", pkg.tarball, "upgrade", "--user", "budi"], ["--version", "v0.1.0", "budi"]]) {
      const r = install(args);
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.err}${r.out}`);
      assert.match(r.err, /perintah tidak dikenal/, args.join(" "));
      assert.ok(!r.out.includes("Perintah:"), r.out);
      assert.deepEqual(srcEntries(r.src), [], args.join(" "));
    }
  });

  it("skrip terpotong di tengah tidak menjalankan apa pun", () => {
    const full = fs.readFileSync(INSTALLER);
    const text = full.toString("utf8");
    assert.equal(text.trimEnd().split("\n").at(-1), 'main "$@"', "baris terakhir memanggil main");
    const withoutLast = full.subarray(0, Buffer.byteLength(text.trimEnd().split("\n").slice(0, -1).join("\n")));
    const pkg = makePackage();
    const cuts = [0.1, 0.25, 0.5, 0.75, 0.9, 0.99].map((f) => full.subarray(0, Math.floor(full.length * f)));
    for (const [i, part] of [...cuts, withoutLast].entries()) {
      const file = path.join(freshDir("cut"), "shiplite-install.sh");
      fs.writeFileSync(file, part);
      const root = freshDir("root");
      const r = spawnSync("bash", [file, "--file", pkg.tarball, "--user", "budi"], {
        env: { PATH: process.env.PATH ?? "", SL_INSTALL_ROOT: root, SL_INSTALL_DRY_RUN: "1" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 20000,
      });
      assert.equal(r.stdout, "", `potongan ${i} (${part.length} byte): ${r.stdout}`);
      assert.deepEqual(fs.readdirSync(root), [], `potongan ${i}: tidak ada yang ditulis`);
    }
  });

  it("lewat pipa (cat installer | bash -s -- --file …) sama dengan bash installer --file …", () => {
    const pkg = makePackage();
    const args = ["--file", pkg.tarball, "--user", "budi", "--runtime", "node:24"];
    const run = (/** @type {boolean} */ piped) => {
      const root = freshDir("root");
      const env = { PATH: process.env.PATH ?? "", SL_INSTALL_ROOT: root, SL_INSTALL_DRY_RUN: "0", TMPDIR: freshDir("tmpdir") };
      const r = piped
        ? spawnSync("bash", ["-c", `cat "${INSTALLER}" | bash -s -- "$@"`, "_", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 })
        : spawnSync("bash", [INSTALLER, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 });
      return { code: r.status, out: r.stdout.replaceAll(root, "<root>"), err: r.stderr.replaceAll(root, "<root>") };
    };
    const file = run(false);
    assert.equal(file.code, 0, file.err + file.out);
    assert.match(file.out, /^Perintah: bootstrap \(server baru\)$/m);
    assert.match(file.out, /^bootstrap\.sh palsu --user budi --runtime node:24$/m);
    assert.deepEqual(run(true), file);
  });

  it("tanpa SL_INSTALL_DRY_RUN, tanpa SL_INSTALL_ROOT, dan bukan root: ditolak sebelum mengubah apa pun", { skip: process.getuid?.() === 0 }, () => {
    const pkg = makePackage();
    const r = install(["--file", pkg.tarball, "install"], { SL_INSTALL_DRY_RUN: "0", SL_INSTALL_ROOT: "" });
    assert.equal(r.code, 1);
    assert.match(r.err, /jalankan sebagai root/);
  });
});

// ---------------------------------------------------------------- unduhan sungguhan (curl palsu, tanpa dry-run)

/**
 * curl palsu di depan PATH. Menyalin <FAKE_CURL_DIR>/<nama file di URL> ke -o; FAKE_CURL_FAIL=<nama>:404 meniru
 * `curl -f` pada 404 (tanpa file, exit 22), <nama>:partial meniru transfer terputus (file terpotong, exit 18).
 * Setiap URL dicatat di FAKE_CURL_LOG.
 */
function fakeCurlPath() {
  const dir = freshDir("bin-curl");
  fs.writeFileSync(
    path.join(dir, "curl"),
    `#!/bin/sh
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o | --proto | --retry) [ "$1" = -o ] && out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "$url" >> "$FAKE_CURL_LOG"
name="\${url##*/}"
case "$FAKE_CURL_FAIL" in
  "$name:404") echo "curl: (22) The requested URL returned error: 404" >&2; exit 22 ;;
  "$name:partial") head -c 100 "$FAKE_CURL_DIR/$name" > "$out"; echo "curl: (18) transfer closed with outstanding read data remaining" >&2; exit 18 ;;
esac
cp "$FAKE_CURL_DIR/$name" "$out"
`,
    { mode: 0o755 },
  );
  return `${dir}:${process.env.PATH ?? ""}`;
}

/**
 * Installer tanpa dry-run: unduh lewat curl palsu dari folder paket, SL_INSTALL_ROOT dan TMPDIR baru.
 * @param {string[]} args
 * @param {string} pkgDir folder berisi shiplite.tar.gz dan SHA256SUMS
 * @param {string} [fail] FAKE_CURL_FAIL
 */
function download(args, pkgDir, fail = "") {
  const tmpdir = freshDir("tmpdir");
  const log = path.join(freshDir("curl-log"), "urls");
  const r = install(args, { SL_INSTALL_DRY_RUN: "0", PATH: fakeCurlPath(), TMPDIR: tmpdir, FAKE_CURL_DIR: pkgDir, FAKE_CURL_FAIL: fail, FAKE_CURL_LOG: log });
  const urls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n") : [];
  return { ...r, tmpdir, urls };
}

describe("shiplite-install.sh: unduhan", () => {
  it("unduhan berhasil: checksum dicek, paket dibuka, skrip setup dijalankan dengan opsi yang diteruskan, tanpa sisa", () => {
    const pkg = makePackage();
    const r = download(["--version", "v0.1.0", "install", "--runtime", "node:24"], pkg.dir);
    assert.equal(r.code, 0, r.err + r.out);
    assert.deepEqual(r.urls, [`${RELEASES}/download/v0.1.0/shiplite.tar.gz`, `${RELEASES}/download/v0.1.0/SHA256SUMS`]);
    assert.match(r.out, /^install\.sh palsu --runtime node:24$/m);
    assert.deepEqual(srcEntries(r.src), ["0.1.0"]);
    assert.deepEqual(fs.readdirSync(r.tmpdir), [], "folder unduhan sementara dihapus");
  });

  for (const [label, fail, code, failedUrl] of /** @type {const} */ ([
    ["shiplite.tar.gz 404 (curl exit 22)", "shiplite.tar.gz:404", 22, "shiplite.tar.gz"],
    ["SHA256SUMS 404 (curl exit 22)", "SHA256SUMS:404", 22, "SHA256SUMS"],
    ["transfer terputus (curl exit 18, file terpotong)", "shiplite.tar.gz:partial", 18, "shiplite.tar.gz"],
  ])) {
    it(`unduhan gagal: ${label} → berhenti, tanpa folder versi, tanpa sisa`, () => {
      const pkg = makePackage();
      const r = download(["install"], pkg.dir, fail);
      assert.equal(r.code, 1, r.err + r.out);
      assert.ok(r.urls.length > 0, "curl palsu dipanggil");
      assert.ok(r.err.includes(`curl: (${code})`), r.err);
      assert.ok(r.err.includes(`unduhan gagal: ${RELEASES}/latest/download/${failedUrl}`), r.err);
      assert.deepEqual(fs.readdirSync(r.root), [], "tidak ada yang ditulis di SL_INSTALL_ROOT");
      assert.deepEqual(fs.readdirSync(r.tmpdir), [], "folder unduhan sementara dihapus");
      assert.ok(!r.out.includes("palsu"), "skrip setup tidak dijalankan");
    });
  }
});

// ---------------------------------------------------------------- release/check-package.sh

const CHECK_PACKAGE = path.resolve(import.meta.dirname, "../../release/check-package.sh");

/** Isi minimal paket rilis yang lolos pemeriksaan (path relatif terhadap shiplite/). */
const VALID_PACKAGE = {
  VERSION: "0.1.0\n",
  COMMIT: `${"a".repeat(40)}\n`,
  LICENSE: "MIT\n",
  "README.md": "# Shiplite\n",
  "engine/bin/shiplite": "#!/usr/bin/env node\n",
  "engine/bin/shiplite-deploy": "#!/usr/bin/env node\n",
  "engine/bin/shiplite-deploy-ssh": "#!/bin/sh\n",
  "engine/bin/shiplite-agent": "#!/usr/bin/env node\n",
  "engine/bin/shiplite-job": "#!/usr/bin/env node\n",
  "engine/lib/cli.js": "\n",
  "engine/lib/php-repository.asc": "\n",
  "engine/lib/postgresql-repository.asc": "\n",
  "engine/templates/postgresql-shiplite.conf": "\n",
  "engine/vendor/README.md": "\n",
  "engine/vendor/tweetnacl/nacl-fast.js": "\n",
  "engine/vendor/tweetnacl/package.json": "{}\n",
  "engine/vendor/noble-hashes/blake2.js": "\n",
  "engine/templates/caller-workflow.yml": "\n",
  "engine/templates/caller-workflow-app.yml": "\n",
  "engine/setup/bootstrap.sh": "\n",
  "engine/setup/install.sh": "\n",
  "engine/setup/lib/paths.sh": "\n",
  "engine/setup/motd/60-shiplite-panel": "#!/bin/sh\n",
  "engine/systemd/app@.service": "\n",
  "engine/systemd/caddy-shiplite.conf": "\n",
  "engine/systemd/shiplite-admin.socket": "\n",
  "engine/systemd/shiplite-admin@.service": "\n",
  "engine/systemd/shiplite-tunnel.service": "\n",
  "engine/caddy/Caddyfile": "\n",
  "engine/templates/deploy.node.json": "{}\n",
  "engine/package.json": "{}\n",
  "panel/dist/index.js": "\n",
  "panel/node_modules/hono/package.json": "{}\n",
  "panel/node_modules/hono/test/ok.js": "// test milik dependency boleh\n",
  "panel/package.json": "{}\n",
  "panel/deploy.template.json": "{}\n",
  "panel/.env.example": "PANEL_ORIGIN=\n",
  "release/smoke-test.sh": "#!/usr/bin/env bash\n",
  "release/fixtures/hello/deploy.json": "{}\n",
  "release/fixtures/hello/server.js": "\n",
};

/**
 * Bungkus isi (relatif terhadap shiplite/) jadi tar.gz lalu jalankan check-package.sh.
 * @param {Record<string, string | null>} changes null = hapus dari VALID_PACKAGE
 * @param {string[]} [extraTop] entri tambahan di samping shiplite/ (dibuat sebagai file)
 */
function checkPackage(changes, extraTop = []) {
  const stage = freshDir("check-stage");
  const files = { ...VALID_PACKAGE, ...changes };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(stage, "shiplite", rel)), { recursive: true });
    fs.writeFileSync(path.join(stage, "shiplite", rel), content);
  }
  for (const name of extraTop) fs.writeFileSync(path.join(stage, name), "x\n");
  const tarball = path.join(freshDir("check-out"), "shiplite.tar.gz");
  const tar = spawnSync("tar", ["-czf", tarball, "-C", stage, "shiplite", ...extraTop], { encoding: "utf8" });
  assert.equal(tar.status, 0, tar.stderr);
  const r = spawnSync("bash", [CHECK_PACKAGE, tarball], { encoding: "utf8", timeout: 20000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("check-package.sh", () => {
  it("paket lengkap lolos (.env.example dan folder test milik dependency boleh)", () => {
    const r = checkPackage({});
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /lolos pemeriksaan/);
  });

  it("gagal: file wajib hilang, .env, folder test milik kita, dependency dev panel, isi di luar shiplite/", () => {
    for (const [label, changes, extraTop, expected] of /** @type {Array<[string, Record<string, string | null>, string[], RegExp]>} */ ([
      ["COMMIT hilang", { COMMIT: null }, [], /wajib ada: shiplite\/COMMIT$/m],
      ["pelaksana pekerjaan hilang", { "engine/bin/shiplite-job": null }, [], /wajib ada: shiplite\/engine\/bin\/shiplite-job$/m],
      ["bundle panel hilang", { "panel/dist/index.js": null }, [], /wajib ada: shiplite\/panel\/dist\/index\.js$/m],
      ["key of the PostgreSQL repository missing", { "engine/lib/postgresql-repository.asc": null }, [], /wajib ada: shiplite\/engine\/lib\/postgresql-repository\.asc$/m],
      ["drop-in of PostgreSQL missing", { "engine/templates/postgresql-shiplite.conf": null }, [], /wajib ada: shiplite\/engine\/templates\/postgresql-shiplite\.conf$/m],
      ["key of the PHP repository missing", { "engine/lib/php-repository.asc": null }, [], /wajib ada: shiplite\/engine\/lib\/php-repository\.asc$/m],
      ["pustaka enkripsi hilang", { "engine/vendor/tweetnacl/nacl-fast.js": null }, [], /wajib ada: shiplite\/engine\/vendor\/tweetnacl\/nacl-fast\.js$/m],
      ["caller workflow missing", { "engine/templates/caller-workflow.yml": null }, [], /wajib ada: shiplite\/engine\/templates\/caller-workflow\.yml$/m],
      ["socket admin hilang", { "engine/systemd/shiplite-admin.socket": null }, [], /wajib ada: shiplite\/engine\/systemd\/shiplite-admin\.socket$/m],
      ["layanan admin hilang", { "engine/systemd/shiplite-admin@.service": null }, [], /wajib ada: shiplite\/engine\/systemd\/shiplite-admin@\.service$/m],
      ["unit tunnel hilang", { "engine/systemd/shiplite-tunnel.service": null }, [], /wajib ada: shiplite\/engine\/systemd\/shiplite-tunnel\.service$/m],
      ["drop-in Caddy hilang", { "engine/systemd/caddy-shiplite.conf": null }, [], /wajib ada: shiplite\/engine\/systemd\/caddy-shiplite\.conf$/m],
      ["skrip login SSH hilang", { "engine/setup/motd/60-shiplite-panel": null }, [], /wajib ada: shiplite\/engine\/setup\/motd\/60-shiplite-panel$/m],
      ["smoke-test hilang", { "release/smoke-test.sh": null }, [], /wajib ada: shiplite\/release\/smoke-test\.sh$/m],
      [
        "fixture smoke-test hilang",
        { "release/fixtures/hello/deploy.json": null, "release/fixtures/hello/server.js": null },
        [],
        /wajib ada: shiplite\/release\/fixtures$/m,
      ],
      [".env", { "panel/.env": "RAHASIA=1\n" }, [], /\.env tidak boleh ikut: shiplite\/panel\/\.env$/m],
      [".env.production", { "engine/.env.production": "X=1\n" }, [], /\.env tidak boleh ikut: shiplite\/engine\/\.env\.production$/m],
      ["engine/test", { "engine/test/cli.test.js": "\n" }, [], /folder test tidak boleh ikut: shiplite\/engine\/test$/m],
      ["panel/tests", { "panel/tests/a.test.ts": "\n" }, [], /folder test tidak boleh ikut: shiplite\/panel\/tests$/m],
      ["vitest", { "panel/node_modules/vitest/package.json": "{}\n" }, [], /dependency dev panel ikut: panel\/node_modules\/vitest$/m],
      ["@biomejs", { "panel/node_modules/@biomejs/biome/package.json": "{}\n" }, [], /dependency dev panel ikut: panel\/node_modules\/@biomejs$/m],
      ["GitHub connection", { "engine/github.json": "{}\n" }, [], /koneksi atau kunci tidak boleh ikut: shiplite\/engine\/github\.json$/m],
      ["GitHub App key", { "engine/setup/app.pem": "x\n" }, [], /koneksi atau kunci tidak boleh ikut: shiplite\/engine\/setup\/app\.pem$/m],
      [
        "GitHub API address in a unit",
        { "engine/systemd/shiplite-admin@.service": "[Service]\nEnvironment=SHIPLITE_GITHUB_API=http://127.0.0.1:1\n" },
        [],
        /SHIPLITE_GITHUB_API diatur di dalam paket/,
      ],
      ["di luar shiplite/", {}, ["lain.txt"], /di luar folder shiplite\/: lain\.txt$/m],
    ])) {
      const r = checkPackage(changes, extraTop);
      assert.equal(r.code, 1, `${label}: ${r.out}`);
      assert.match(r.err, expected, label);
    }
  });
});

describe("documentation: how to install", () => {
  const read = (/** @type {string} */ file) => fs.readFileSync(path.resolve(import.meta.dirname, "../..", file), "utf8");
  const README = read("docs/installation.md");

  it("the front page and the guide install this version, not an older one", () => {
    const version = read("VERSION").trim().replaceAll(".", "\\.");
    // `latest` is the last full release, far behind the release candidates.
    for (const file of ["README.md", "docs/installation.md", "engine/README.md"]) assert.doesNotMatch(read(file), /releases\/latest\/download/, file);
    for (const file of ["README.md", "docs/installation.md"]) {
      const text = read(file);
      assert.match(text, new RegExp(`releases/download/v${version}(-rc\\.\\d+)?/shiplite-install\\.sh`), file);
      assert.equal(new Set(text.match(/v\d+\.\d+\.\d+(-rc\.\d+)?/g)).size, 1, file);
    }
  });

  it("contoh opsi --user memakai perintah bootstrap (di server terpasang perintah default adalah install)", () => {
    const examples = README.split("\n").filter((l) => l.includes("sudo bash -s --") && l.includes("--user"));
    assert.ok(examples.length > 0, "contoh --user tidak ada");
    for (const line of examples) assert.match(line, /sudo bash -s -- (--version \S+ )?bootstrap --user /, line);
  });

  it("menu hanya dijanjikan untuk skrip yang dijalankan dari terminal, bukan curl … | sudo bash", () => {
    const paragraph = README.split("\n\n").find((p) => /\bmenu pilihan\b/i.test(p)) ?? "";
    assert.ok(!paragraph.includes("Dari terminal ia menampilkan menu pilihan"), paragraph);
    assert.match(paragraph.replace(/\s+/g, " "), /menu pilihan hanya muncul .*sudo bash shiplite-install\.sh/i, paragraph);
  });
});
