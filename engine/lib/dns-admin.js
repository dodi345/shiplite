// @ts-check
// Perintah admin DNS sebagai fungsi yang mengembalikan data, dipakai CLI dan agent. Pertanyaan dan teks terminal ada
// di cli.js. Token API tidak pernah masuk log atau pesan error.
import fs from "node:fs";
import tls from "node:tls";
import { CloudflareError, createCloudflare } from "./cloudflare.js";
import { appDomains, checkManualDomain, makeAllManual, spaceModes } from "./dns-modes.js";
import {
  ensureAppDns,
  findZone,
  isIpv4,
  missingCertificates,
  originName,
  planOriginMoves,
  pruneAppDns,
  readDnsConfig,
  setupHint,
  writeDnsConfig,
} from "./dns.js";
import { DeployError } from "./errors.js";
import { PANEL_NAME, readPanelState } from "./panel.js";
import { readActiveManifest } from "./registry.js";
import { domainClash } from "./space-domains.js";
import { appsHere, connectionSpace, inSpaceOf } from "./spaces.js";
import { must } from "./system.js";

/** @typedef {import("./dns.js").DnsContext} DnsContext */
/** @typedef {import("./dns.js").OriginMove} OriginMove */

/**
 * Zone yang dilihat token ini.
 * @param {DnsContext} ctx
 * @param {string} apiToken
 * @returns {Promise<{ name: string, status: string }[]>}
 * @throws {DeployError} token ditolak atau tidak melihat zone apa pun
 */
export async function testDnsToken(ctx, apiToken) {
  let zones;
  try {
    zones = await (ctx.cloudflare ?? createCloudflare)(apiToken).listZones();
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    const message = apiToken ? error.message.split(apiToken).join("<rahasia>") : error.message;
    throw new DeployError(`token tidak bisa dipakai: ${message}`);
  }
  if (zones.length === 0) throw new DeployError("token tidak bisa melihat zone apa pun (butuh izin Zone: Read untuk zone domain kamu)");
  return zones.map(({ name, status }) => ({ name, status }));
}

/** Masalah token dengan kalimat tetap: pesan dari Cloudflare tidak diteruskan. @param {CloudflareError} error */
function tokenProblem({ status }) {
  if (status === 0) return "Cloudflare tidak dapat dihubungi dari server ini. Coba lagi nanti.";
  if ([400, 401, 403].includes(status)) return "Token Cloudflare ditolak. Buat token baru, lalu perbarui sambungan ini.";
  return `Cloudflare menjawab dengan galat (kode ${status}). Coba lagi nanti.`;
}

/**
 * Tes token yang tersimpan. Hanya membaca daftar zona.
 * @param {DnsContext} ctx
 * @returns {Promise<{ ok: boolean, problem: string | null }>}
 */
export async function testStoredToken(ctx) {
  const failed = (/** @type {string} */ problem) => ({ ok: false, problem });
  let config;
  try {
    config = readDnsConfig(ctx.paths);
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    return failed("Pengaturan Cloudflare di server ini rusak. Hubungkan lagi Cloudflare.");
  }
  if (config === null) return failed("Cloudflare belum dihubungkan.");
  try {
    const zones = await (ctx.cloudflare ?? createCloudflare)(config.apiToken).listZones();
    if (zones.length === 0) return failed("Token Cloudflare tidak dapat melihat zona apa pun. Beri izin Zone Read untuk zona domain Anda.");
    return { ok: true, problem: null };
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    return failed(tokenProblem(error));
  }
}

/**
 * Hapus token dari server ini. Domain yang selama ini otomatis menjadi manual lebih dahulu, supaya tidak diatur
 * diam-diam saat token lain dipasang. Cloudflare tidak dihubungi, jadi semua record tetap.
 * @param {DnsContext} ctx
 * @returns {Promise<string[]>} domain yang tadinya otomatis
 */
export async function disconnectDns(ctx) {
  // Tanpa memeriksa isinya: pengaturan yang rusak juga harus dapat diputuskan.
  if (!fs.existsSync(ctx.paths.dnsConfig)) return [];
  const affected = await makeAllManual(ctx);
  fs.rmSync(ctx.paths.dnsConfig, { force: true });
  return affected;
}

/**
 * Simpan token + IP server ini. Tidak mengubah record; token diuji dulu lewat testDnsToken.
 * @param {DnsContext} ctx
 * @param {import("./dns.js").DnsConfig} config
 */
export async function saveDnsConfig(ctx, { apiToken, originIp }) {
  if (!apiToken) throw new DeployError("token wajib diisi");
  if (!isIpv4(originIp)) throw new DeployError("IP origin: bukan alamat IPv4");
  writeDnsConfig(ctx.paths, { apiToken, originIp });
}

/**
 * Terapkan DNS app yang sudah di-deploy (yang belum dilewati). Kegagalan satu app tidak menghentikan yang lain. Every app
 * with the token of its own space.
 * @param {DnsContext} ctx
 * @param {string[]} names
 * @returns {Promise<boolean>} false = ada app yang DNS-nya tidak bisa diterapkan
 */
