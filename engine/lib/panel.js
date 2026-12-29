// @ts-check
// Panel Shiplite: status pintu masuk dan pemasangan dari bundle paket rilis (tanpa GitHub, tanpa build di server).
// /etc/shiplite/panel.json adalah sumber kebenaran pintu panel (IP, pintu IP buka/tutup, domain, Access, tunnel). Dari
// situ diturunkan, hanya oleh file ini: situs Caddy sites/_panel.caddy (pintu domain, IP, dan tunnel, masing-masing
// menimpa header X-Shiplite-Entry), default_sni di global.d/panel.caddy, doors.json yang dibaca panel, dan nyala/mati
// layanan cloudflared.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { detectPublicIp } from "./cloudflare.js";
import { APP_LOCK_WAIT_MS, DeployError, deploy, SHA_RE, withAppLock } from "./deploy.js";
import { ensureAppDns, isIpv4, pruneAppDns, readDnsConfig } from "./dns.js";
import { setEnvValue, unsetEnvValue } from "./envfile.js";
import { updateAuthorizedKeys, withoutAppKey } from "./keys.js";
import { DOMAIN_RE } from "./manifest.js";
import { appPaths, createAppAccount, isRegistered, readActiveManifest } from "./registry.js";
import { domainClash } from "./space-domains.js";
import { inSpace, PANEL_SPACE, spacePaths } from "./spaces.js";
import { must } from "./system.js";
import { startTunnel, stopTunnel, TUNNEL_METRICS_URL, TUNNEL_PORT, tunnelInstalled, waitTunnel } from "./tunnel.js";

/** @typedef {import("./system.js").System} System */
/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {{ teamDomain: string, aud: string }} PanelAccess */
/**
 * @typedef {object} PanelState
 * @property {string | null} ip IPv4 publik server (null = tidak diketahui)
 * @property {boolean} ipOpen pintu IP terbuka
 * @property {string | null} domain domain panel (pintu domain)
 * @property {PanelAccess | null} access Cloudflare Access di pintu domain
 * @property {boolean} tunnel pintu quick tunnel cloudflared terbuka (alamatnya tidak disimpan, lihat tunnel.js)
 * @property {"acme" | "internal"} ipTls sertifikat pintu IP: Let's Encrypt shortlived, atau CA lokal Caddy (uji CI)
 */
/**
 * @typedef {object} PanelContext
 * @property {PlatformPaths} paths
 * @property {System} sys
 * @property {() => Promise<string>} [detectIp] deteksi IP publik (diganti di test)
 * @property {() => Record<string, os.NetworkInterfaceInfo[] | undefined>} [networkInterfaces] default os.networkInterfaces (diganti di test)
 * @property {(apiToken: string) => import("./cloudflare.js").CloudflareClient} [cloudflare] klien Cloudflare (diganti di test)
 * @property {import("./dns-wait.js").NameServers} [nameServers] of the zone (replaced in tests)
 * @property {typeof fetch} [fetch] untuk detectPublicIp dan status tunnel (diganti di test)
 * @property {Record<string, string | undefined>} [env] default process.env (SHIPLITE_PANEL_IP_TLS, SHIPLITE_PANEL_TUNNEL, SUDO_USER)
 * @property {number} [tunnelWaitMs] batas tunggu alamat tunnel di panel-deploy (default 60000; test: 0)
 */

export const PANEL_NAME = "panel";
const PANEL_PORT = 4600;
const STATE_VERSION = 3;
const SITE_HEADER = "# Shiplite: pintu masuk panel, dibuat otomatis oleh `shiplite panel-deploy`. Jangan diedit manual.";
const HINT_INSTALL = "sudo shiplite panel-deploy";
/** Pasang atau perbarui Shiplite (satu baris di README). */
export const INSTALL = "curl -fsSL https://github.com/dodi345/shiplite/releases/latest/download/shiplite-install.sh | sudo bash";
const LOCKED =
  "! Semua akses panel dari internet dinonaktifkan. Gunakan SSH tunnel: ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600";
