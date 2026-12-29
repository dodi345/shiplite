// @ts-check
// DNS mode per domain: "auto" (managed through Cloudflare) or "manual" (managed by the user, never read, created or
// deleted by the platform). Only the user changes a mode: removing an app keeps it, so records the user made are not
// taken over when that app is installed again. A domain without a mode counts as automatic. A missing file = no modes;
// a broken file is always an error, never read as "all automatic".
// With several spaces every space has its own modes, and the one that serves a domain decides: anybody can store a mode for
// a name that nobody serves, so it must not count for the space that will really use it. See spaceModes.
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
import { readActiveManifest } from "./registry.js";
import { domainClash, servingSpaces } from "./space-domains.js";
import { appsHere, connectionSpace, MAIN_SPACE, readSpaces } from "./spaces.js";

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
    throw broken(`tidak dapat dibaca (${code})`);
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
 * holders: whose the mode in dnsModes is; no entry = main, null = nobody. waiting: modes that other spaces chose for the
 * same domain, per space; they count as soon as that space serves it. In the file `waiting` is a key next to the domains,
 * which always have a dot.
 * @typedef {{ holders: Record<string, string | null>, waiting: Record<string, Record<string, DnsMode>> }} ModeOwners
 */

/** space: set for a request from the panel or a job in a space, which its members can read. @typedef {{ paths: PlatformPaths, space?: string | null }} Reader */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * @param {Reader} ctx
 * @returns {ModeOwners} empty = no file: written by 0.5, or all of main
 * @throws {DeployError} broken or unreadable file; the message names its path, except to members of a space
 */
function readModeOwners({ paths, space }) {
  const broken = () =>
    new DeployError(typeof space === "string" ? "pemilik mode DNS tidak dapat dibaca; hubungi pengelola server (sudo shiplite check)" : `pemilik mode DNS rusak: ${paths.dnsModeSpaces}; perbaiki isinya`);
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(paths.dnsModeSpaces, "utf8"));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return { holders: {}, waiting: {} };
    throw broken();
  }
  if (!isRecord(raw)) throw broken();
  const { waiting = {}, ...holders } = raw;
  if (!Object.values(holders).every((id) => id === null || typeof id === "string")) throw broken();
  if (!isRecord(waiting) || !Object.values(waiting).every((modes) => isRecord(modes) && Object.values(modes).every(isMode))) throw broken();
  return /** @type {ModeOwners} */ ({ holders, waiting });
}

/** @param {ModeOwners} owners as in the file */
const ownersFile = ({ holders, waiting }) => ({ ...holders, ...(Object.keys(waiting).length === 0 ? {} : { waiting }) });

/**
 * @param {Reader} ctx
 * @param {ModeOwners} owners
 * @returns {(domain: string) => string | null} whose the mode in dnsModes is; with one space everything is main's
 */
function holderOf({ paths }, { holders }) {
  const ids = readSpaces(paths).map((space) => space.id);
  if (ids.length === 1) return () => MAIN_SPACE;
  return (domain) => {
    const stored = Object.hasOwn(holders, domain) ? (holders[domain] ?? null) : MAIN_SPACE;
    return stored !== null && ids.includes(stored) ? stored : null;
  };
}

/**
 * Whose the mode of a domain is: the space that serves the domain, else the one that stored the mode first. Everything is
 * main's on a server with one space.
 * @param {Reader} ctx
 * @returns {(domain: string) => string | null} null = nobody's: its space was removed, or it cannot be determined
 * @throws {DeployError} broken file of owners
 */
export function modeSpaces(ctx) {
  const holder = holderOf(ctx, readModeOwners(ctx));
  if (readSpaces(ctx.paths).length === 1) return holder;
  const serving = servingSpaces(ctx.paths);
  return (domain) => serving.get(domain) ?? (serving.has(domain) ? null : holder(domain));
}