export async function syncDns(ctx, names) {
  let ok = true;
  for (const name of names) {
    const manifest = readActiveManifest(ctx.paths, name);
    if (manifest === null) continue;
    try {
      // Panel: domain dari panel.json (deploy.json panel tanpa domain; situsnya _panel.caddy).
      const domains = name === PANEL_NAME ? [readPanelState(ctx.paths)?.domain ?? null].filter((d) => d !== null) : manifest.domains;
      if (domains.length === 0) {
        // App tanpa domain: tidak ada yang disinkronkan; prune dengan daftar kosong akan menghapus record-nya.
        ctx.sys.log(`[dns] ${name}: tanpa domain, dilewati`);
        continue;
      }
      const own = inSpaceOf(ctx, name);
      const applied = await ensureAppDns(own, name, domains);
      const pruned = applied && (await pruneAppDns(own, name, domains));
      if (!pruned) ok = false;
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
      ctx.sys.log(`✗ ${name}: ${error.message}`);
      ok = false;
    }
  }
  return ok;
}

/**
 * Rencana cutover, hanya membaca. notHere: app pemilik record di zone yang dipindah tapi belum di-deploy di sini.
 * missingCertificates: domain app di sini (di zone itu) yang belum punya sertifikat. Domain manual tidak dihitung.
 * Only apps of the space whose connections ctx.paths has.
 * @param {DnsContext} ctx
 * @returns {Promise<{ moves: OriginMove[], notHere: string[], missingCertificates: string[] }>}
 */
export async function originPlan(ctx) {
  const moves = await planOriginMoves(ctx);
  if (moves.length === 0) return { moves, notHere: [], missingCertificates: [] };
  const here = appsHere(ctx.paths).filter((n) => readActiveManifest(ctx.paths, n) !== null);
  const notHere = [...new Set(moves.flatMap((m) => m.apps))].filter((a) => !here.includes(a));
  const zones = moves.map((m) => ({ id: m.zoneId, name: m.zone, status: "active" }));
  const modes = spaceModes(ctx);
  const domains = here
    .flatMap((n) => readActiveManifest(ctx.paths, n)?.domains ?? [])
    .filter((d) => modes[d] !== "manual" && findZone(zones, d) !== null);
  return { moves, notHere, missingCertificates: missingCertificates(ctx.paths, domains) };
}

/**
 * Arahkan origin zone di `moves` ke IP server ini, lalu reload Caddy. Pemeriksaan dan konfirmasi ada di pemanggil.
 * @param {DnsContext} ctx
 * @param {OriginMove[]} moves
 */
export async function moveOrigins(ctx, moves) {
  const config = readDnsConfig(ctx.paths);
  if (config === null) throw new DeployError(`DNS otomatis belum diatur: ${setupHint(ctx.paths)}`);
  const cf = (ctx.cloudflare ?? createCloudflare)(config.apiToken);
  for (const m of moves) {
    // Hanya isi: penanda origin (baru atau lama) dipertahankan, supaya engine lama tetap mengenalinya.
    await cf.updateRecord(m.zoneId, m.recordId, { content: m.to });
    ctx.sys.log(`✓ ${originName(m.zone)} → ${m.to}`);
  }
  must(ctx.sys.run, "systemctl", ["reload", "caddy"]);
}

// ---- Pemeriksaan satu domain -----------------------------------------------------------------

/** Dengan deteksi IP (10 detik) seluruh pemeriksaan tetap di bawah 15 detik. */
const CHECK_DNS_MS = 4000;
const CHECK_TLS_MS = 5000;

/** @typedef {{ port?: number, ca?: string, timeoutMs?: number }} CaddyTls Caddy di server ini (diganti di test) */

/**
 * Apakah Caddy di server ini menjawab sambungan TLS untuk domain itu dengan sertifikat yang sah: penerbit dipercaya,
 * masih berlaku, dan namanya cocok. Berkas sertifikat saja tidak membuktikan bahwa Caddy memakainya.
 * @param {string} domain
 * @param {CaddyTls} [caddy]
 * @returns {Promise<"ok" | "waiting">}
 */
function certificateState(domain, { port = 443, ca, timeoutMs = CHECK_TLS_MS } = {}) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: "127.0.0.1", port, ca, servername: domain, rejectUnauthorized: true });
    /** @param {"ok" | "waiting"} state */
    const done = (state) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    };
    const timer = setTimeout(done, timeoutMs, "waiting");
    socket.once("secureConnect", () => done("ok"));
    socket.on("error", () => done("waiting"));
  });
}

/**
 * Catatan DNS dan sertifikat satu domain. Hanya domain app yang aktif, domain panel, dan domain bermode manual: panel
 * menyimpan mode app baru sebelum deployment pertamanya.
 * @param {import("./dns-modes.js").CheckContext & { caddyTls?: CaddyTls }} ctx
 * @param {string} domain
 */
export async function checkAppDomain(ctx, domain) {
  // A domain of another space gets the same answer as one that is not used at all.
  const { paths } = ctx;
  const isOwnManual = () => spaceModes(ctx, { own: true })[domain] === "manual" && domainClash(paths, null, domain) === null;
  const known = appDomains(paths).includes(domain) || isOwnManual();
  if (!known) {
    throw new DeployError("domain ini tidak dipakai aplikasi yang aktif di server ini, dan tidak bermode manual");
  }
  const [records, certificate] = await Promise.all([
    checkManualDomain({ ...ctx, dnsTimeoutMs: ctx.dnsTimeoutMs ?? CHECK_DNS_MS }, domain),
    certificateState(domain, ctx.caddyTls),
  ]);
  return { ...records, certificate };
}
