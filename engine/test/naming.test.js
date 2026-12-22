// @ts-check
// Ganti nama ke Shiplite: nama lama tidak boleh tersisa, kecuali format data yang dibekukan (backup
// terenkripsi dan penanda record DNS yang sudah ada di Cloudflare). File unit systemd menulis lokasi
// sebagai teks biasa, jadi dicocokkan di sini dengan platformPaths().
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { platformPaths } from "../lib/system.js";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const ENGINE = path.join(REPO, "engine");
const OLD_NAME = /server-platform/i;
/** Folder yang diperiksa (relatif ke root repo); yang belum ada dilewati. */
const SCANNED = ["engine", "panel", "release", ".github"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "coverage"]);
/** File biner (mis. fixture backup terenkripsi) tidak dibaca sebagai teks. */
const BINARY_EXTENSIONS = new Set([".spb", ".db", ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".woff", ".woff2", ".gz", ".tgz", ".zip"]);
const SELF = path.relative(REPO, import.meta.filename);

/**
 * Satu-satunya tempat nama lama boleh muncul: file + isi baris persis (tanpa spasi di tepi).
 * Setiap pengecualian harus masih ada; kalau hilang, nilai beku berubah atau daftar ini basi.
 */
const ALLOWED = [
  // Info HKDF format backup v1: backup lama di R2 harus tetap bisa dibuka (test/backup.test.js, fixture emas).
  { file: "engine/lib/backup-crypto.js", line: 'const INFO = Buffer.from("server-platform backup v1");' },
  // Penanda record DNS sebelum ganti nama: tetap dikenali sebagai milik sendiri.
  { file: "engine/lib/dns.js", line: 'export const LEGACY_ORIGIN_COMMENT = "server-platform: origin";' },
  { file: "engine/lib/dns.js", line: 'export const LEGACY_APP_COMMENT_PREFIX = "server-platform: app ";' },
  // Test yang mengunci nilai penanda lama.
  { file: "engine/test/dns.test.js", line: 'assert.equal(LEGACY_ORIGIN_COMMENT, "server-platform: origin");' },
  { file: "engine/test/dns.test.js", line: 'assert.equal(LEGACY_APP_COMMENT_PREFIX, "server-platform: app ");' },
];

/**
 * Semua file di bawah `dir` (relatif ke root repo, pemisah "/").
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(dir) {
  const full = path.join(REPO, dir);
  if (!fs.existsSync(full)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) out.push(...filesUnder(rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

describe("nama Shiplite", () => {
  it("tidak ada 'server-platform' di engine/, panel/, release/, .github/ kecuali format beku", () => {
    /** @type {string[]} */
    const found = [];
    /** @type {Set<number>} */
    const used = new Set();
    for (const file of SCANNED.flatMap(filesUnder)) {
      if (file === SELF) continue;
      if (OLD_NAME.test(file)) found.push(`${file} (nama file)`);
      if (BINARY_EXTENSIONS.has(path.extname(file))) continue;
      const content = fs.readFileSync(path.join(REPO, file));
      if (content.includes(0)) continue;
      content
        .toString("utf8")
        .split("\n")
        .forEach((text, index) => {
          if (!OLD_NAME.test(text)) return;
          const allowed = ALLOWED.findIndex((a) => a.file === file && a.line === text.trim());
          if (allowed === -1) found.push(`${file}:${index + 1}: ${text.trim()}`);
          else used.add(allowed);
        });
    }
    assert.deepEqual(found, []);
    assert.deepEqual(
      ALLOWED.filter((_, index) => !used.has(index)),
      [],
      "pengecualian tidak ditemukan lagi: nilai beku berubah, atau hapus dari daftar",
    );
  });

  it("file unit systemd dan default panel memakai lokasi yang sama dengan platformPaths()", () => {
    const paths = platformPaths();
    const bin = path.dirname(paths.deployBin);
    /** @param {string} name */
    const lines = (name) => fs.readFileSync(path.join(ENGINE, "systemd", name), "utf8").split("\n");
    assert.deepEqual(fs.readdirSync(path.join(ENGINE, "systemd")).sort(), [
      "app-worker@.service",
      "app@.service",
      "caddy-shiplite.conf",
      "shiplite-agent.socket",
      "shiplite-agent@.service",
      "shiplite-backup.service",
      "shiplite-backup.timer",
      "shiplite-tunnel.service",
    ]);
    assert.ok(lines("shiplite-agent.socket").includes(`ListenStream=${paths.agentSocket}`));
    assert.ok(lines("shiplite-agent@.service").includes(`ExecStart=${bin}/shiplite-agent`));
    assert.ok(lines("shiplite-agent@.service").includes("SyslogIdentifier=shiplite-agent"));
    assert.ok(lines("shiplite-backup.service").includes(`ExecStart=${bin}/shiplite backup-run`));
    assert.ok(lines("shiplite-backup.service").includes("SyslogIdentifier=shiplite-backup"));
    const panelConfig = fs.readFileSync(path.join(REPO, "panel", "src", "config.ts"), "utf8");
    assert.ok(panelConfig.includes(`AGENT_SOCKET: z.string().trim().min(1).default("${paths.agentSocket}")`), "AGENT_SOCKET panel");
  });
});