/**
 * The modes as one space chose them, whoever serves the domains.
 * @param {Reader} ctx
 * @param {string} space
 * @param {Record<string, DnsMode>} modes from readDnsModes
 * @param {ModeOwners} owners
 * @returns {(domain: string) => DnsMode | undefined} a mode that is nobody's counts for a space without its own
 */
function chosenBy(ctx, space, modes, owners) {
  const holder = holderOf(ctx, owners);
  return (domain) => {
    const whose = holder(domain);
    if (whose === space) return modes[domain];
    return owners.waiting[domain]?.[space] ?? (whose === null ? modes[domain] : undefined);
  };
}

/**
 * The modes that hold for the space whose connections ctx.paths has: for a domain that is served those of the space that
 * serves it, for any other domain its own.
 * @param {Reader} ctx
 * @param {{ own?: boolean }} [opts] own: only what this space chose itself, or decides because it serves the domain
 * @returns {Record<string, DnsMode>}
 * @throws {DeployError} broken or unreadable file
 */
export function spaceModes(ctx, { own = false } = {}) {
  const modes = readDnsModes(ctx.paths);
  if (readSpaces(ctx.paths).length === 1) return modes;
  const owners = readModeOwners(ctx);
  const space = connectionSpace(ctx.paths);
  const serving = servingSpaces(ctx.paths);
  const holder = holderOf(ctx, owners);
  /** One for each space: making it reads a file. @type {Map<string, ReturnType<typeof chosenBy>>} */
  const choices = new Map();
  /** @type {Record<string, DnsMode>} */
  const result = {};
  for (const domain of new Set([...Object.keys(modes), ...Object.keys(owners.waiting)])) {
    const server = serving.get(domain);
    const decides = server ?? space;
    if (own && (serving.has(domain) ? server !== space : holder(domain) === null)) continue;
    const choice = choices.get(decides) ?? chosenBy(ctx, decides, modes, owners);
    choices.set(decides, choice);
    const mode = choice(domain);
    if (mode !== undefined) result[domain] = mode;
  }
  return result;
}

/**
 * The mode a domain gets when its app moves from one space to another. Asked again after an interruption, the mode may
 * have been stored already (moveModes): then it is the target's.
 * @param {Reader} ctx with the paths of the target
 * @param {string} from
 * @param {Record<string, DnsMode>} modes
 * @param {ModeOwners} owners
 * @returns {(domain: string) => DnsMode | undefined}
 */
function movedMode(ctx, from, modes, owners) {
  const before = chosenBy(ctx, from, modes, owners);
  const after = chosenBy(ctx, connectionSpace(ctx.paths), modes, owners);
  return (domain) => before(domain) ?? after(domain);
}

/**
 * The modes that the domains of a moving app have, and keep unless they become manual.
 * @param {Reader} ctx with the paths of the target
 * @param {string} from
 * @returns {(domain: string) => DnsMode | undefined}
 * @throws {DeployError} broken or unreadable file
 */
export const movingModes = (ctx, from) => movedMode(ctx, from, readDnsModes(ctx.paths), readModeOwners(ctx));

/** @param {string} file @param {unknown} value */
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * Read, change and write atomically inside the lock: the terminal and panel jobs can write at the same time.
 * @param {Context & Reader} ctx
 * @param {(modes: Record<string, DnsMode>, owners: ModeOwners) => void} edit
 */
async function updateDnsModes(ctx, edit) {
  const { paths, sys } = ctx;
  fs.mkdirSync(path.dirname(paths.dnsModesLock), { recursive: true, mode: 0o700 });
  const busy = () => "mode DNS sedang diubah proses lain; coba lagi nanti";
  await withLock(paths.dnsModesLock, "dns", { sys, waitMs: 10_000, busy }, async () => {
    const modes = readDnsModes(paths);
    const owners = readModeOwners(ctx);
    const before = JSON.stringify(ownersFile(owners));
    edit(modes, owners);
    // Owners first: one without a mode has no meaning, a mode without one would be main's.
    if (JSON.stringify(ownersFile(owners)) !== before) writePrivate(paths.dnsModeSpaces, ownersFile(owners));
    writePrivate(paths.dnsModes, modes);
  });
}

