import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const script = path.join(here, "check-public.mjs");
const temps = [];

/** Buat folder sementara berisi file-file (path relatif → isi), lalu jalankan checker di situ. */
function run(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-public-"));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

const CADDYFILE = "trusted_proxies static 173.245.48.0/20 2400:cb00::/32\n";

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

describe("check-public", () => {
  it("lolos untuk folder bersih", () => {
    const r = run({ "a.md": "halo example.com\n" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });

  it("menolak 'stackfolio' (tanpa membedakan huruf besar-kecil), melaporkan file:baris", () => {
    const r = run({ "docs/a.md": "baris satu\nbaris dua Stackfolio.web.id\n" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /docs[\\/]a\.md:2: /);
  });

  it("menolak 'dodi345' kecuali 'dodi345/shiplite'", () => {
    assert.equal(run({ "a.md": "github.com/dodi345/shiplite\n" }).status, 0);
    assert.equal(run({ "a.md": "github.com/dodi345/server-panel\n" }).status, 1);
    assert.equal(run({ "a.md": "oleh dodi345\n" }).status, 1);
  });

  it("menolak IPv4 publik; menerima rentang dokumentasi, loopback, privat, dan rentang Caddyfile", () => {
    assert.equal(run({ "a.js": 'const ip = "8.8.8.8";\n' }).status, 1);
    assert.equal(run({ "a.js": 'const ip = "173.245.48.5";\n' }).status, 1, "tanpa Caddyfile, rentang CF tidak dikenal");
    for (const ok of ["192.0.2.7", "198.51.100.7", "203.0.113.7", "127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1"]) {
      assert.equal(run({ "a.js": `const ip = "${ok}";\n` }).status, 0, ok);
    }
    assert.equal(run({ "a.js": 'const ip = "172.32.0.1";\n' }).status, 1);
    assert.equal(run({ "a.js": 'const ip = "172.64.1.1";\n' }).status, 1);
    assert.equal(run({ "engine/caddy/Caddyfile": CADDYFILE, "a.js": 'const ip = "173.245.48.5";\n' }).status, 0);
    assert.equal(run({ "engine/caddy/Caddyfile": CADDYFILE, "a.js": 'const ip = "173.245.64.5";\n' }).status, 1);
  });

  it("menandai IP publik di akhir kalimat (diikuti titik) tetapi bukan angka bertitik yang lebih panjang", () => {
    assert.equal(run({ "a.md": "IP server adalah 8.8.8.8.\n" }).status, 1);
    assert.equal(run({ "a.md": "Hubungi (4.4.4.4), lalu 9.9.9.9.\n" }).status, 1);
    assert.equal(run({ "a.md": "versi 1.2.3.4.5 dan v12.34.56.789\n" }).status, 0);
    assert.equal(run({ "a.md": "IP dokumentasi 203.0.113.7.\n" }).status, 0);
  });

  it("tidak menganggap OID atau versi seperti 1.3.101.110 di backup-crypto.js sebagai IP", () => {
    const oid = "// OID 1.3.101.110\n";
    assert.equal(run({ "engine/lib/backup-crypto.js": oid }).status, 0);
    assert.equal(run({ "engine/lib/other.js": oid }).status, 1, "allowlist hanya per file+string");
    assert.equal(run({ "engine/lib/backup-crypto.js": "// 1.3.101.111\n" }).status, 1);
  });

  it("allowlist 1.1.1.1 hanya di cloudflare.js dan cloudflare.test.js; angka bukan-IP tidak dihitung", () => {
    const line = "https://1.1.1.1/cdn-cgi/trace\n";
    assert.equal(run({ "engine/lib/cloudflare.js": line }).status, 0);
    assert.equal(run({ "engine/test/cloudflare.test.js": line }).status, 0);
    assert.equal(run({ "engine/lib/x.js": line }).status, 1);
    assert.equal(run({ "a.js": "999.1.1.1 dan v12.34.56.789\n" }).status, 0);
  });

  it("melewati .git, node_modules, dist, coverage, release-out, .superpowers; file biner diabaikan", () => {
    const bad = "stackfolio\n";
    const files = {};
    for (const dir of [".git", "node_modules/x", "dist", "coverage", "release-out", ".superpowers"]) files[`${dir}/a.txt`] = bad;
    assert.equal(run(files).status, 0);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-public-"));
    temps.push(root);
    fs.writeFileSync(path.join(root, "x.bin"), Buffer.from([0, 1, 2, ...Buffer.from("stackfolio")]));
    assert.equal(spawnSync(process.execPath, [script, root], { encoding: "utf8" }).status, 0);
  });

  it("repo ini sendiri bersih", () => {
    const r = spawnSync(process.execPath, [script, repoRoot], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
});
