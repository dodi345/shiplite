// @ts-check
// Panel Shiplite: status pintu masuk dan pemasangan dari bundle paket rilis (tanpa GitHub, tanpa build di server).
// /etc/shiplite/panel.json adalah sumber kebenaran pintu panel (IP, pintu IP buka/tutup, domain, Access). Dari situ
// diturunkan tiga hal, hanya oleh file ini: situs Caddy sites/_panel.caddy (pintu domain dan pintu IP, masing-masing
// menimpa header X-Shiplite-Entry), default_sni di global.d/panel.caddy, dan doors.json yang dibaca panel.
import fs from "node:fs";
import path from "node:path";
import { detectPublicIp } from "./cloudflare.js";
import { DeployError, deploy, SHA_RE } from "./deploy.js";
import { ensureAppDns, isIpv4, pruneAppDns, readDnsConfig } from "./dns.js";
import { setEnvValue, unsetEnvValue } from "./envfile.js";
import { withoutAppKey } from "./keys.js";
import { DOMAIN_RE } from "./manifest.js";
import { appPaths, createAppAccount, isRegistered } from "./registry.js";
import { must } from "./system.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {{ teamDomain: string, aud: string }} PanelAccess */
/**
 * @typedef {object} PanelState
 * @property {string | null} ip IPv4 publik server (null = tidak diketahui)
 * @property {boolean} ipOpen pintu IP terbuka (juga syarat terowongan SSH: request tanpa header dianggap pintu IP)
 * @property {string | null} domain domain panel (pintu domain)
 * @property {PanelAccess | null} access Cloudflare Access di pintu domain
 * @property {"acme" | "internal"} ipTls sertifikat pintu IP: Let's Encrypt shortlived, atau CA lokal Caddy (uji CI)
 */
/**
 * @typedef {object} PanelContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {() => Promise<string>} [detectIp] deteksi IP publik (diganti di test)
 * @property {(apiToken: string) => import("./cloudflare.js").CloudflareClient} [cloudflare] klien Cloudflare (diganti di test)
 * @property {typeof fetch} [fetch] untuk detectPublicIp (diganti di test)
 * @property {Record<string, string | undefined>} [env] default process.env (SHIPLITE_PANEL_IP_TLS)
 */

export const PANEL_NAME = "panel";
const PANEL_PORT = 4600;
const STATE_VERSION = 2;
const SITE_HEADER = "# Shiplite: pintu masuk panel, dibuat otomatis oleh `shiplite panel-deploy`. Jangan diedit manual.";
const HINT_INSTALL = "sudo shiplite panel-deploy";
const LOCKED = "! Panel tidak bisa dibuka sampai: sudo shiplite panel-ip on";
const TUNNEL =
  "! IP publik tidak diketahui: panel hanya bisa dibuka lewat terowongan SSH (ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600)";