/** @param {ModeOwners} owners @param {string} domain @param {string | null} space */
function setHolder({ holders }, domain, space) {
  if (space === MAIN_SPACE) delete holders[domain];
  else holders[domain] = space;
}

/** @param {ModeOwners} owners @param {string} domain @param {string} space */
function stopWaiting({ waiting }, domain, space) {
  delete waiting[domain]?.[space];
  if (Object.keys(waiting[domain] ?? {}).length === 0) delete waiting[domain];
}

/**
 * Store the choice of a space. In dnsModes when it serves the domain, or when no other space has a mode there; the choice
 * of the other space is kept.
 * @param {Reader} ctx
 * @param {Record<string, DnsMode>} modes
 * @param {ModeOwners} owners
 * @param {{ domain: string, mode: DnsMode | undefined, space: string, serves: boolean }} choice mode undefined: none
 */
function choose(ctx, modes, owners, { domain, mode, space, serves }) {
  const holder = Object.hasOwn(modes, domain) ? holderOf(ctx, owners)(domain) : null;
  const old = modes[domain];
  if (holder !== null && holder !== space && old !== undefined) {
    if (!serves) {
      if (mode !== undefined) (owners.waiting[domain] ??= {})[space] = mode;
      return;
    }
    (owners.waiting[domain] ??= {})[holder] = old;
  }
  stopWaiting(owners, domain, space);
  setHolder(owners, domain, space);
  if (mode === undefined) delete modes[domain];
  else modes[domain] = mode;
}

/** @param {string} domain */
function checkDomain(domain) {
  if (typeof domain !== "string" || !DOMAIN_RE.test(domain)) {
    throw new DeployError(`domain "${domain}" bukan nama domain yang valid (huruf kecil, misalnya toko.contoh.com)`);
  }
}

/** The panel can store a mode for any name, so their number is limited in every space. */
const MAX_MODES = 500;

/**
 * For the space whose connections ctx.paths has. A mode that another space stored for the same domain stays as it is.
 * @param {Context & Reader} ctx
 * @param {string} domain
 * @param {DnsMode} mode
 * @returns {Promise<void>}
 * @throws {DeployError} also when the domain is related to one that another space serves
 */
export async function setDnsMode(ctx, domain, mode) {
  const { paths } = ctx;
  checkDomain(domain);
  const clash = appDomains(paths).includes(domain) ? null : domainClash(paths, null, domain);
  if (clash !== null) throw new DeployError(clash);
  await writeMode(ctx, domain, mode, () => connectionSpace(paths));
}

/**
 * setDnsMode for the terminal, where every domain on the server can be set. It stays with the space it belongs to.
 * @param {Context} ctx
 * @param {string} domain
 * @param {DnsMode} mode
 * @returns {Promise<void>}
 */
export async function storeDnsMode(ctx, domain, mode) {
  checkDomain(domain);
  await writeMode(ctx, domain, mode, () => modeSpaces(ctx)(domain));
}

/**
 * @param {Context & Reader} ctx
 * @param {string} domain
 * @param {DnsMode} mode
 * @param {() => string | null} whose the space that chooses, asked inside the lock; null = a mode that is nobody's
 */
async function writeMode(ctx, domain, mode, whose) {
  if (!isMode(mode)) throw new DeployError("mode DNS harus auto atau manual");
  await updateDnsModes(ctx, (modes, owners) => {
    const space = whose();
    if (space === null) {
      modes[domain] = mode;
      setHolder(owners, domain, null);
      return;
    }
    const holder = holderOf(ctx, owners);
    const stored = Object.keys(modes).filter((name) => holder(name) === space);
    const waiting = Object.keys(owners.waiting).filter((name) => owners.waiting[name]?.[space] !== undefined);
    if (![...stored, ...waiting].includes(domain) && stored.length + waiting.length >= MAX_MODES) {
      const wayOut = typeof ctx.space === "string" ? "di setiap ruang; hubungi pengelola server untuk menghapus yang tidak dipakai lagi" : `di setiap ruang; hapus domain yang tidak dipakai lagi dari ${ctx.paths.dnsModes}`;
      throw new DeployError(`mode DNS disimpan untuk paling banyak ${MAX_MODES} domain ${wayOut}`);
    }
    choose(ctx, modes, owners, { domain, mode, space, serves: servingSpaces(ctx.paths).get(domain) === space });
  });
}

