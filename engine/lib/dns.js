// @ts-check
// DNS Cloudflare otomatis: setiap domain app = CNAME proxied ke origin.<zone>, dan IP server
// hanya ada di record A origin.<zone>. Platform hanya mengubah record yang ber-comment penanda
// miliknya (kecuali "ambil alih" A manual yang isinya sama dengan IP origin). Penanda dari sebelum
// ganti nama ke Shiplite (LEGACY_*) tetap dikenali di semua pemeriksaan. Penanda baru hanya untuk record yang
// dibuat; record milik sendiri yang sudah ada tidak pernah diganti penandanya, supaya kembali ke engine lama
// (yang hanya mengenal penanda lama) tetap bisa.
// Domain bermode manual (dns-modes.js) tidak pernah dibaca, dibuat, atau dihapus di Cloudflare; disaring di sini,
// bukan di pemanggil.
// Output jalur deploy masuk log GitHub Actions: jangan pernah mencetak IP atau isi record A/AAAA.
import fs from "node:fs";
import path from "node:path";
import { CloudflareError, createCloudflare } from "./cloudflare.js";
import { spaceModes } from "./dns-modes.js";
import { waitForRecords } from "./dns-wait.js";
import { DeployError } from "./errors.js";
import { DOMAIN_RE } from "./manifest.js";
import { appPaths, isRegistered, readActiveManifest } from "./registry.js";
import { appsHere, connectionSpace, MAIN_SPACE, readSpaces, spaceOption } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {import("./cloudflare.js").CloudflareClient} CloudflareClient */
/** @typedef {import("./cloudflare.js").NewRecord} NewRecord */
/** @typedef {import("./cloudflare.js").Zone} Zone */
/** @typedef {import("./cloudflare.js").DnsRecord} DnsRecord */

export const ORIGIN_COMMENT = "shiplite: origin";
export const APP_COMMENT_PREFIX = "shiplite: app ";
/** Penanda lama (beku): record yang sudah ada di Cloudflare tetap dianggap milik sendiri. */
export const LEGACY_ORIGIN_COMMENT = "server-platform: origin";
export const LEGACY_APP_COMMENT_PREFIX = "server-platform: app ";
const APP_COMMENT_PREFIXES = [APP_COMMENT_PREFIX, LEGACY_APP_COMMENT_PREFIX];
const ADDRESS_TYPES = new Set(["A", "AAAA", "CNAME"]);
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Penanda untuk record app yang dibuat. @param {string} name */
export const appComment = (name) => `${APP_COMMENT_PREFIX}${name}`;

/**
 * Nama app pemilik record dari comment (penanda baru atau lama, persis); null = bukan milik platform.
 * @param {string | null} comment
 * @returns {string | null}
 */
export function commentOwner(comment) {
  if (comment === null) return null;
  const prefix = APP_COMMENT_PREFIXES.find((p) => comment.startsWith(p));
  return prefix === undefined ? null : comment.slice(prefix.length);
}

/** @param {string | null} comment */
const isOriginComment = (comment) => comment === ORIGIN_COMMENT || comment === LEGACY_ORIGIN_COMMENT;

/** @param {string} zoneName */
export const originName = (zoneName) => `origin.${zoneName}`;

/** @param {string} text */
export const isIpv4 = (text) => IPV4_RE.test(text);

/** @typedef {{ apiToken: string, originIp: string }} DnsConfig */

/**
 * @param {PlatformPaths} paths
 * @returns {DnsConfig | null} null = DNS otomatis belum diatur
 */