const TUNNEL_DOWN = "! Tunnel panel tidak berjalan. Periksa: sudo shiplite check, atau aktifkan akses melalui alamat IP: sudo shiplite panel-ip on";
const SSH_ONLY =
  "! IP publik tidak diketahui: panel hanya dapat dibuka melalui SSH tunnel (ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu http://localhost:4600)";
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
  const { ip, ipOpen, domain, access, tunnel, ipTls } = raw;
  if (!(ip === null || (typeof ip === "string" && isIpv4(ip)))) return null;
  if (typeof ipOpen !== "boolean") return null;
  if (!(domain === null || (typeof domain === "string" && DOMAIN_RE.test(domain)))) return null;
  if (typeof tunnel !== "boolean") return null;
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
  return { ip, ipOpen, domain, access: cleanAccess, tunnel, ipTls };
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
 * pintu IP tertutup (seperti sebelumnya); versi 2 (sebelum ada tunnel) = tunnel tertutup. File baru ditulis oleh
 * applyPanel.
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
    if (raw.version === STATE_VERSION || raw.version === 2) {
      const state = validState(raw.version === 2 ? { ...raw, tunnel: false } : raw);
      if (state !== null) return state;
    } else if (!("version" in raw) && typeof raw.domain === "string" && DOMAIN_RE.test(raw.domain)) {
      return { ip: null, ipOpen: false, domain: raw.domain, access: legacyAccess(paths), tunnel: false, ipTls: "acme" };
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
 * The address as it was sent, not decoded or cleaned as `path` and `path_regexp` do: what Caddy lets through as large
 * must be what the panel takes as this route (UPLOAD_PATH in panel/src/http/databases.ts).
 */
const UPLOAD_ROUTE = ["\t\tmethod POST", "\t\tvars_regexp {http.request.uri} ^/api/databases/d[a-z0-9]{8}/import/upload$"];
/**
 * Body permintaan dibatasi 64 KB (body sah terbesar ~8 KB): satu POST raksasa tanpa login tidak bisa menghabiskan RAM
 * panel. Only the upload of an SQL file may be larger: the panel checks the session before it reads that, streams it to
 * disk and refuses it above 100 MB (104.9 of Caddy's MB of 10^6) with a readable answer, so the limit here lies above
 * that. Both matchers never apply together: of two limits the smaller one would count.
 */
const BODY_LIMITS = [
  "\t@upload {",
  ...UPLOAD_ROUTE,
  "\t}",
  "\t@notUpload not {",
  ...UPLOAD_ROUTE,
  "\t}",
  "\trequest_body @upload {",
  "\t\tmax_size 110MB",
  "\t}",
  "\trequest_body @notUpload {",
  "\t\tmax_size 64KB",
  "\t}",
];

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
  const proxy = (/** @type {string} */ entry, clientIp = "{client_ip}") => [
    ...BODY_LIMITS,
    `\treverse_proxy 127.0.0.1:${port} {`,
    `\t\theader_up X-Real-IP ${clientIp}`,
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
  if (state.tunnel) {
    // Hanya loopback: cloudflared meneruskan ke sini. Cf-Connecting-IP diisi Cloudflare, jadi hanya dipercaya di situs ini.
    const proxied = proxy("tunnel", "{header.Cf-Connecting-IP}");
    blocks.push([`http://:${TUNNEL_PORT} {`, "\tbind 127.0.0.1", "\tencode zstd gzip", "\theader -Server", ...proxied, "}"].join("\n"));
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
 * @returns {{ ip: string | null, ipOpen: boolean, domain: string | null, access: PanelAccess | null, tunnel: boolean, dnsAuto: boolean }}
 */
export function panelDoorsView(paths, state) {
  let dnsAuto = false;
  try {
    dnsAuto = readDnsConfig(spacePaths(paths, PANEL_SPACE)) !== null;
  } catch {
    dnsAuto = false; // dns.json rusak: memasang domain akan gagal dengan pesan dari dns-setup
  }
  if (state === null) return { ip: null, ipOpen: false, domain: null, access: null, tunnel: false, dnsAuto };
  return { ip: state.ip, ipOpen: state.ipOpen, domain: state.domain, access: state.access, tunnel: state.tunnel, dnsAuto };
}

/**
 * Tulis situs panel dan default_sni, hapus situs panel lama (sites/panel.caddy dari deploy.json Shiplite 0.1),
 * validasi seluruh config Caddy, lalu reload. Gagal = ketiga file dikembalikan persis seperti semula.
 * @param {PanelContext} ctx
 * @param {PanelState} state
 * @returns {() => void} kembalikan ketiga file dan muat ulang Caddy (langkah sesudahnya gagal)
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
  const restore = () => {
    for (const [file, content] of before) {
      try {
        writeOrRemove(file, content);
      } catch (restoreError) {
        sys.log(`! ${file} tidak dapat dikembalikan: ${messageOf(restoreError)}`);
      }
    }
  };
  try {
    for (const [file, content] of wanted) writeOrRemove(file, content);
    must(sys.run, "caddy", ["validate", "--config", paths.caddyfile, "--adapter", "caddyfile"]);
  } catch (error) {
    restore();
    throw new DeployError(`config Caddy panel ditolak; file Caddy dikembalikan seperti semula:\n${messageOf(error)}`);
  }
  try {
    must(sys.run, "systemctl", ["reload", "caddy"]);
  } catch (error) {
    restore(); // reload gagal = Caddy masih memakai config lama
    throw error;
  }
  return () => {
    restore();
    if (sys.run("systemctl", ["reload", "caddy"]).status !== 0) sys.log("! Caddy gagal dimuat ulang setelah file dikembalikan");
  };
}

/**
 * Tulis Caddy, doors.json, lalu panel.json. Salah satunya gagal = yang sudah ditulis dikembalikan.
 * @param {PanelContext} ctx
 * @param {PanelState} state
 */
function writePanelFiles(ctx, state) {
  const { paths, sys } = ctx;
  const doorsFile = panelDoorsFile(paths);
  const writeDoors = (/** @type {string} */ text) => writeAtomic(sys, doorsFile, text, 0o640, `root:${appPaths(paths, PANEL_NAME).user}`);
  const doorsBefore = readOrNull(doorsFile);
  const undoCaddy = applyPanelCaddy(ctx, state);
  try {
    const { ip, ipOpen, domain, access, tunnel } = state;
    writeDoors(`${JSON.stringify({ ip, ipOpen, domain, access, tunnel, tunnelMetrics: TUNNEL_METRICS_URL }, null, 2)}\n`);
    fs.mkdirSync(path.dirname(paths.panelConfig), { recursive: true, mode: 0o700 });
    writeAtomic(sys, paths.panelConfig, `${JSON.stringify({ version: STATE_VERSION, ...state }, null, 2)}\n`, 0o600);
  } catch (error) {
    undoCaddy();
    try {
      if (doorsBefore === null) fs.rmSync(doorsFile, { force: true });
      else if (readOrNull(doorsFile) !== doorsBefore) writeDoors(doorsBefore);
    } catch (restoreError) {
      sys.log(`! ${doorsFile} tidak dapat dikembalikan: ${messageOf(restoreError)}`);
    }
    throw error;
  }
}

/**
 * Terapkan status pintu, berurutan: DNS domain (bentrok = ditolak sebelum menulis apa pun), layanan tunnel dimatikan
 * kalau pintunya tertutup, Caddy, doors.json, panel.json, layanan tunnel dinyalakan kalau pintunya terbuka, lalu record
 * DNS domain lama dibersihkan kalau domain berubah.
 * Cloudflare hanya dihubungi kalau domain berubah (atau `ensureDns`, dipakai panel-deploy untuk menyelaraskan DNS
 * setiap kali): aksi pintu lain, termasuk `panel-ip on` darurat, tidak boleh gagal karena DNS domain sedang bermasalah.
 * Record domain yang baru ditunggu sampai dikenal server nama zona, sebelum Caddy meminta sertifikatnya.
 * Layanan tunnel yang gagal dihentikan hanya diberi peringatan: tanpa situs loopback-nya pintu itu tetap tertutup, dan
 * `panel-ip on` darurat harus tetap jalan. cloudflared tidak pernah di-restart di sini: proses baru = alamat baru.
 * @param {PanelContext} ctx
 * @param {PanelState} next
 * @param {{ ensureDns?: boolean }} [opts] ensureDns: periksa/terapkan DNS domain walau domainnya tidak berubah
 * @returns {Promise<string | null>} pesan kalau layanan tunnel gagal dinyalakan (pintu lain dan semua file sudah
 *   diterapkan; pemanggil yang memutuskan akibatnya); null = beres
 */
export async function applyPanel(ctx, next, opts = {}) {
  const { paths, sys } = ctx;
  if (next.access !== null && next.domain === null) throw new DeployError("Access memerlukan domain panel");
  const state = validState(next);
  if (state === null) throw new DeployError("status akses panel tidak valid");
  /** @returns {PanelState | null | undefined} undefined = tidak terbaca (bersihkan saja; prune hanya menghapus yang tidak dipakai) */
  const stored = () => {
    try {
      return readPanelState(paths);
    } catch {
      return undefined;
    }
  };
  const previous = stored();

  const domainChanged = previous === undefined || (previous?.domain ?? null) !== state.domain;
  if (state.domain !== null && domainChanged) {
    const clash = domainClash(paths, PANEL_NAME, state.domain);
    if (clash !== null) throw new DeployError(clash);
  }
  const dns = inSpace(ctx, PANEL_SPACE);
  if (state.domain !== null && (domainChanged || opts.ensureDns === true)) {
    // The wait (about 48 seconds at worst) fits in a request of the panel: the agent has 300 seconds, Cloudflare gives the
    // panel 100 seconds to answer.
    await ensureAppDns(dns, PANEL_NAME, [state.domain], { wait: true });
    // `next` was made before the wait: writing it now would open a door again that someone closed meanwhile.
    if (!isDeepStrictEqual(stored(), previous)) {
      throw new DeployError("akses panel diubah oleh permintaan lain sementara DNS domain disiapkan, jadi domainnya belum dipasang. Periksa akses panel, lalu ulangi permintaan yang sama untuk menyelesaikannya");
    }
  }
  if (!state.tunnel) {
    try {
      stopTunnel(paths, sys);
    } catch (error) {
      sys.log(`! Layanan tunnel gagal dihentikan: ${messageOf(error)}`);
    }
  }
  try {
    writePanelFiles(ctx, state);
  } catch (error) {
    if (previous?.tunnel && !state.tunnel) {
      // panel.json masih bilang tunnel terbuka: nyalakan lagi (alamatnya berganti). Error aslinya tetap yang diteruskan.
      try {
        startTunnel(sys);
      } catch (startError) {
        sys.log(`! layanan tunnel tidak dapat dinyalakan lagi: ${messageOf(startError)}`);
      }
    }
    throw error;
  }
  /** @type {string | null} */
  let tunnelError = null;
  if (state.tunnel) {
    try {
      startTunnel(sys);
    } catch (error) {
      tunnelError = messageOf(error);
    }
  }
  if (domainChanged) await pruneAppDns(dns, PANEL_NAME, state.domain === null ? [] : [state.domain], previous?.domain ? [previous.domain] : []);
  return tunnelError;
}

/**
 * Peringatan setelah pintu diubah: tidak ada pintu, atau yang tersisa hanya pintu IP tanpa IP.
 * @param {PanelContext} ctx
 * @param {PanelState} state
 */
function warnDoors(ctx, state) {
  if (state.tunnel) return;
  if (state.ipOpen && state.ip === null) ctx.sys.log(SSH_ONLY);
  if (!state.ipOpen && state.domain === null) ctx.sys.log(LOCKED);
}

/**
 * @param {Pick<PanelContext, "detectIp" | "fetch">} ctx
 * @returns {Promise<string>} IPv4 publik
 */
export async function detectIp(ctx) {
  const ip = ctx.detectIp ? await ctx.detectIp() : await detectPublicIp(ctx.fetch);
  if (typeof ip !== "string" || !isIpv4(ip)) throw new Error("hasil deteksi bukan IPv4");
  return ip;
}

/**
 * IPv4 pertama di antarmuka jaringan server yang bisa dibuka dari internet; null = tidak ada (mis. server di balik NAT).
 * Dilewati: loopback, jaringan privat, CGNAT, link-local, dan rentang khusus lain. Rentang contoh dokumentasi
 * (RFC 5737) tidak dilewati: tidak ada server yang memakainya, dan uji memakainya sebagai IP publik.
 * @param {Record<string, os.NetworkInterfaceInfo[] | undefined>} interfaces
 * @returns {string | null}
 */
export function publicInterfaceIp(interfaces) {
  for (const { address, family, internal } of Object.values(interfaces).flatMap((list) => list ?? [])) {
    if (family !== "IPv4" || internal || !isIpv4(address)) continue;
    const [a = 0, b = 0, c = 0] = address.split(".").map(Number);
    const special =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 || // multicast dan cadangan
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 192 && b === 88 && c === 99) || // relay 6to4
      (a === 198 && (b === 18 || b === 19)); // uji kinerja jaringan
    if (!special) return address;
  }
  return null;
}

/**
 * IP publik server. Deteksinya lewat Cloudflare, yang bisa gagal bersama tunnel; penggantinya IP tersimpan, lalu IP
 * publik di antarmuka jaringan server.
 * @param {PanelContext} ctx
 * @param {string | null} stored
 * @returns {Promise<string | null>} null = tidak diketahui
 */
async function findIp(ctx, stored) {
  try {
    return await detectIp(ctx);
  } catch (error) {
    const failed = `! IP publik tidak terdeteksi (${messageOf(error)})`;
    if (stored !== null) {
      ctx.sys.log(`${failed}; memakai IP tersimpan`);
      return stored;
    }
    const ip = publicInterfaceIp((ctx.networkInterfaces ?? os.networkInterfaces)());
    ctx.sys.log(ip === null ? failed : `${failed}; memakai IP antarmuka jaringan server: ${ip}`);
    return ip;
  }
}

/**
 * Pintu IP yang benar-benar bisa dibuka: tanpa IP yang diketahui, pintu itu tidak punya situs Caddy.
 * @param {PanelState} state
 */
const ipDoorUsable = (state) => state.ipOpen && state.ip !== null;

/**
 * Jalan cadangan lewat terowongan SSH, untuk disalin apa adanya.
 * @param {{ env?: Record<string, string | undefined> }} ctx
 * @param {string | null} ip
 */
export function sshFallback(ctx, ip) {
  const sudoUser = (ctx.env ?? process.env).SUDO_USER;
  const user = !sudoUser || sudoUser === "root" ? "<user>" : sudoUser;
  return `ssh -L 4600:127.0.0.1:4600 ${user}@${ip ?? "<ip-server>"}  lalu buka http://localhost:4600`;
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
    throw new DeployError(`${paths.commitFile} tidak ada atau bukan sha commit; panel hanya dapat dipasang dari paket rilis`);
  }
  return commit;
}

/**
 * Key deploy GitHub untuk panel dari `register panel` (Shiplite 0.1): tidak pernah dipakai, dicabut.
 * @param {PanelContext} ctx
 */
async function dropLegacyDeployKey(ctx) {
  const { paths, sys } = ctx;
  const text = readOrNull(paths.deployAuthorizedKeys);
  if (text === null || !text.split("\n").some((line) => line.endsWith(` deploy-${PANEL_NAME}`))) return;
  await updateAuthorizedKeys(ctx, (current) => withoutAppKey(current, PANEL_NAME));
  sys.log("kunci deployment panel lama dihapus");
}

/**
 * Ubah .env panel sambil memegang kunci app (hanya selama membaca dan menulis; deploy mengambil kuncinya sendiri).
 * @param {PanelContext} ctx
 * @param {(text: string) => string} change
 * @returns {Promise<{ before: string, after: string }>}
 */
function changePanelEnv(ctx, change) {
  const file = appPaths(ctx.paths, PANEL_NAME).env;
  return withAppLock(ctx, PANEL_NAME, "env", APP_LOCK_WAIT_MS, async () => {
    const before = readOrNull(file) ?? "";
    const after = change(before);
    if (after !== before) writeAtomic(ctx.sys, file, after, 0o600);
    return { before, after };
  });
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
 * (tanpa key deploy GitHub) dan pintu tunnel dibuka; pintu IP menggantikannya kalau tunnel tidak bisa dipakai. Server
 * lama: pintu tidak berubah (Shiplite 0.1: domain dan Access dipindah dari .env ke panel.json, pintu IP tetap tertutup).
 * @param {PanelContext} ctx
 * @param {{ domain?: string | null, ip?: string, accessTeam?: string, accessAud?: string, noAccess?: boolean }} opts
 *   domain null = lepas domain; tanpa opsi = pengaturan tersimpan
 * @returns {Promise<PanelState>}
 */
export async function panelDeploy(ctx, opts) {
  const { paths, sys } = ctx;
  const env = ctx.env ?? process.env;
  if (typeof opts.domain === "string" && !DOMAIN_RE.test(opts.domain)) {
    throw new DeployError(`domain "${opts.domain}" bukan nama domain yang valid (huruf kecil, misalnya panel.contoh.com)`);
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
    throw new DeployError("matikan Access terlebih dahulu (--no-access) atau isi Access baru di perintah yang sama");
  }
  // Server baru: tunnel, atau pintu IP kalau tunnel dimatikan atau cloudflared tidak ada.
  let tunnel = prev === null ? env.SHIPLITE_PANEL_TUNNEL !== "off" && tunnelInstalled(paths) : prev.tunnel;
  let ipOpen = prev === null ? !tunnel : prev.ipOpen;
  let access = prev?.access ?? null;
  if (givenAccess !== null) {
    access = givenAccess;
    ipOpen = false;
    tunnel = false;
  } else if (opts.noAccess) {
    access = null;
  }
  if (access !== null && domain === null) throw new DeployError("Access memerlukan domain panel");
  /** @type {PanelState["ipTls"]} */
  const ipTls = prev === null ? (env.SHIPLITE_PANEL_IP_TLS === "internal" ? "internal" : "acme") : prev.ipTls;
  const ip = opts.ip ?? (await findIp(ctx, prev?.ip ?? null));
  /** @type {PanelState} */
  let next = { ip, ipOpen, domain, access, tunnel, ipTls };
  // panel.json yang dihapus juga dihitung pasang pertama: pintunya dipilih ulang, jadi cadangannya ikut berlaku.
  // Panel yang dihapus juga: release lamanya tidak jalan lagi.
  const firstInstall = prev === null || !isRegistered(paths, PANEL_NAME) || readActiveManifest(paths, PANEL_NAME) === null;

  // (5) Akun app tanpa key deploy GitHub; agent untuk halaman pintu dan monitoring.
  const app = appPaths(paths, PANEL_NAME);
  if (!isRegistered(paths, PANEL_NAME)) createAppAccount(ctx, PANEL_NAME);
  must(sys.run, "usermod", ["-aG", "platform-agent", app.user]);
  // Satu-satunya anggota platform-admin. Panel yang sedang jalan baru memakainya setelah di-restart oleh deploy (8).
  must(sys.run, "usermod", ["-aG", "platform-admin", app.user]);
  await dropLegacyDeployKey(ctx);

  // (6) .env: pintu dari doors.json. Nilai lain (Telegram, Discord, ...) tetap. Nilai pintu lama (LEGACY_ENV) baru
  // dibuang setelah deploy berhasil: kalau deploy gagal, release lama (Shiplite 0.1) yang dinyalakan lagi masih
  // membutuhkannya. Panel baru mengabaikannya.
  const envChange = await changePanelEnv(ctx, (text) => setEnvValue(text, "PANEL_DOORS_FILE", panelDoorsFile(paths)));

  // (7)
  /** @type {string | null} */
  let tunnelError;
  try {
    tunnelError = await applyPanel(ctx, next, { ensureDns: true });
  } catch (error) {
    // applyPanel gagal: perubahan .env perintah ini dibatalkan juga, supaya .env sama seperti sebelum perintah ini.
    // Yang sudah diubah proses lain sejak itu dibiarkan. Gagal membatalkan tidak menutupi error aslinya.
    try {
      await changePanelEnv(ctx, (text) => (text === envChange.after ? envChange.before : text));
    } catch (undoError) {
      sys.log(`! .env panel tidak dapat dikembalikan: ${messageOf(undoError)}`);
    }
    throw error;
  }

  // (8)
  await deployBundle(ctx, bundle, sha);
  await changePanelEnv(ctx, (text) => LEGACY_ENV.reduce(unsetEnvValue, text));

  // (9) Alamat tunnel baru ditunggu sekarang, setelah panel di belakangnya jalan.
  if (next.domain !== null) sys.log(`Panel aktif: https://${next.domain}`);
  if (next.tunnel) {
    if (tunnelError !== null) sys.log(`! Layanan tunnel gagal dinyalakan: ${tunnelError}`);
    const host = tunnelError === null ? await waitTunnel({ sys, fetch: ctx.fetch }, ctx.tunnelWaitMs ?? 60_000) : null;
    if (host !== null) {
      sys.log(`Panel aktif: https://${host}`);
    } else if (firstInstall && next.ip === null) {
      // Pintu IP tidak bisa menggantikan. Tunnel dibiarkan terbuka: cloudflared terus mencoba menyambung.
      // Satu baris: installer hanya meneruskan baris yang diawali "! ".
      sys.log(`! Tunnel panel tidak berjalan dan IP publik tidak diketahui. Masuk melalui SSH tunnel: ${sshFallback(ctx, null)}`);
    } else if (firstInstall) {
      next = { ...next, tunnel: false, ipOpen: true };
      await applyPanel(ctx, next);
      sys.log("! Tunnel panel tidak berjalan; akses melalui alamat IP diaktifkan sebagai gantinya.");
    } else {
      sys.log(TUNNEL_DOWN);
    }
  }
  if (next.ipOpen && next.ip !== null) sys.log(`Panel aktif: https://${next.ip}`);
  warnDoors(ctx, next);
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
 * applyPanel untuk aksi pintu selain tunnel: layanan tunnel yang gagal menyala tidak menggagalkannya.
 * @param {PanelContext} ctx
 * @param {PanelState} next
 */
async function applyDoors(ctx, next) {
  if ((await applyPanel(ctx, next)) !== null) ctx.sys.log(TUNNEL_DOWN);
}

/**
 * Buka atau tutup pintu IP. Dari terminal (`panel-ip on|off`) selalu boleh: darurat saat Access aktif, dan menutup
 * pintu terakhir hanya diberi peringatan. Dari panel (aksi agent) tidak boleh membuka saat Access aktif atau menutup
 * tanpa domain dan tanpa tunnel (pengguna akan terkunci).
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
      throw new DeployError("Access aktif: akses melalui alamat IP hanya dapat diaktifkan dari terminal (sudo shiplite panel-ip on)");
    }
    next = { ...prev, ip: prev.ip ?? (await findIp(ctx, null)), ipOpen: true };
  } else {
    if (fromPanel && prev.domain === null && !prev.tunnel) {
      throw new DeployError("akses melalui alamat IP tidak dapat dinonaktifkan dari panel selama belum ada domain panel (panel akan terkunci)");
    }
    next = { ...prev, ipOpen: false };
  }
  await applyDoors(ctx, next);
  warnDoors(ctx, next);
  return next;
}

/**
 * Buka atau tutup pintu tunnel. Aturannya seperti pintu IP: dari terminal (`panel-tunnel on|off`) selalu boleh, dari
 * panel tidak boleh membuka saat Access aktif atau menutup pintu terakhir. Tidak menunggu alamatnya muncul (aksi agent
 * harus cepat); layanan yang gagal menyala = pintu ditutup lagi.
 * @param {PanelContext} ctx
 * @param {boolean} open
 * @param {{ fromPanel?: boolean }} [opts]
 * @returns {Promise<PanelState>}
 */
export async function setPanelTunnel(ctx, open, opts = {}) {
  const { paths, sys } = ctx;
  const prev = installedState(paths);
  const fromPanel = opts.fromPanel === true;
  /** @type {PanelState} */
  const next = { ...prev, tunnel: open };
  if (!open) {
    if (fromPanel && prev.domain === null && !ipDoorUsable(prev)) {
      throw new DeployError("akses melalui tunnel tidak dapat dinonaktifkan dari panel selama belum ada jalur akses lain");
    }
    await applyPanel(ctx, next);
    warnDoors(ctx, next);
    return next;
  }
  if (fromPanel && prev.access !== null) {
    throw new DeployError("Access aktif: akses melalui tunnel hanya dapat diaktifkan dari terminal (sudo shiplite panel-tunnel on)");
  }
  if (!tunnelInstalled(paths)) throw new DeployError(`cloudflared belum terpasang; jalankan installer lagi: ${INSTALL}`);
  const tunnelError = await applyPanel(ctx, next);
  if (tunnelError !== null) {
    if (!prev.tunnel) {
      try {
        await applyPanel(ctx, prev);
      } catch (error) {
        sys.log(`! akses melalui tunnel tidak dapat dinonaktifkan lagi: ${messageOf(error)}`);
      }
    }
    throw new DeployError(`tunnel panel gagal dinyalakan: ${tunnelError}`);
  }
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
  if (prev.access !== null) throw new DeployError("Access aktif: matikan Access terlebih dahulu sebelum mengganti atau melepas domain panel");
  /** @type {PanelState} */
  let next;
  if (domain === null) {
    // Pintu domain hilang sementara pintu IP dan tunnel tertutup = panel tidak bisa dibuka lagi.
    if (!ipDoorUsable(prev) && !prev.tunnel) throw new DeployError("aktifkan akses melalui alamat IP terlebih dahulu sebelum melepas domain panel, agar panel tetap dapat dibuka");
    next = { ...prev, domain: null };
  } else {
    const clean = String(domain).trim().toLowerCase();
    if (!DOMAIN_RE.test(clean)) throw new DeployError(`domain "${clean}" bukan nama domain yang valid (misalnya panel.contoh.com)`);
    next = { ...prev, domain: clean };
  }
  await applyDoors(ctx, next);
  return next;
}

/**
 * Nyalakan Access (butuh domain; pintu IP dan tunnel ditutup) atau matikan (null; pintu lain dibiarkan apa adanya).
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
    if (prev.domain === null) throw new DeployError("Access memerlukan domain panel");
    next = { ...prev, access: newAccess(access.teamDomain, access.aud), ipOpen: false, tunnel: false };
  }
  await applyDoors(ctx, next);
  return next;
}