/** Variabel .env panel dari Shiplite 0.1 (pintu sekarang dari doors.json). */
const LEGACY_ENV = ["PANEL_ORIGIN", "CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "PANEL_INSECURE_DEV"];
/** AUD baru (terminal dan aksi agent): Cloudflare memberi 64 heksa. */
export const AUD_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** @param {unknown} error */
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/**
 * @param {string} file
 * @returns {string | null} null = tidak ada
 */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * @param {string} file
 * @param {string | null} content null = hapus
 */
function writeOrRemove(file, content) {
  if (content === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/**
 * Tulis file secara atomik (tmp + rename). Mode dan pemilik sudah benar sebelum rename, jadi pembacanya tidak pernah
 * melihat file yang tidak boleh dibacanya.
 * @param {System} sys
 * @param {string} file
 * @param {string} content
 * @param {number} mode
 * @param {string | null} [owner] mis. "root:app-panel" (null = pemilik proses, root)
 */
function writeAtomic(sys, file, content, mode, owner = null) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.chmodSync(tmp, mode);
    if (owner !== null) must(sys.run, "chown", [owner, tmp]);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Nilai satu variabel di teks .env (seperti systemd: baris terakhir menang, kutip luar dibuang); "" = tidak ada.
 * @param {string} text
 * @param {string} key
 */
function envValue(text, key) {
  let value = "";
  for (const line of text.split("\n")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.replace(/\r$/, ""));
    if (match?.[1] === key) value = (match[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return value;
}

/**
 * Team domain Cloudflare Access. Aturannya sama persis dengan panel (panel/src/doors.ts normalizeTeamDomain).
 * @param {string} text mis. "tim", "tim.cloudflareaccess.com", "https://tim.cloudflareaccess.com/"
 * @returns {string} mis. "tim.cloudflareaccess.com"
 */
export function normalizeTeamDomain(text) {
  if (typeof text !== "string") throw new DeployError("team domain Access tidak valid");
  const team = text
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const host = team.includes(".") ? team : `${team}.cloudflareaccess.com`;
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(host)) throw new DeployError("team domain Access tidak valid");
  return host.toLowerCase();
}

/**
 * AUD yang tersimpan (termasuk dari .env Shiplite 0.1, yang tidak dibatasi): teks satu baris tanpa spasi.
 * @param {unknown} aud
 * @returns {aud is string}
 */
const isStoredAud = (aud) => typeof aud === "string" && aud.length > 0 && aud.length <= 256 && !/[\s\0-\x1f\x7f]/.test(aud);

/**
 * Access baru dari terminal atau panel.
 * @param {string} team
 * @param {string} aud
 * @returns {PanelAccess}
 */
function newAccess(team, aud) {
  const teamDomain = normalizeTeamDomain(team);
  const clean = typeof aud === "string" ? aud.trim() : "";
  if (!AUD_RE.test(clean)) throw new DeployError("AUD Access tidak valid (huruf, angka, - atau _, 8–128 karakter)");
  return { teamDomain, aud: clean };
}

/**
 * Status yang valid (hanya kunci yang dikenal, urutan tetap), atau null. IP dan domain ikut ditulis ke config Caddy,
 * jadi formatnya selalu dicek di sini.
 * @param {any} raw
 * @returns {PanelState | null}
 */
function validState(raw) {
  if (raw === null || typeof raw !== "object") return null;
  const { ip, ipOpen, domain, access, ipTls } = raw;
  if (!(ip === null || (typeof ip === "string" && isIpv4(ip)))) return null;
  if (typeof ipOpen !== "boolean") return null;
  if (!(domain === null || (typeof domain === "string" && DOMAIN_RE.test(domain)))) return null;
  if (ipTls !== "acme" && ipTls !== "internal") return null;
  /** @type {PanelAccess | null} */
  let cleanAccess = null;
  if (access !== null) {
    if (typeof access !== "object" || access === null || domain === null) return null;
    if (typeof access.teamDomain !== "string" || !isStoredAud(access.aud)) return null;
    try {
      if (normalizeTeamDomain(access.teamDomain) !== access.teamDomain) return null;
    } catch {
      return null;
    }
    cleanAccess = { teamDomain: access.teamDomain, aud: access.aud };
  }
  return { ip, ipOpen, domain, access: cleanAccess, ipTls };
}

/**
 * Access dari .env panel Shiplite 0.1 (CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD, keduanya harus ada).
 * @param {PlatformPaths} paths
 * @returns {PanelAccess | null}
 */
function legacyAccess(paths) {
  const text = readOrNull(appPaths(paths, PANEL_NAME).env) ?? "";
  const team = envValue(text, "CF_ACCESS_TEAM_DOMAIN");
  const aud = envValue(text, "CF_ACCESS_AUD");
  if (team === "" || aud === "") return null;
  let teamDomain;
  try {
    teamDomain = normalizeTeamDomain(team);
  } catch {
    throw new DeployError(`CF_ACCESS_TEAM_DOMAIN di .env panel: team domain Access tidak valid (perbaiki: sudo shiplite env ${PANEL_NAME})`);
  }
  if (!isStoredAud(aud)) throw new DeployError(`CF_ACCESS_AUD di .env panel tidak valid (perbaiki: sudo shiplite env ${PANEL_NAME})`);
  return { teamDomain, aud };
}

/**
 * Status pintu panel. Format lama Shiplite 0.1 ({"domain": d}) dibaca sebagai domain + Access dari .env panel dengan
 * pintu IP tertutup (seperti sebelumnya); file baru ditulis oleh applyPanel.
 * @param {PlatformPaths} paths
 * @returns {PanelState | null} null = panel belum pernah dipasang
 * @throws {DeployError} kalau file rusak
 */
export function readPanelState(paths) {
  const text = readOrNull(paths.panelConfig);
  if (text === null) return null;
  /** @type {any} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.version === STATE_VERSION) {
      const state = validState(raw);
      if (state !== null) return state;
    } else if (!("version" in raw) && typeof raw.domain === "string" && DOMAIN_RE.test(raw.domain)) {
      return { ip: null, ipOpen: false, domain: raw.domain, access: legacyAccess(paths), ipTls: "acme" };
    }
  }
  throw new DeployError(`${paths.panelConfig} rusak; perbaiki isinya, atau hapus lalu pasang ulang: ${HINT_INSTALL}`);
}

/**
 * Domain panel untuk daftar app (CLI list, agent list → monitor sertifikat). Manifest aktif panel selalu tanpa domain;
 * domainnya ada di panel.json, seperti yang dipakai dns-sync. panel.json rusak tidak menggagalkan daftar app: [].
 * @param {PlatformPaths} paths
 * @returns {string[]}
 */
export function panelDomains(paths) {
  try {
    const domain = readPanelState(paths)?.domain ?? null;
    return domain === null ? [] : [domain];
  } catch (error) {
    if (error instanceof DeployError) return [];
    throw error;
  }
}

/**
 * Situs Caddy pintu masuk panel. Setiap pintu menimpa header X-Shiplite-Entry, jadi pengunjung tidak bisa
 * memalsukannya; panel menentukan pintu dari header itu, bukan dari Host.
 * @param {PanelState} state
 * @param {number} [port]
 * @returns {string | null} null = tidak ada pintu (file dihapus)
 */
export function renderPanelSite(state, port = PANEL_PORT) {
  if (state.domain !== null && !DOMAIN_RE.test(state.domain)) throw new DeployError(`domain panel tidak valid: ${state.domain}`);
  if (state.ip !== null && !isIpv4(state.ip)) throw new DeployError("IP panel bukan IPv4");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DeployError(`port panel tidak valid: ${port}`);
  // Body permintaan dibatasi 64 KB (body sah terbesar ~8 KB): satu POST raksasa tanpa login tidak bisa menghabiskan RAM panel.
  const proxy = (/** @type {string} */ entry) => [
    "\trequest_body {",
    "\t\tmax_size 64KB",
    "\t}",
    `\treverse_proxy 127.0.0.1:${port} {`,
    "\t\theader_up X-Real-IP {client_ip}",
    `\t\theader_up X-Shiplite-Entry ${entry}`,
    "\t}",
  ];
  /** @type {string[]} */
  const blocks = [];
  if (state.domain !== null) {
    blocks.push([`${state.domain} {`, "\tencode zstd gzip", "\theader -Server", ...proxy("domain"), "}"].join("\n"));
  }
  if (state.ipOpen && state.ip !== null) {
    // Let's Encrypt menerbitkan sertifikat IP hanya lewat profil shortlived (6 hari, diperpanjang Caddy otomatis).
    const tls =
      state.ipTls === "internal"
        ? ["\ttls internal"]
        : ["\ttls {", "\t\tissuer acme {", "\t\t\tprofile shortlived", "\t\t}", "\t}"];
    blocks.push([`https://${state.ip} {`, ...tls, "\tencode zstd gzip", "\theader -Server", ...proxy("ip"), "}"].join("\n"));
  }
  if (blocks.length === 0) return null;
  return `${SITE_HEADER}\n${blocks.join("\n\n")}\n`;
}

/**
 * Opsi global Caddy untuk pintu IP: klien tidak mengirim SNI saat membuka alamat IP, jadi Caddy perlu default_sni
 * untuk memilih sertifikat IP.
 * @param {PanelState} state
 * @returns {string | null} null = file dihapus
 */
export function renderPanelGlobal(state) {
  if (!state.ipOpen || state.ip === null) return null;
  if (!isIpv4(state.ip)) throw new DeployError("IP panel bukan IPv4");
  return `default_sni ${state.ip}\n`;
}

/**
 * doors.json yang dibaca panel (PANEL_DOORS_FILE).
 * @param {PlatformPaths} paths
 */
export function panelDoorsFile(paths) {
  return path.join(appPaths(paths, PANEL_NAME).shared, "doors.json");
}

/**
 * Status pintu untuk halaman Pintu masuk (aksi agent panel-doors). Tidak memuat rahasia (AUD bukan rahasia).
 * @param {PlatformPaths} paths
 * @param {PanelState | null} state null = panel belum dipasang (semua pintu tertutup)
 * @returns {{ ip: string | null, ipOpen: boolean, domain: string | null, access: PanelAccess | null, dnsAuto: boolean }}
 */
export function panelDoorsView(paths, state) {
  let dnsAuto = false;
  try {
    dnsAuto = readDnsConfig(paths) !== null;
  } catch {
    dnsAuto = false; // dns.json rusak: memasang domain akan gagal dengan pesan dari dns-setup
  }
  if (state === null) return { ip: null, ipOpen: false, domain: null, access: null, dnsAuto };
  return { ip: state.ip, ipOpen: state.ipOpen, domain: state.domain, access: state.access, dnsAuto };
}

/**
 * Tulis situs panel dan default_sni, hapus situs panel lama (sites/panel.caddy dari deploy.json Shiplite 0.1), lalu
 * validasi seluruh config Caddy. Ditolak = ketiga file dikembalikan persis seperti semula.
 * @param {PanelContext} ctx
 * @param {PanelState} state
 */
function applyPanelCaddy(ctx, state) {
  const { paths, sys } = ctx;
  /** @type {[string, string | null][]} */
  const wanted = [
    [paths.panelSite, renderPanelSite(state)],
    [paths.panelGlobal, renderPanelGlobal(state)],
    [appPaths(paths, PANEL_NAME).site, null],
  ];
  /** @type {[string, string | null][]} */
  const before = wanted.map(([file]) => [file, readOrNull(file)]);
  try {
    for (const [file, content] of wanted) writeOrRemove(file, content);
    must(sys.run, "caddy", ["validate", "--config", paths.caddyfile, "--adapter", "caddyfile"]);
  } catch (error) {
    for (const [file, content] of before) {
      try {
        writeOrRemove(file, content);
      } catch (restoreError) {
        sys.log(`! ${file} tidak bisa dikembalikan: ${messageOf(restoreError)}`);
      }
    }
    throw new DeployError(`config Caddy panel ditolak; file Caddy dikembalikan seperti semula:\n${messageOf(error)}`);
  }
  must(sys.run, "systemctl", ["reload", "caddy"]);
}

/**
 * Terapkan status pintu, berurutan: DNS domain (bentrok = ditolak sebelum menulis apa pun), Caddy, doors.json,
 * panel.json, lalu record DNS domain lama dibersihkan kalau domain berubah.
 * Cloudflare hanya dihubungi kalau domain berubah (atau `ensureDns`, dipakai panel-deploy untuk menyelaraskan DNS
 * setiap kali): aksi pintu lain, termasuk `panel-ip on` darurat, tidak boleh gagal karena DNS domain sedang bermasalah.
 * @param {PanelContext} ctx
 * @param {PanelState} next
 * @param {{ ensureDns?: boolean }} [opts] ensureDns: periksa/terapkan DNS domain walau domainnya tidak berubah
 * @returns {Promise<void>}
 */
export async function applyPanel(ctx, next, opts = {}) {
  const { paths, sys } = ctx;
  if (next.access !== null && next.domain === null) throw new DeployError("Access butuh domain panel");
  const state = validState(next);
  if (state === null) throw new DeployError("status pintu panel tidak valid");
  /** @type {string | null | undefined} undefined = tidak terbaca (bersihkan saja; prune hanya menghapus yang tidak dipakai) */
  let previousDomain;
  try {
    previousDomain = readPanelState(paths)?.domain ?? null;
  } catch {
    previousDomain = undefined;
  }

  const domainChanged = previousDomain !== state.domain;
  if (state.domain !== null && (domainChanged || opts.ensureDns === true)) await ensureAppDns(ctx, PANEL_NAME, [state.domain]);
  applyPanelCaddy(ctx, state);
  const { ip, ipOpen, domain, access } = state;
  writeAtomic(sys, panelDoorsFile(paths), `${JSON.stringify({ ip, ipOpen, domain, access }, null, 2)}\n`, 0o640, `root:${appPaths(paths, PANEL_NAME).user}`);
  fs.mkdirSync(path.dirname(paths.panelConfig), { recursive: true, mode: 0o700 });
  writeAtomic(sys, paths.panelConfig, `${JSON.stringify({ version: STATE_VERSION, ...state }, null, 2)}\n`, 0o600);
  if (domainChanged) await pruneAppDns(ctx, PANEL_NAME, state.domain === null ? [] : [state.domain]);
}

/**
 * @param {PanelContext} ctx
 * @returns {Promise<string>} IPv4 publik
 */
async function detectIp(ctx) {
  const ip = ctx.detectIp ? await ctx.detectIp() : await detectPublicIp(ctx.fetch);
  if (typeof ip !== "string" || !isIpv4(ip)) throw new Error("hasil deteksi bukan IPv4");
  return ip;
}

/**
 * Template deploy.json dari bundle + isi paket yang harus ada.
 * @param {PlatformPaths} paths
 * @returns {{ template: Record<string, unknown>, entries: string[] }}
 */
function readBundle(paths) {
  const templateFile = path.join(paths.panelBundle, "deploy.template.json");
  if (!fs.existsSync(templateFile)) {
    throw new DeployError(`paket panel tidak ditemukan di ${paths.panelBundle}; jalankan installer: sudo bash shiplite-install.sh install`);
  }
  /** @type {Record<string, unknown>} */
  let template;
  try {
    template = JSON.parse(fs.readFileSync(templateFile, "utf8"));
  } catch {
    throw new DeployError(`${templateFile} rusak; pasang ulang paket Shiplite`);
  }
  const entries = Array.isArray(template.package) ? template.package.filter((e) => typeof e === "string") : [];
  if (entries.length === 0) throw new DeployError(`${templateFile}: "package" kosong; pasang ulang paket Shiplite`);
  for (const entry of entries) {
    if (!fs.existsSync(path.join(paths.panelBundle, entry))) {
      throw new DeployError(`paket panel tidak lengkap: ${entry} tidak ada di ${paths.panelBundle}; pasang ulang paket Shiplite`);
    }
  }
  return { template, entries };
}

/** @param {PlatformPaths} paths */
function readCommit(paths) {
  let commit = "";
  try {
    commit = fs.readFileSync(paths.commitFile, "utf8").trim();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
  }
  if (!SHA_RE.test(commit)) {
    throw new DeployError(`${paths.commitFile} tidak ada atau bukan sha commit; panel hanya bisa dipasang dari paket rilis`);
  }
  return commit;
}

/**
 * Key deploy GitHub untuk panel dari `register panel` (Shiplite 0.1): tidak pernah dipakai, dicabut.
 * @param {PanelContext} ctx
 */
function dropLegacyDeployKey(ctx) {
  const { paths, sys } = ctx;
  const text = readOrNull(paths.deployAuthorizedKeys);
  if (text === null || !text.split("\n").some((line) => line.endsWith(` deploy-${PANEL_NAME}`))) return;
  writeAtomic(sys, paths.deployAuthorizedKeys, withoutAppKey(text, PANEL_NAME), 0o600, "deploy:deploy");
  sys.log("key deploy panel lama dihapus");
}

/**
 * Deploy bundle panel: deploy.json = template + domains [] (situs panel dari _panel.caddy), tanpa DNS.
 * @param {PanelContext} ctx
 * @param {{ template: Record<string, unknown>, entries: string[] }} bundle
 * @param {string} sha
 */
async function deployBundle(ctx, bundle, sha) {
  const { paths, sys } = ctx;
  const app = appPaths(paths, PANEL_NAME);
  const work = path.join(app.dir, `.panel-deploy-${process.pid}`);
  const archive = `${work}.tgz`;
  try {
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { mode: 0o700 });
    fs.writeFileSync(path.join(work, "deploy.json"), `${JSON.stringify({ ...bundle.template, domains: [] }, null, 2)}\n`);
    // deploy.json dari folder kerja, isi paket langsung dari bundle (node_modules tidak disalin dulu).
    must(sys.run, "tar", ["-czf", archive, "-C", work, "deploy.json", "-C", paths.panelBundle, ...bundle.entries]);
    await deploy({ paths, sys, name: PANEL_NAME, sha, archive, dns: false });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
  }
}

/**
 * `sudo shiplite panel-deploy`: pasang atau perbarui panel dari bundle paket rilis. Server baru: akun app dibuat
 * (tanpa key deploy GitHub) dan pintu IP dibuka. Server lama (Shiplite 0.1): domain dan Access dipindah dari .env
 * ke panel.json, pintu IP tetap tertutup.
 * @param {PanelContext} ctx
 * @param {{ domain?: string | null, ip?: string, accessTeam?: string, accessAud?: string, noAccess?: boolean }} opts
 *   domain null = lepas domain; tanpa opsi = pengaturan tersimpan
 * @returns {Promise<PanelState>}
 */
export async function panelDeploy(ctx, opts) {
  const { paths, sys } = ctx;
  const env = ctx.env ?? process.env;
  if (typeof opts.domain === "string" && !DOMAIN_RE.test(opts.domain)) {
    throw new DeployError(`domain "${opts.domain}" bukan nama domain yang valid (huruf kecil, mis. panel.contoh.com)`);
  }
  if (opts.ip !== undefined && !isIpv4(opts.ip)) throw new DeployError(`--ip: "${opts.ip}" bukan alamat IPv4`);
  const accessGiven = opts.accessTeam !== undefined || opts.accessAud !== undefined;
  if (accessGiven && (opts.accessTeam === undefined || opts.accessAud === undefined)) {
    throw new DeployError("--access-team dan --access-aud harus diisi bersama");
  }
  if (accessGiven && opts.noAccess) throw new DeployError("pilih salah satu: --access-team/--access-aud atau --no-access");
  const givenAccess = accessGiven ? newAccess(/** @type {string} */ (opts.accessTeam), /** @type {string} */ (opts.accessAud)) : null;
  const bundle = readBundle(paths);
  const sha = readCommit(paths);

  // (1)-(4): status berikutnya. Semua penolakan terjadi di sini, sebelum ada yang diubah.
  const prev = readPanelState(paths);
  const domain = opts.domain === undefined ? (prev?.domain ?? null) : opts.domain;
  if (prev?.access && domain !== prev.domain && !accessGiven && !opts.noAccess) {
    throw new DeployError("matikan Access dulu (--no-access) atau isi Access baru di perintah yang sama");
  }
  let ipOpen = prev === null ? true : prev.ipOpen;
  let access = prev?.access ?? null;
  if (givenAccess !== null) {
    access = givenAccess;
    ipOpen = false;
  } else if (opts.noAccess) {
    access = null;
  }
  if (access !== null && domain === null) throw new DeployError("Access butuh domain panel");
  /** @type {PanelState["ipTls"]} */
  const ipTls = prev === null ? (env.SHIPLITE_PANEL_IP_TLS === "internal" ? "internal" : "acme") : prev.ipTls;
  /** @type {string | null} */
  let ip;
  if (opts.ip !== undefined) {
    ip = opts.ip;
  } else {
    try {
      ip = await detectIp(ctx);
    } catch (error) {
      sys.log(`! IP publik tidak terdeteksi (${messageOf(error)}); memakai IP tersimpan`);
      ip = prev?.ip ?? null;
    }
  }
  /** @type {PanelState} */
  const next = { ip, ipOpen, domain, access, ipTls };

  // (5) Akun app tanpa key deploy GitHub; agent untuk halaman pintu dan monitoring.
  const app = appPaths(paths, PANEL_NAME);
  if (!isRegistered(paths, PANEL_NAME)) createAppAccount(ctx, PANEL_NAME);
  must(sys.run, "usermod", ["-aG", "platform-agent", app.user]);
  dropLegacyDeployKey(ctx);

  // (6) .env: pintu dari doors.json. Nilai lain (Telegram, Discord, ...) tetap. Nilai pintu lama (LEGACY_ENV) baru
  // dibuang setelah deploy berhasil: kalau deploy gagal, release lama (Shiplite 0.1) yang dinyalakan lagi masih
  // membutuhkannya. Panel baru mengabaikannya.
  const envBefore = readOrNull(app.env) ?? "";
  const envAfter = setEnvValue(envBefore, "PANEL_DOORS_FILE", panelDoorsFile(paths));
  if (envAfter !== envBefore) writeAtomic(sys, app.env, envAfter, 0o600);

  // (7)
  try {
    await applyPanel(ctx, next, { ensureDns: true });
  } catch (error) {
    // applyPanel gagal: perubahan .env perintah ini dibatalkan juga, supaya .env sama seperti sebelum perintah ini.
    if (envAfter !== envBefore) writeAtomic(sys, app.env, envBefore, 0o600);
    throw error;
  }

  // (8)
  await deployBundle(ctx, bundle, sha);
  let envClean = readOrNull(app.env) ?? "";
  const envDeployed = envClean;
  for (const key of LEGACY_ENV) envClean = unsetEnvValue(envClean, key);
  if (envClean !== envDeployed) writeAtomic(sys, app.env, envClean, 0o600);

  // (9)
  if (next.domain !== null) sys.log(`Panel aktif: https://${next.domain}`);
  if (next.ipOpen && next.ip !== null) sys.log(`Panel aktif: https://${next.ip}`);
  if (next.ipOpen && next.ip === null) sys.log(TUNNEL);
  if (!next.ipOpen && next.domain === null) sys.log(LOCKED);
  return next;
}

/**
 * @param {PlatformPaths} paths
 * @returns {PanelState}
 */
function installedState(paths) {
  const state = readPanelState(paths);
  if (state === null) throw new DeployError(`panel belum dipasang: ${HINT_INSTALL}`);
  return state;
}

/**
 * Buka atau tutup pintu IP. Dari terminal (`panel-ip on|off`) selalu boleh: darurat saat Access aktif, dan menutup
 * tanpa domain hanya diberi peringatan. Dari panel (aksi agent) tidak boleh membuka saat Access aktif atau menutup
 * tanpa domain (pengguna akan terkunci).
 * @param {PanelContext} ctx
 * @param {boolean} open
 * @param {{ fromPanel?: boolean }} [opts]
 * @returns {Promise<PanelState>}
 */
export async function setPanelIpDoor(ctx, open, opts = {}) {
  const prev = installedState(ctx.paths);
  const fromPanel = opts.fromPanel === true;
  /** @type {PanelState} */
  let next;
  if (open) {
    if (fromPanel && prev.access !== null) {
      throw new DeployError("Access aktif: pintu IP hanya bisa dibuka dari terminal (sudo shiplite panel-ip on)");
    }
    let ip = prev.ip;
    if (ip === null) {
      try {
        ip = await detectIp(ctx);
      } catch (error) {
        ctx.sys.log(`! IP publik tidak terdeteksi (${messageOf(error)})`);
      }
    }
    next = { ...prev, ip, ipOpen: true };
  } else {
    if (fromPanel && prev.domain === null) {
      throw new DeployError("pintu IP tidak bisa ditutup dari panel selama belum ada domain panel (panel akan terkunci)");
    }
    next = { ...prev, ipOpen: false };
  }
  await applyPanel(ctx, next);
  if (next.ipOpen && next.ip === null) ctx.sys.log(TUNNEL);
  if (!next.ipOpen && next.domain === null) ctx.sys.log(LOCKED);
  return next;
}

/**
 * Pasang, ganti, atau lepas (null) domain panel. Ditolak selama Access aktif (matikan Access dulu).
 * @param {PanelContext} ctx
 * @param {string | null} domain
 * @returns {Promise<PanelState>}
 */
export async function setPanelDomain(ctx, domain) {
  const prev = installedState(ctx.paths);
  if (prev.access !== null) throw new DeployError("Access aktif: matikan Access dulu sebelum mengganti atau melepas domain panel");
  /** @type {PanelState} */
  let next;
  if (domain === null) {
    // Pintu domain hilang dan pintu IP tertutup = panel tidak bisa dibuka lagi.
    if (!prev.ipOpen) throw new DeployError("buka pintu IP dulu sebelum melepas domain panel, supaya panel tetap bisa dibuka");
    next = { ...prev, domain: null };
  } else {
    const clean = String(domain).trim().toLowerCase();
    if (!DOMAIN_RE.test(clean)) throw new DeployError(`domain "${clean}" bukan nama domain yang valid (mis. panel.contoh.com)`);
    next = { ...prev, domain: clean };
  }
  await applyPanel(ctx, next);
  return next;
}

/**
 * Nyalakan Access (butuh domain; pintu IP ditutup) atau matikan (null; pintu IP dibiarkan apa adanya).
 * @param {PanelContext} ctx
 * @param {PanelAccess | null} access
 * @returns {Promise<PanelState>}
 */
export async function setPanelAccess(ctx, access) {
  const prev = installedState(ctx.paths);
  /** @type {PanelState} */
  let next;
  if (access === null) {
    next = { ...prev, access: null };
  } else {
    if (prev.domain === null) throw new DeployError("Access butuh domain panel");
    next = { ...prev, access: newAccess(access.teamDomain, access.aud), ipOpen: false };
  }
  await applyPanel(ctx, next);
  return next;
}