/**
 * A space is being removed: the modes it stored stay, but any space may change them now.
 * @param {Context} ctx
 * @param {string} space
 * @returns {Promise<void>}
 */
export async function freeSpaceModes(ctx, space) {
  const { holders, waiting } = readModeOwners(ctx);
  if (!Object.values(holders).includes(space) && !Object.values(waiting).some((modes) => Object.hasOwn(modes, space))) return;
  await updateDnsModes(ctx, (modes, owners) => {
    const serving = servingSpaces(ctx.paths);
    for (const domain of Object.keys(owners.holders)) {
      if (owners.holders[domain] !== space) continue;
      setHolder(owners, domain, null);
      // The mode the removed space held is now nobody's. Whoever serves the domain decides, else main: take that space's
      // own choice from `waiting` and store it, so main keeps its choice instead of inheriting the removed space's mode.
      const heir = serving.get(domain) ?? MAIN_SPACE;
      const mode = owners.waiting[domain]?.[heir];
      if (mode !== undefined) choose(ctx, modes, owners, { domain, mode, space: heir, serves: serving.get(domain) === heir });
    }
    for (const domain of Object.keys(owners.waiting)) stopWaiting(owners, domain, space);
  });
}

/**
 * The app with these domains moved to the space whose connections ctx.paths has. Every domain gets the new owner, also
 * one without a mode, which would be main's.
 * @param {Context & Reader} ctx
 * @param {string} from
 * @param {{ domain: string, manual: boolean }[]} domains manual: it becomes manual
 * @returns {Promise<void>}
 */
export async function moveModes(ctx, from, domains) {
  if (domains.length === 0) return;
  const space = connectionSpace(ctx.paths);
  await updateDnsModes(ctx, (modes, owners) => {
    for (const { domain, manual } of domains) {
      const mode = manual ? "manual" : movedMode(ctx, from, modes, owners)(domain);
      // It goes along with the app: nothing is left behind in the old space.
      stopWaiting(owners, domain, from);
      if (Object.hasOwn(modes, domain) && holderOf(ctx, owners)(domain) === from) setHolder(owners, domain, space);
      choose(ctx, modes, owners, { domain, mode, space, serves: true });
    }
  });
}

/**
 * Domains of the active apps that use the connections in these paths; main has the panel's domains (from panel.json).
 * @param {PlatformPaths} paths
 * @returns {string[]}
 */
export const appDomains = (paths) =>
  appsHere(paths).flatMap((app) => (app === PANEL_NAME ? panelDomains(paths) : (readActiveManifest(paths, app)?.domains ?? [])));

/**
 * Make every domain of this space that is still automatic manual: domains of active apps without a mode, and domains
 * stored as auto.
 * @param {Context} ctx
 * @returns {Promise<string[]>} the domains that changed
 */
export async function makeAllManual(ctx) {
  /** @type {string[]} */
  let changed = [];
  const space = connectionSpace(ctx.paths);
  await updateDnsModes(ctx, (modes, owners) => {
    const served = new Set(appDomains(ctx.paths));
    const own = spaceModes(ctx, { own: true });
    changed = [...new Set([...served, ...Object.keys(own)])].filter((domain) => own[domain] !== "manual").sort();
    for (const domain of changed) choose(ctx, modes, owners, { domain, mode: "manual", space, serves: served.has(domain) });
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
