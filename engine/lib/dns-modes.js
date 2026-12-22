// @ts-check
// DNS mode per domain: "auto" (managed through Cloudflare) or "manual" (managed by the user, never read, created or
// deleted by the platform). Only the user changes a mode: removing an app keeps it, so records the user made are not
// taken over when that app is installed again. A domain without a mode counts as automatic. A missing file = no modes;
// a broken file is always an error, never read as "all automatic".
// dns.js imports this file and the other way round: do not use its imports outside functions.
import { Resolver } from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readDnsConfig } from "./dns.js";
import { DeployError } from "./errors.js";
import { withLock } from "./lock.js";
import { DOMAIN_RE } from "./manifest.js";
import { detectIp, PANEL_NAME, panelDomains, readPanelState } from "./panel.js";
import { listAppNames, readActiveManifest } from "./registry.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {"auto" | "manual"} DnsMode */
/** @typedef {{ paths: PlatformPaths, sys: System }} Context */

/** @param {unknown} mode @returns {mode is DnsMode} */
const isMode = (mode) => mode === "auto" || mode === "manual";

/**
 * @param {PlatformPaths} paths
 * @returns {Record<string, DnsMode>} {} = no file yet
 * @throws {DeployError} broken or unreadable file; the message names its path
 */
export function readDnsModes(paths) {
  const broken = (/** @type {string} */ why) => new DeployError(`mode DNS rusak: ${paths.dnsModes} ${why}; perbaiki isinya`);
  let text;
  try {
    text = fs.readFileSync(paths.dnsModes, "utf8");
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code === "ENOENT") return {};
    throw broken(`tidak bisa dibaca (${code})`);
  }
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw broken("bukan JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw broken("bukan objek domain dan mode");
  for (const [domain, mode] of Object.entries(raw)) {
    if (!DOMAIN_RE.test(domain) || !isMode(mode)) throw broken("berisi domain atau mode yang tidak valid");
  }
  return /** @type {Record<string, DnsMode>} */ (raw);
}

/**
 * Read, change and write atomically inside the lock: the terminal and panel jobs can write at the same time.
 * @param {Context} ctx
 * @param {(modes: Record<string, DnsMode>) => void} edit
 */