export function readDnsConfig(paths) {
  let text;
  try {
    text = fs.readFileSync(paths.dnsConfig, "utf8");
  } catch {
    return null;
  }
  /** @type {any} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DeployError(`config DNS rusak: bukan JSON (sudo shiplite dns-setup${spaceOption(paths)})`);
  }
  if (typeof raw?.apiToken !== "string" || raw.apiToken === "") throw new DeployError(`config DNS rusak: token kosong (sudo shiplite dns-setup${spaceOption(paths)})`);
  if (typeof raw.originIp !== "string" || !isIpv4(raw.originIp)) throw new DeployError(`config DNS rusak: IP origin tidak valid (sudo shiplite dns-setup${spaceOption(paths)})`);
  return { apiToken: raw.apiToken, originIp: raw.originIp };
}

/**
 * @param {PlatformPaths} paths
 * @param {DnsConfig} config
 */
export function writeDnsConfig(paths, config) {
  fs.mkdirSync(path.dirname(paths.dnsConfig), { recursive: true, mode: 0o700 });
  const tmp = `${paths.dnsConfig}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ apiToken: config.apiToken, originIp: config.originIp }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, paths.dnsConfig);
}

/**
 * Zone tempat domain berada: nama zone sama persis atau akhiran ".<zone>"; yang terpanjang menang.
 * @param {Zone[]} zones
 * @param {string} domain
 * @returns {Zone | null}
 */
export function findZone(zones, domain) {
  /** @type {Zone | null} */
  let best = null;
  for (const zone of zones) {
    if (domain !== zone.name && !domain.endsWith(`.${zone.name}`)) continue;
    if (best === null || zone.name.length > best.name.length) best = zone;
  }
  return best;
}

/**
 * @typedef {{ kind: "ok" } | { kind: "create" } | { kind: "fix", id: string }
 *   | { kind: "adopt", deleteIds: string[] } | { kind: "conflict", reason: string }} RecordDecision
 */

/**
 * Apa yang harus dilakukan pada record di nama domain app. Alasan bentrok tidak pernah memuat
 * isi record (bisa berupa IP, dan pesan ini masuk log deploy).
 * @param {{ app: string, zoneName: string, records: DnsRecord[], originIp: string, hidden?: (app: string) => boolean, sharing?: string[] }} input
 *   records: semua record di nama domain (tipe apa pun); originIp: isi record origin, atau IP
 *   dari config kalau origin akan dibuat; hidden: apps whose name the reader may not see (default none); sharing: other
 *   apps here that answer a part of this domain, so that the record of one is right for all of them
 * @returns {RecordDecision}
 */
export function decideRecord({ app, zoneName, records, originIp, hidden = () => false, sharing = [] }) {
  const ours = (/** @type {string | null} */ owner) => owner === app || (owner !== null && sharing.includes(owner));
  const address = records.filter((r) => ADDRESS_TYPES.has(r.type));
  if (address.length === 0) return { kind: "create" };

  const owner = address.map((r) => commentOwner(r.comment)).find((o) => o !== null && !ours(o));
  if (owner !== undefined && owner !== null) return { kind: "conflict", reason: hidden(owner) ? "dipakai aplikasi lain" : `dipakai aplikasi "${owner}"` };

  const own = address.find((r) => ours(commentOwner(r.comment)));
  if (own !== undefined && address.length === 1) {
    // Penanda lama atau baru sama-sama benar; fix tidak mengubah penandanya.
    return own.type === "CNAME" && own.content === originName(zoneName) && own.proxied ? { kind: "ok" } : { kind: "fix", id: own.id };
  }

  const only = address[0];
  if (address.length === 1 && only !== undefined && only.type === "A" && only.comment === null && only.content === originIp) {
    return { kind: "adopt", deleteIds: [only.id] };
  }

  const types = [...new Set(address.map((r) => r.type))].sort().join("+");
  return { kind: "conflict", reason: `sudah memiliki record ${types} yang tidak dibuat platform` };
}

/**
 * Domain yang belum punya sertifikat di storage Caddy (<storage>/<issuer>/<domain>/<domain>.crt).
 * @param {PlatformPaths} paths
 * @param {string[]} domains
 * @returns {string[]}
 */
export function missingCertificates(paths, domains) {
  let issuers = [];
  try {
    issuers = fs.readdirSync(paths.caddyCertificates);
  } catch {
    issuers = [];
  }
  return domains.filter((domain) => !issuers.some((issuer) => fs.existsSync(path.join(paths.caddyCertificates, issuer, domain, `${domain}.crt`))));
}

// ---- Orkestrasi (memanggil Cloudflare) ------------------------------------------------------

/** @typedef {{ paths: PlatformPaths, sys: System, cloudflare?: (apiToken: string) => CloudflareClient, nameServers?: import("./dns-wait.js").NameServers }} DnsContext */

/**
 * Which app names on records this space may not read. Two spaces can share a zone. An app of another space that is gone
 * from this server looks like one of another server, so with several spaces only the own names are shown.
 * @param {PlatformPaths} paths
 */
function hiddenApps(paths) {
  const own = readSpaces(paths).length === 1 ? null : appsHere(paths);
  return (/** @type {string} */ app) => own !== null && !own.includes(app);
}

/**
 * The other apps of this space whose active version has the domain too (`paths` in deploy.json).
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {(domain: string) => string[]}
 */
function sharingWith(paths, name) {
  const others = appsHere(paths).flatMap((app) => (app === name ? [] : (readActiveManifest(paths, app) ?? [])));
  return (domain) => others.filter(({ domains }) => domains.includes(domain)).map((manifest) => manifest.name);
}

/**
 * The same, and the apps of this space that were never deployed: the apps of one pull request come up side by side, and
 * the first one makes the record that the others need too. Whether they may share the domain is for `manifestConflicts`.
 * @param {PlatformPaths} paths
 * @param {string} name
 * @returns {(domain: string) => string[]}
 */
export function recordOwners(paths, name) {
  const sharing = sharingWith(paths, name);
  const fresh = appsHere(paths).filter((app) => app !== name && fs.lstatSync(appPaths(paths, app).current, { throwIfNoEntry: false }) === undefined);
  return (domain) => [...sharing(domain), ...fresh];
}

/**
 * Another deployment can have made the same record since it was looked for.
 * @param {CloudflareClient} cf
 * @param {string} zoneId
 * @param {NewRecord} record
 */
async function createOnce(cf, zoneId, record) {
  try {
    await cf.createRecord(zoneId, record);
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    const now = await cf.listRecords(zoneId, { name: record.name });
    if (!now.some(({ type, content, proxied }) => type === record.type && content === record.content && proxied === record.proxied)) throw error;
  }
}

/** dns-setup sets the token of main. @param {PlatformPaths} paths */
export const setupHint = (paths) => (connectionSpace(paths) === MAIN_SPACE ? "sudo shiplite dns-setup" : "hubungkan Cloudflare untuk ruang ini di panel");

/** Pesan untuk log deploy: alamat IPv4 apa pun disamarkan. */
const scrub = (/** @type {string} */ text) => text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>");

/**
 * @param {DnsContext} ctx
 * @param {DnsConfig} config
 */
const clientFor = (ctx, config) => (ctx.cloudflare ?? createCloudflare)(config.apiToken);

/**
 * Record origin.<zone>: belum ada, milik platform (A bertanda), atau milik orang lain.
 * @param {DnsRecord[]} records semua record di nama origin.<zone>
 * @returns {{ kind: "missing" } | { kind: "owned", record: DnsRecord } | { kind: "foreign" }}
 */
export function classifyOrigin(records) {
  const address = records.filter((r) => ADDRESS_TYPES.has(r.type));
  if (address.length === 0) return { kind: "missing" };
  const only = address[0];
  if (address.length === 1 && only !== undefined && only.type === "A" && isOriginComment(only.comment)) return { kind: "owned", record: only };
  return { kind: "foreign" };
}

/** @typedef {{ zone: Zone, originIp: string, createOrigin: boolean }} ZonePlan */

/**
 * Cek satu zone sekali per run: status, mode SSL, dan record origin.
 * @param {CloudflareClient} cf
 * @param {Zone} zone
 * @param {DnsConfig} config
 * @param {string[]} problems
 * @param {string[]} warnings
 * @param {string} option for commands (spaceOption)
 * @returns {Promise<ZonePlan | null>} null = origin bentrok (sudah dicatat di problems)
 */
async function inspectZone(cf, zone, config, problems, warnings, option) {
  if (zone.status !== "active") warnings.push(`zone ${zone.name} berstatus ${zone.status} (nameserver belum diganti?); record tetap dibuat`);

  /** @type {string | null} */
  let mode = null;
  try {
    mode = await cf.sslMode(zone.id);
  } catch (error) {
    if (!(error instanceof CloudflareError) || error.status === 0) throw error;
    warnings.push(`mode SSL zone ${zone.name} tidak dapat dibaca (token perlu izin Zone Settings: Read); pastikan Full (strict)`);
  }
  if (mode === "off" || mode === "flexible") {
    problems.push(`zone ${zone.name}: SSL/TLS masih ${mode === "off" ? "Off" : "Flexible"} (membuat redirect loop); ubah ke Full (strict) di Cloudflare`);
  } else if (mode !== null && mode !== "strict") {
    warnings.push(`zone ${zone.name}: SSL/TLS "${mode}"; disarankan Full (strict)`);
  }

  const origin = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
  if (origin.kind === "foreign") {
    problems.push(`${originName(zone.name)}: sudah ada tetapi tidak dibuat platform (nama ini dipakai platform untuk IP server); hapus terlebih dahulu di Cloudflare`);
    return null;
  }
  if (origin.kind === "missing") return { zone, originIp: config.originIp, createOrigin: true };
  if (origin.record.content !== config.originIp) {
    warnings.push(`${originName(zone.name)} mengarah ke server lain; deploy di sini tidak memindahkan trafik (sudo shiplite dns-origin${option} untuk memindahkan)`);
  }
  return { zone, originIp: origin.record.content, createOrigin: false };
}

/**
 * What the name servers answered for a name before its record was made or repaired: its own record, otherwise a wildcard
 * that covers it. Only for the wait, so it never fails.
 * @param {CloudflareClient} cf
 * @param {Zone} zone
 * @param {string} name
 * @param {DnsRecord[]} own records of that name
 * @returns {Promise<{ before: string[], unclear: boolean }>} unclear: also an answer whose address is not known here
 */
async function oldAnswers(cf, zone, name, own) {
  const isAddress = (/** @type {DnsRecord} */ { type }) => ADDRESS_TYPES.has(type);
  const listed = async (/** @type {string} */ of) => (await cf.listRecords(zone.id, { name: of })).filter(isAddress);
  /** @type {string[]} */
  const before = [];
  let unclear = false;
  const add = (/** @type {DnsRecord} */ { type, content, proxied }) => {
    if (proxied || type === "CNAME") unclear = true;
    else before.push(content);
  };
  try {
    let old = own.filter(isAddress);
    if (old.length === 0) {
      const above = name.slice(0, -zone.name.length).split(".").slice(1); // a.b.<zone>: b
      const wildcards = above.map((_, i) => ["*", ...above.slice(i).filter(Boolean), zone.name].join("."));
      old = (await Promise.all(wildcards.map(listed))).flat();
    }
    for (const record of old) {
      const inZone = record.type === "CNAME" && !record.proxied && findZone([zone], record.content) !== null;
      const targets = inZone ? await listed(record.content) : [];
      for (const answer of targets.length > 0 ? targets : [record]) add(answer);
    }
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    unclear = true;
  }
  return { before, unclear };
}

/**
 * Pastikan setiap domain app yang tidak manual punya CNAME proxied ke origin.<zone>. Semua pemeriksaan dulu, baru
 * menulis: kalau ada yang bentrok, tidak ada yang diubah. Semua domain manual = Cloudflare dan dns.json tidak disentuh.
 * @param {DnsContext} ctx
 * @param {string} name
 * @param {string[]} allDomains
 * @param {{ wait?: boolean }} [opts] wait: until the name servers of the zone know what was created or changed; for a
 *   caller that tells Caddy about these domains next
 * @returns {Promise<boolean>} true = DNS diperiksa/diterapkan; false = belum diatur atau Cloudflare bermasalah
 * @throws {DeployError} kalau ada bentrok (deploy ditolak)
 */
export async function ensureAppDns(ctx, name, allDomains, { wait = false } = {}) {
  const { paths, sys } = ctx;
  const modes = spaceModes(ctx);
  const manual = allDomains.filter((d) => modes[d] === "manual");
  const domains = allDomains.filter((d) => modes[d] !== "manual");
  if (manual.length > 0) sys.log(`[dns] DNS manual, dilewati: ${manual.join(", ")}`);
  if (manual.length > 0 && domains.length === 0) return true;
  const config = readDnsConfig(paths);
  if (config === null) {
    sys.log(`[dns] DNS otomatis belum diatur (${setupHint(paths)})`);
    return false;
  }
  const cf = clientFor(ctx, config);
  /** @type {import("./dns-wait.js").FreshRecord[]} */
  const fresh = [];
  try {
    const zones = await cf.listZones();
    if (zones.length === 0) {
      // Biasanya izin token berubah (Cloudflare menyaring daftar zone, bukan menolak): masalah token, bukan isi DNS.
      sys.log(`[dns] ⚠ token Cloudflare tidak melihat zone apa pun (periksa izin Zone: Read). DNS tidak diperiksa; ulangi dengan sudo shiplite dns-sync ${name}`);
      return false;
    }
    /** @type {string[]} */
    const problems = [];
    /** @type {string[]} */
    const warnings = [];
    /** @type {Map<string, ZonePlan | null>} */
    const zonePlans = new Map();
    const sharing = recordOwners(paths, name);
    /** @typedef {{ before: string[], unclear: boolean }} Old */
    /** @type {{ domain: string, zone: Zone, decision: RecordDecision, old: Old }[]} */
    const plans = [];
    // A zone that is not active has other name servers on the internet: waiting for these would prove nothing.
    const waitsIn = (/** @type {Zone} */ { status, nameServers = [] }) => wait && status === "active" && nameServers.length > 0;
    const written = (/** @type {Zone} */ zone, /** @type {string} */ record, /** @type {Old} */ old) => {
      if (waitsIn(zone)) fresh.push({ name: record, nameServers: zone.nameServers ?? [], ...old });
    };
    /** @returns {Promise<Old>} */
    const oldOf = async (/** @type {Zone} */ zone, /** @type {string} */ record, /** @type {DnsRecord[]} */ own) =>
      waitsIn(zone) ? oldAnswers(cf, zone, record, own) : { before: [], unclear: false };

    for (const domain of domains) {
      const zone = findZone(zones, domain);
      if (zone === null) {
        problems.push(
          `${domain}: zone belum ada di akun Cloudflare (tambahkan domainnya di Cloudflare, lalu ganti nameserver di registrar; ` +
            `jika DNS-nya diatur sendiri: sudo shiplite dns-manual ${domain}${spaceOption(paths)})`,
        );
        continue;
      }
      if (domain === originName(zone.name)) {
        problems.push(`${domain}: nama ini dipakai platform untuk IP server; pakai nama lain`);
        continue;
      }
      if (!zonePlans.has(zone.id)) zonePlans.set(zone.id, await inspectZone(cf, zone, config, problems, warnings, spaceOption(paths)));
      const zonePlan = zonePlans.get(zone.id);
      if (!zonePlan) continue;
      const records = await cf.listRecords(zone.id, { name: domain });
      const decision = decideRecord({
        app: name,
        zoneName: zone.name,
        records,
        originIp: zonePlan.originIp,
        hidden: hiddenApps(paths),
        sharing: sharing(domain),
      });
      if (decision.kind === "conflict") problems.push(`${domain}: ${decision.reason}; hapus atau ubah terlebih dahulu di Cloudflare`);
      else if (decision.kind === "create" || decision.kind === "fix") plans.push({ domain, zone, decision, old: await oldOf(zone, domain, records) });
      // Adopted: the old record leads to this server too, so an answer through Cloudflare is as good as the new one.
      else plans.push({ domain, zone, decision, old: { before: records.map(({ content }) => content), unclear: false } });
    }

    for (const warning of warnings) sys.log(`[dns] ⚠ ${scrub(warning)}`);
    if (problems.length > 0) throw new DeployError(scrub(`DNS ditolak:\n  - ${problems.join("\n  - ")}`));

    for (const zonePlan of zonePlans.values()) {
      if (!zonePlan?.createOrigin) continue;
      const origin = originName(zonePlan.zone.name);
      const old = await oldOf(zonePlan.zone, origin, []);
      await createOnce(cf, zonePlan.zone.id, { type: "A", name: origin, content: config.originIp, proxied: true, comment: ORIGIN_COMMENT });
      sys.log(`[dns] ${origin}: dibuat (A ke IP server ini)`);
      written(zonePlan.zone, origin, old);
    }
    let changed = 0;
    for (const { domain, zone, decision, old } of plans) {
      const target = originName(zone.name);
      /** @type {NewRecord} */
      const cname = { type: "CNAME", name: domain, content: target, proxied: true, comment: appComment(name) };
      if (decision.kind === "create") {
        await createOnce(cf, zone.id, cname);
        sys.log(`[dns] ${domain}: dibuat (CNAME → ${target})`);
      } else if (decision.kind === "fix") {
        // Tanpa comment: penanda yang sudah ada (baru atau lama) dipertahankan.
        await cf.updateRecord(zone.id, decision.id, { content: target, proxied: true });
        sys.log(`[dns] ${domain}: diperbaiki (CNAME → ${target}, proxied)`);
      } else if (decision.kind === "adopt") {
        await cf.replaceRecords(zone.id, decision.deleteIds, [cname]);
        sys.log(`[dns] ${domain}: diambil alih (A manual → CNAME ${target})`);
      } else {
        continue;
      }
      changed += 1;
      written(zone, domain, old);
    }
    if (changed === 0) sys.log(`[dns] ${domains.length} domain sudah benar`);
    await waitForRecords(sys, fresh, ctx.nameServers);
    return true;
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    sys.log(`[dns] ⚠ ${scrub(error.message)}. DNS tidak diperiksa; ulangi dengan sudo shiplite dns-sync ${name}`);
    await waitForRecords(sys, fresh, ctx.nameServers); // what was made before it failed
    return false;
  }
}

/**
 * Hapus record milik app yang domainnya tidak ada lagi di keepDomains ([] = semua, untuk remove). A record that another
 * app of the space still needs becomes that app's.
 * Hanya dilakukan di zone yang origin-nya mengarah ke server ini: server lain yang sedang melayani
 * trafik tidak boleh kehilangan record-nya. Record di nama domain manual tidak pernah dihapus, walau berpenanda app ini.
 * @param {DnsContext} ctx
 * @param {string} name
 * @param {string[] | null} wanted keepDomains; null = the app is being removed, so nothing can be run for it afterwards
 * Semua domain yang diketahui (keepDomains dan before) manual = tidak ada panggilan Cloudflare.
 * @param {string[]} [before] domain sebelum perubahan ini: yang otomatis dan sudah dilepas tetap dibersihkan walau
 *   semua yang tersisa manual
 * @returns {Promise<boolean>} false = belum diatur atau Cloudflare bermasalah; for an app that is being removed also: a
 *   record stays because the zone points to another server
 */
export async function pruneAppDns(ctx, name, wanted, before = []) {
  const keepDomains = wanted ?? [];
  const { paths, sys } = ctx;
  const modes = spaceModes(ctx);
  const known = [...keepDomains, ...before];
  if (known.length > 0 && known.every((d) => modes[d] === "manual")) return true;
  /** @param {string} message */
  const failed = (message) => {
    const dropped = before.filter((d) => modes[d] !== "manual" && !keepDomains.includes(d));
    // dns-sync tidak memanggil Cloudflare kalau semua domain yang tersisa manual (atau tidak ada).
    const byHand = dropped.length > 0 && keepDomains.every((d) => modes[d] === "manual");
    if (wanted === null) {
      sys.log(`[dns] ⚠ ${scrub(message)}. Record ${name} belum dihapus; hapus sendiri di Cloudflare: record dengan komentar "${appComment(name)}"`);
      return false;
    }
    const retry = byHand ? `hapus sendiri di Cloudflare: ${dropped.join(", ")}` : `ulangi dengan sudo shiplite dns-sync ${name}`;
    sys.log(`[dns] ⚠ ${scrub(message)}. Record lama ${name} belum dibersihkan; ${retry}`);
    return false;
  };
  /** @type {DnsConfig | null} */
  let config;
  try {
    config = readDnsConfig(paths);
  } catch (error) {
    // App-nya sudah aktif (atau sedang dihapus): dns.json rusak tidak boleh menggagalkannya di sini.
    if (!(error instanceof DeployError)) throw error;
    return failed(error.message);
  }
  if (config === null) return false;
  const cf = clientFor(ctx, config);
  let left = false;
  const sharing = sharingWith(paths, name);
  try {
    for (const zone of await cf.listZones()) {
      // Penanda baru dan lama (dua filter yang tidak bertumpuk). Filter comment Cloudflare tidak peka huruf
      // besar/kecil: cek ulang persis di sini.
      /** @type {DnsRecord[]} */
      const owned = [];
      for (const prefix of APP_COMMENT_PREFIXES) owned.push(...(await cf.listRecords(zone.id, { comment: `${prefix}${name}` })));
      const stale = owned.filter((r) => commentOwner(r.comment) === name && !keepDomains.includes(r.name) && modes[r.name] !== "manual");
      if (stale.length === 0) continue;
      const origin = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
      const active = origin.kind === "owned" && origin.record.content === config.originIp;
      for (const record of stale) {
        const [heir] = sharing(record.name);
        if (heir !== undefined) {
          await cf.updateRecord(zone.id, record.id, { comment: appComment(heir) });
          sys.log(`[dns] ${record.name}: dipertahankan untuk ${heir}`);
        } else if (active) {
          await cf.deleteRecord(zone.id, record.id);
          sys.log(`[dns] ${record.name}: dihapus (tidak dipakai ${name} lagi)`);
        } else {
          left = true;
          sys.log(`[dns] ⚠ ${record.name} tidak dihapus: server ini bukan origin aktif zone ${zone.name}`);
        }
      }
    }
    return wanted !== null || !left;
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    return failed(error.message);
  }
}

// ---- Untuk perintah admin (boleh menampilkan IP: hanya di terminal server) -------------------

/**
 * @param {DnsContext} ctx
 * @returns {{ config: DnsConfig, cf: CloudflareClient }}
 */
function requireDns(ctx) {
  const config = readDnsConfig(ctx.paths);
  if (config === null) throw new DeployError(`DNS otomatis belum diatur: ${setupHint(ctx.paths)}`);
  return { config, cf: clientFor(ctx, config) };
}

/**
 * @typedef {{ zoneId: string, zone: string, recordId: string, from: string, to: string, apps: string[], manual: string[] }} OriginMove
 *   apps: app pemilik record di zone itu (ikut pindah bersama origin), tanpa menghitung domain manual, and without apps
 *   of another space on this server
 *   manual: domain manual yang record lama buatan platform masih ke origin itu, jadi ikut pindah; also without those of
 *   another space
 */

/**
 * Origin milik platform yang belum mengarah ke server ini (untuk cutover).
 * @param {DnsContext} ctx
 * @returns {Promise<OriginMove[]>}
 */
export async function planOriginMoves(ctx) {
  const { config, cf } = requireDns(ctx);
  const modes = spaceModes(ctx);
  const own = appsHere(ctx.paths);
  const isTheirs = (/** @type {string} */ app) => isRegistered(ctx.paths, app) && !own.includes(app);
  const ownModes = spaceModes(ctx, { own: true });
  /** @type {OriginMove[]} */
  const moves = [];
  for (const zone of await cf.listZones()) {
    const origin = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
    if (origin.kind === "owned" && origin.record.content !== config.originIp) {
      // Record app berpenanda baru dan lama: dua filter awalan (tidak bertumpuk), dicek ulang persis.
      /** @type {DnsRecord[]} */
      const owned = [];
      for (const prefix of APP_COMMENT_PREFIXES) owned.push(...(await cf.listRecords(zone.id, { commentPrefix: prefix })));
      const apps = [...new Set(owned.filter((r) => modes[r.name] !== "manual").flatMap((r) => commentOwner(r.comment) ?? []))].filter((app) => !isTheirs(app)).sort();
      const manual = owned.filter((r) => ownModes[r.name] === "manual" && r.type === "CNAME" && r.content === originName(zone.name)).map((r) => r.name);
      moves.push({ zoneId: zone.id, zone: zone.name, recordId: origin.record.id, from: origin.record.content, to: config.originIp, apps, manual });
    }
  }
  return moves;
}

/**
 * Teks rencana pemindahan origin, untuk terminal dan log pekerjaan.
 * @param {OriginMove[]} moves
 * @returns {string[]}
 */
export function originMoveLines(moves) {
  const manual = moves.flatMap((m) => m.manual);
  return [
    ...moves.map((m) => `${originName(m.zone)}: ${m.from} → ${m.to}`),
    ...(manual.length > 0 ? [`! Domain manual ini ikut pindah, karena record lamanya masih ke origin (sertifikatnya tidak diperiksa): ${manual.join(", ")}`] : []),
  ];
}

/** @type {Record<RecordDecision["kind"], string>} */
const DECISION_LABEL = { ok: "ok", create: "belum ada", fix: "perlu diperbaiki", adopt: "manual (dapat diambil alih)", conflict: "bentrok" };

/** @typedef {{ kind: "missing" | "foreign" | "here" | "elsewhere", ip: string | null }} OriginView */
/** @typedef {{ domain: string, app: string, state: RecordDecision["kind"], reason: string | null }} DomainView */
/**
 * @typedef {object} ZoneView
 * @property {string} name
 * @property {string} status
 * @property {string | null} ssl null = tidak terbaca
 * @property {OriginView} origin
 * @property {DomainView[]} domains
 */
/** @typedef {{ domain: string, app: string }} AppDomain */
/**
 * @typedef {{ originIp: string, zones: ZoneView[], outside: AppDomain[], manual: AppDomain[], zoneNames: string[] | null }} DnsStatus
 *   zones: only zones with an automatic app domain; zoneNames: every zone the token can reach, null = unknown
 */

const MAX_ZONE_NAMES = 1000;

/**
 * Zones the token can reach. With only manual domains nothing else needs Cloudflare, so its failure is not an error.
 * @param {CloudflareClient} cf
 * @param {boolean} optional
 * @returns {Promise<Zone[] | null>}
 */
async function reachableZones(cf, optional) {
  try {
    return await cf.listZones();
  } catch (error) {
    if (optional && error instanceof CloudflareError) return null;
    throw error;
  }
}

/**
 * Kondisi DNS: origin per zone, status tiap domain app aktif, domain yang zone-nya di luar akun, dan domain manual
 * (tidak ditanyakan ke Cloudflare). Hanya membaca. Only for the apps that use the connections in ctx.paths.
 * @param {DnsContext} ctx
 * @returns {Promise<DnsStatus>}
 */
export async function dnsStatusView(ctx) {
  const { config, cf } = requireDns(ctx);
  const modes = spaceModes(ctx);
  const hidden = hiddenApps(ctx.paths);
  const all = appsHere(ctx.paths).flatMap((app) => (readActiveManifest(ctx.paths, app)?.domains ?? []).map((domain) => ({ domain, app })));
  const manual = all.filter(({ domain }) => modes[domain] === "manual");
  const automatic = all.filter(({ domain }) => modes[domain] !== "manual");
  const reachable = await reachableZones(cf, manual.length > 0 && automatic.length === 0);
  const zones = reachable ?? [];
  const zoneNames = reachable && [...new Set(reachable.map((zone) => zone.name))].filter((name) => DOMAIN_RE.test(name)).slice(0, MAX_ZONE_NAMES);
  /** @type {Map<string, { zone: Zone, items: AppDomain[] }>} */
  const byZone = new Map();
  /** @type {AppDomain[]} */
  const outside = [];
  for (const item of automatic) {
    const zone = findZone(zones, item.domain);
    if (zone === null) {
      outside.push(item);
      continue;
    }
    const entry = byZone.get(zone.id) ?? { zone, items: [] };
    entry.items.push(item);
    byZone.set(zone.id, entry);
  }

  /** @type {ZoneView[]} */
  const views = [];
  for (const { zone, items } of byZone.values()) {
    const found = classifyOrigin(await cf.listRecords(zone.id, { name: originName(zone.name) }));
    /** @type {OriginView} */
    const origin =
      found.kind === "owned"
        ? { kind: found.record.content === config.originIp ? "here" : "elsewhere", ip: found.record.content }
        : { kind: found.kind, ip: null };
    /** @type {string | null} */
    let ssl = null;
    try {
      ssl = await cf.sslMode(zone.id);
    } catch (error) {
      if (!(error instanceof CloudflareError) || error.status === 0) throw error;
    }
    const originIp = origin.ip ?? config.originIp;
    /** @type {DomainView[]} */
    const domains = [];
    for (const { app, domain } of items) {
      const decision = decideRecord({ app, zoneName: zone.name, records: await cf.listRecords(zone.id, { name: domain }), originIp, hidden, sharing: recordOwners(ctx.paths, app)(domain) });
      domains.push({ domain, app, state: decision.kind, reason: decision.kind === "conflict" ? decision.reason : null });
    }
    views.push({ name: zone.name, status: zone.status, ssl, origin, domains });
  }
  return { originIp: config.originIp, zones: views, outside, manual, zoneNames };
}

/**
 * Teks `shiplite dns-status`, dari dnsStatusView.
 * @param {DnsContext} ctx
 * @returns {Promise<string[]>}
 */
export async function dnsStatusLines(ctx) {
  const { zones, outside, manual } = await dnsStatusView(ctx);
  if (zones.length === 0 && outside.length === 0 && appsHere(ctx.paths).every((app) => readActiveManifest(ctx.paths, app) === null)) {
    return ["Belum ada aplikasi yang di-deploy."];
  }

  /** @type {string[]} */
  const lines = [];
  for (const zone of zones) {
    const { kind, ip } = zone.origin;
    const originText =
      kind === "missing"
        ? "belum ada"
        : kind === "foreign"
          ? "bentrok (bukan buatan platform)"
          : `${ip} (${kind === "here" ? "server ini" : "server lain"})`;
    lines.push(`${originName(zone.name)}: ${originText} · SSL ${zone.ssl ?? "tidak terbaca"} · zone ${zone.status}`);
    for (const { domain, app, state, reason } of zone.domains) {
      lines.push(`  ${domain} (${app}): ${state === "conflict" ? `bentrok: ${reason}` : DECISION_LABEL[state]}`);
    }
  }
  return [
    ...lines,
    ...outside.map(({ domain, app }) => `${domain} (${app}): zone belum ada di akun Cloudflare`),
    ...manual.map(({ domain, app }) => `${domain} (${app}): manual`),
  ];
}
