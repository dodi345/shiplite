#!/usr/bin/env node
// Pemeriksa isi publik: memastikan repo tidak memuat nilai pribadi sebelum dipublikasikan.
// Pemakaian: node release/check-public.mjs [akar]   → exit 0 bersih, exit 1 dengan daftar "file:baris: alasan".
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Folder yang dilewati (artefak build, riwayat git, catatan kerja lokal yang tidak pernah di-commit). */
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage", "release-out", ".superpowers"]);
/** Pemeriksa ini sendiri memuat pola terlarang sebagai data uji/aturan. */
const SELF_FILES = new Set(["release/check-public.mjs", "release/check-public.test.mjs"]);

/**
 * Allowlist eksplisit per file + string: teks yang berbentuk IPv4 tetapi bukan alamat server,
 * atau IP publik yang dipakai secara fungsional.
 */
const ALLOWED_IP_STRINGS = {
  // OID X25519 (RFC 8410) pada awalan DER PKCS#8, bukan IP.
  "engine/lib/backup-crypto.js": ["1.3.101.110"],
  // 1.1.1.1 = resolver/trace Cloudflare: dipakai untuk membaca IP publik server lewat cdn-cgi/trace.
  "engine/lib/cloudflare.js": ["1.1.1.1"],
  "engine/test/cloudflare.test.js": ["1.1.1.1"],
  // Resolver publik Cloudflare dan Google: ditanya apakah domain manual sudah mengarah ke server.
  "engine/lib/dns-modes.js": ["1.1.1.1", "8.8.8.8"],
  // Version of the jshttp/mime-db package in a lock file, not an address.
  "release/e2e/repos/laravel/composer.lock": ["1.54.0.1"],
  "release/e2e/repos/laravel-10/composer.lock": ["1.54.0.1"],
  "release/e2e/repos/laravel-12/composer.lock": ["1.54.0.1"],
};

const CADDYFILE = "engine/caddy/Caddyfile";

/** @param {string} ip @returns {number} */
function ipToInt(ip) {
  return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

/** @param {string} cidr @returns {[number, number]} awal dan akhir rentang */
function cidrRange(cidr) {
  const [base, bits] = cidr.split("/");
  const size = 2 ** (32 - Number(bits));
  const start = Math.floor(ipToInt(base) / size) * size;
  return [start, start + size - 1];
}

/** Rentang IPv4 Cloudflare dibaca dari Caddyfile di akar yang diperiksa (tidak disalin ke sini). */
function cloudflareRanges(root) {
  const file = path.join(root, CADDYFILE);
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  return [...text.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2})\b/g)].map((m) => cidrRange(m[1]));
}

const SAFE_CIDRS = ["127.0.0.0/8", "0.0.0.0/32", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24"].map(cidrRange);

/** @param {string} root @returns {string[]} */
function listFiles(root) {
  /** @type {string[]} */
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        out.push(path.join(dir, entry.name));
      }
    }
  };
  walk(root);
  return out.sort();
}

/** @param {string} line @param {[number, number][]} extra @param {string[]} allowed @returns {string[]} IP publik pada baris */
function publicIps(line, extra, allowed) {
  const found = [];
  for (const m of line.matchAll(/(?<!\d|\d\.)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/g)) {
    const octets = m.slice(1).map(Number);
    if (octets.some((o) => o > 255)) continue;
    const ip = m[0];
    if (allowed.includes(ip)) continue;
    const n = ipToInt(ip);
    if ([...SAFE_CIDRS, ...extra].some(([a, b]) => n >= a && n <= b)) continue;
    found.push(ip);
  }
  return found;
}

/** @param {string} root @returns {string[]} daftar "file:baris: alasan" */
export function checkPublic(root) {
  const extra = cloudflareRanges(root);
  /** @type {string[]} */
  const problems = [];
  for (const file of listFiles(root)) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (SELF_FILES.has(rel)) continue;
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) continue; // biner
    const allowed = ALLOWED_IP_STRINGS[rel] ?? [];
    buf
      .toString("utf8")
      .split("\n")
      .forEach((line, i) => {
        const at = `${rel}:${i + 1}`;
        if (/stackfolio/i.test(line)) problems.push(`${at}: memuat 'stackfolio'`);
        if (/dodi345(?!\/shiplite\b)/i.test(line)) problems.push(`${at}: memuat 'dodi345' (hanya 'dodi345/shiplite' yang boleh)`);
        for (const ip of publicIps(line, extra, allowed)) problems.push(`${at}: IPv4 publik ${ip}`);
      });
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const problems = checkPublic(root);
  if (problems.length > 0) {
    console.log(problems.join("\n"));
    console.error(`check-public: ${problems.length} temuan`);
    process.exit(1);
  }
  console.log("check-public: bersih");
}