async function updateDnsModes({ paths, sys }, edit) {
  fs.mkdirSync(path.dirname(paths.dnsModesLock), { recursive: true, mode: 0o700 });
  const busy = () => "mode DNS sedang diubah proses lain; coba lagi nanti";
  await withLock(paths.dnsModesLock, "dns", { sys, waitMs: 10_000, busy }, async () => {
    const modes = readDnsModes(paths);
    edit(modes);
    fs.mkdirSync(path.dirname(paths.dnsModes), { recursive: true, mode: 0o700 });
    const tmp = `${paths.dnsModes}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(modes, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, paths.dnsModes);
  });
}

/** @param {string} domain */
function checkDomain(domain) {
  if (typeof domain !== "string" || !DOMAIN_RE.test(domain)) {
    throw new DeployError(`domain "${domain}" bukan nama domain yang valid (huruf kecil, mis. toko.contoh.com)`);
  }
}

/** The panel can store a mode for any name, so their number is limited. */
const MAX_MODES = 500;

/**
 * @param {Context} ctx
 * @param {string} domain
 * @param {DnsMode} mode
 * @returns {Promise<void>}
 */
export async function setDnsMode(ctx, domain, mode) {
  checkDomain(domain);
  if (!isMode(mode)) throw new DeployError("mode DNS harus auto atau manual");
  await updateDnsModes(ctx, (modes) => {
    if (!Object.hasOwn(modes, domain) && Object.keys(modes).length >= MAX_MODES) {
      throw new DeployError(`mode DNS disimpan untuk paling banyak ${MAX_MODES} domain; hapus domain yang tidak dipakai lagi dari ${ctx.paths.dnsModes}`);
    }
    modes[domain] = mode;
  });
}

/** Domains of all active apps, including the panel's domains (from panel.json). @param {PlatformPaths} paths @returns {string[]} */
export const appDomains = (paths) =>
  listAppNames(paths).flatMap((app) => (app === PANEL_NAME ? panelDomains(paths) : (readActiveManifest(paths, app)?.domains ?? [])));

/**
 * Make every domain that is still automatic manual: domains of active apps without a mode, and domains stored as auto.
 * @param {Context} ctx
 * @returns {Promise<string[]>} the domains that changed
 */
export async function makeAllManual(ctx) {
  /** @type {string[]} */
  let changed = [];
  await updateDnsModes(ctx, (modes) => {
    changed = [...new Set([...appDomains(ctx.paths), ...Object.keys(modes)])].filter((domain) => modes[domain] !== "manual").sort();
    for (const domain of changed) modes[domain] = "manual";
  });
  return changed;
}

// ---- Checking the records of manual domains --------------------------------------------------

/** Public resolvers of Cloudflare and Google, by address: the cache of this server's resolver has no say. */
const RESOLVERS = ["1.1.1.1", "8.8.8.8"];
const DNS_TIMEOUT_MS = 5000;

/** @typedef {(server: string, type: "A" | "AAAA", domain: string) => Promise<string[]>} ResolveDns */

/** @type {ResolveDns} */
async function askResolver(server, type, domain) {
  const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
  resolver.setServers([server]);
  return type === "A" ? resolver.resolve4(domain) : resolver.resolve6(domain);
}

/**
 * @typedef {object} CheckContext
 * @property {PlatformPaths} paths
 * @property {() => Promise<string>} [detectIp]
 * @property {typeof fetch} [fetch] for detecting the public IP
 * @property {ResolveDns} [resolveDns] a query to one resolver (replaced in tests)
 * @property {number} [dnsTimeoutMs] default 5000
 * @property {() => Record<string, os.NetworkInterfaceInfo[] | undefined>} [networkInterfaces] default os.networkInterfaces (replaced in tests)
 */

/**
 * Answers of all resolvers combined: one of them may still hold an old answer.
 * @param {CheckContext} ctx
 * @param {"A" | "AAAA"} type
 * @param {string} domain
 * @returns {Promise<string[] | null>} [] = no record; null = no resolver answered
 */
async function lookup(ctx, type, domain) {
  const resolve = ctx.resolveDns ?? askResolver;
  const answers = await Promise.all(
    RESOLVERS.map(async (server) => {
      /** @type {NodeJS.Timeout | undefined} */
      let timer;
      /** @type {Promise<null>} */
      const silent = new Promise((done) => {
        timer = setTimeout(() => done(null), ctx.dnsTimeoutMs ?? DNS_TIMEOUT_MS);
      });
      try {
        return await Promise.race([resolve(server, type, domain), silent]);
      } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
        return code === "ENOTFOUND" || code === "ENODATA" ? [] : null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const known = answers.filter((answer) => answer !== null);
  return known.length === 0 ? null : [...new Set(known.flat())];
}

/** Stored IP of this server (dns.json, then panel.json); broken files are skipped. @param {PlatformPaths} paths */
function storedIp(paths) {
  for (const read of [() => readDnsConfig(paths)?.originIp, () => readPanelState(paths)?.ip]) {
    try {
      const ip = read();
      if (ip) return ip;
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
    }
  }
  return null;
}

/**
 * Whether the records of a manual domain point to this server. "elsewhere" is not necessarily wrong: a domain behind a
 * CDN or the Cloudflare proxy does answer with another address. "ipv6": an AAAA record that is not this server's.
 * "unknown": the resolvers do not answer.
 * @param {CheckContext} ctx
 * @param {string} domain
 * @returns {Promise<{ state: "ok" | "missing" | "elsewhere" | "ipv6" | "unknown", a: string[], aaaa: string[], expected: string }>}
 */
export async function checkManualDomain(ctx, domain) {
  checkDomain(domain);
  const expected = storedIp(ctx.paths) ?? (await detectIp(ctx));
  const [a, aaaa] = await Promise.all([lookup(ctx, "A", domain), lookup(ctx, "AAAA", domain)]);
  const own = Object.values((ctx.networkInterfaces ?? os.networkInterfaces)()).flatMap((list) => (list ?? []).map((i) => i.address));
  const wrongV6 = (aaaa ?? []).some((ip) => !own.includes(ip));
  /** @returns {"ok" | "missing" | "elsewhere" | "ipv6" | "unknown"} */
  const stateOf = () => {
    if (a === null) return "unknown";
    if (a.some((ip) => ip !== expected)) return "elsewhere";
    if (wrongV6) return "ipv6";
    if (a.length === 0) return "missing";
    return aaaa === null ? "unknown" : "ok";
  };
  return { state: stateOf(), a: a ?? [], aaaa: aaaa ?? [], expected };
}
