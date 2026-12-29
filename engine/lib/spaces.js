// @ts-check
// Spaces: groups of apps with their own connections and quota. The list is spaces.json; without that file there is one
// space, main, which keeps the files the server always had. The space of an app is in its app.json, and in state.json
// once it is removed without its data. When a space cannot be determined the answer is always an error, never main.
// panel.js imports this file indirectly: do not use its imports outside functions.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DeployError } from "./errors.js";
import { withLock } from "./lock.js";
import { NAME_RE } from "./manifest.js";
import { PANEL_NAME } from "./panel.js";
import { appPaths, isRegistered, listAppNames, movingFrom, readState, writeState } from "./registry.js";
import { platformPaths, serverSize } from "./system.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./system.js").System} System */
/** @typedef {{ paths: PlatformPaths, sys: System }} Context */
/** @typedef {{ memoryMb: number, diskMb: number }} SpaceLimits */
/** @typedef {{ id: string, name: string, createdAt: string, frozen: boolean, limits: SpaceLimits | null }} Space */
/**
 * Content of spaces.json. Fields this version does not know are kept when it is written.
 * @typedef {{ spaces: Space[], usedIds: string[] }} SpacesFile usedIds: every id ever given out, also of removed spaces
 */

export const MAIN_SPACE = "main";
/** Reserved pseudo-space of the panel app, with main's connections. Not in readSpaces; cannot be created or changed. */
export const PANEL_SPACE = "panel";

const MAX_SPACES = 20;
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_RE = /^(?:main|s[a-z0-9]{5})$/;

/** @returns {Space} createdAt: the server does not know when it was set up, so a fixed time */
const mainSpace = () => ({ id: MAIN_SPACE, name: "Utama", createdAt: new Date(0).toISOString(), frozen: false, limits: null });

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** One stored form for a name typed with composed or combining accents. @param {unknown} name */
const cleanName = (name) => (typeof name === "string" ? name.normalize("NFC").trim() : name);

/** @param {string} name */
const nameKey = (name) => name.toLowerCase();

/** No control or invisible formatting characters, except U+200D, which joins emoji. @param {unknown} name */
const isName = (name) =>
  typeof name === "string" && name !== "" && name === cleanName(name) && [...name].length <= 40 && !/(?!\u200D)[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name);

/** @param {unknown} value */
const isAmount = (value) => Number.isSafeInteger(value) && Number(value) > 0;

/** The smallest quota that is of any use: less RAM starts no app, less disk holds no release. */
export const MIN_LIMITS = { memoryMb: 128, diskMb: 100 };
/** Largest quota when the size of the server cannot be read. systemd ignores a MemoryMax that is too large for it. */
const MAX_LIMIT_MB = 100_000_000;

/**
 * Refuse new limits this server cannot give. Not for stored ones: the server may have been larger, or smaller, before.
 * @param {PlatformPaths} paths
 * @param {unknown} limits what is not two numbers is left for spaceProblem
 */
function checkNewLimits(paths, limits) {
  if (!isObject(limits)) return;
  const size = serverSize(paths);
  for (const [key, what] of /** @type {const} */ ([["memoryMb", "RAM"], ["diskMb", "disk"]])) {
    const value = limits[key];
    const most = size[key] || MAX_LIMIT_MB;
    if (isAmount(value) && (Number(value) < MIN_LIMITS[key] || Number(value) > most)) {
      throw new DeployError(`jatah ${what} harus ${MIN_LIMITS[key]} sampai ${most} MB`);
    }
  }
}

/**
 * The first thing wrong with a space; null = it can be stored.
 * @param {unknown} space
 * @returns {string | null}
 */
function spaceProblem(space) {
  if (!isObject(space)) return "isi ruang tidak valid";
  const { id, name, createdAt, frozen, limits } = space;
  if (typeof id !== "string" || !ID_RE.test(id)) return "id ruang tidak valid";
  if (!isName(name)) return "nama ruang: 1–40 karakter, tanpa karakter kontrol atau karakter tak terlihat";
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) return "createdAt ruang bukan waktu yang valid";
  if (typeof frozen !== "boolean") return "frozen harus true atau false";
  if (frozen && id === MAIN_SPACE) return "ruang utama tidak dapat dibekukan";
  if (limits !== null && !(isObject(limits) && isAmount(limits.memoryMb) && isAmount(limits.diskMb))) {
    return "jatah ruang: memoryMb dan diskMb harus bilangan bulat positif, atau null";
  }
  return null;
}

/**
 * @param {PlatformPaths} paths
 * @returns {SpacesFile}
 * @throws {DeployError} broken or unreadable file; the message names its path
 */
function readSpacesFile(paths) {
  const broken = (/** @type {string} */ why) => new DeployError(`daftar ruang rusak: ${paths.spaces} ${why}; perbaiki isinya`);
  let text;
  try {
    text = fs.readFileSync(paths.spaces, "utf8");
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code === "ENOENT") return { spaces: [mainSpace()], usedIds: [MAIN_SPACE] };
    throw broken(`tidak dapat dibaca (${code})`);
  }
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw broken("bukan JSON");
  }
  if (!isObject(raw) || !Array.isArray(raw.spaces)) throw broken("tidak berisi daftar ruang");
  for (const space of raw.spaces) {
    const problem = spaceProblem(space);
    if (problem !== null) throw broken(`berisi ruang yang tidak valid (${problem})`);
  }
  const file = /** @type {SpacesFile} */ (/** @type {unknown} */ (raw));
  const ids = new Set(file.spaces.map((space) => space.id));
  if (!ids.has(MAIN_SPACE)) throw broken("tidak berisi ruang utama");
  if (ids.size !== file.spaces.length) throw broken("berisi dua ruang dengan id yang sama");
  if (new Set(file.spaces.map((space) => nameKey(space.name))).size !== file.spaces.length) throw broken("berisi dua ruang dengan nama yang sama");
  if (!Array.isArray(file.usedIds) || !file.usedIds.every((id) => typeof id === "string" && ID_RE.test(id)) || [...ids].some((id) => !file.usedIds.includes(id))) {
    throw broken("tidak mencatat semua id yang pernah dipakai (usedIds)");
  }
  return file;
}

/** @param {Space} space @returns {Space} only the known fields */
const known = ({ id, name, createdAt, frozen, limits }) => ({ id, name, createdAt, frozen, limits });

/**
 * @param {PlatformPaths} paths
 * @returns {Space[]} no file = only main
 * @throws {DeployError} broken or unreadable file; the message names its path
 */
export const readSpaces = (paths) => readSpacesFile(paths).spaces.map(known);

/**
 * Hold the lock of the list of spaces: nobody changes the list meanwhile.
 * @template T
 * @param {Context} ctx
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withSpacesLock({ paths, sys }, fn) {
  fs.mkdirSync(path.dirname(paths.spacesLock), { recursive: true, mode: 0o700 });
  const busy = () => "daftar ruang sedang diubah proses lain; coba lagi nanti";
  return withLock(paths.spacesLock, "space", { sys, waitMs: 10_000, busy }, fn);
}

/**
 * Read, change and write atomically inside the lock: the terminal and panel jobs can write at the same time.
 * @param {Context} ctx
 * @param {(file: SpacesFile) => Space} edit returns the space it made or changed; it is validated before writing
 * @returns {Promise<Space>}
 */
async function updateSpaces(ctx, edit) {
  const { paths } = ctx;
  return withSpacesLock(ctx, async () => {
    const file = readSpacesFile(paths);
    const space = edit(file);
    const problem = spaceProblem(space);
    if (problem !== null) throw new DeployError(problem);
    if (file.spaces.some((other) => other !== space && nameKey(other.name) === nameKey(space.name))) {
      throw new DeployError(`nama ruang "${space.name}" sudah dipakai`);
    }
    if (space.id !== MAIN_SPACE) {
      for (const dir of [paths.spacesDir, paths.spacesState]) fs.mkdirSync(path.join(dir, space.id), { recursive: true, mode: 0o700 });
    }
    writeSpacesFile(paths, file);
    return known(space);
  });
}

/** @param {PlatformPaths} paths @param {SpacesFile} file */
function writeSpacesFile(paths, file) {
  fs.mkdirSync(path.dirname(paths.spaces), { recursive: true, mode: 0o700 });
  const tmp = `${paths.spaces}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, paths.spaces);
}

/** Only the known fields of limits; anything that is not an object is left for spaceProblem. @param {SpaceLimits | null} limits */
const cleanLimits = (limits) => (isObject(limits) ? { memoryMb: limits.memoryMb, diskMb: limits.diskMb } : limits);

/**
 * @param {Context} ctx
 * @param {{ name: string, limits: SpaceLimits | null }} opts
 * @returns {Promise<Space>}
 */
export function createSpace(ctx, { name, limits }) {
  return updateSpaces(ctx, (file) => {
    checkNewLimits(ctx.paths, limits);
    if (file.spaces.length >= MAX_SPACES) throw new DeployError(`paling banyak ${MAX_SPACES} ruang dalam satu server`);
    let id;
    do id = `s${Array.from({ length: 5 }, () => ID_CHARS[crypto.randomInt(ID_CHARS.length)]).join("")}`;
    while (file.usedIds.includes(id));
    const space = /** @type {Space} */ ({
      id,
      name: cleanName(name),
      createdAt: ctx.sys.now().toISOString(),
      frozen: false,
      limits: cleanLimits(limits),
    });
    file.spaces.push(space);
    file.usedIds.push(id);
    return space;
  });
}

const PATCH_KEYS = ["name", "frozen", "limits"];

/**
 * @param {Context} ctx
 * @param {string} id
 * @param {Partial<Pick<Space, "name" | "frozen" | "limits">>} patch
 * @returns {Promise<Space>}
 */
export function updateSpace(ctx, id, patch) {
  return updateSpaces(ctx, (file) => {
    const other = Object.keys(patch).find((key) => !PATCH_KEYS.includes(key));
    if (other !== undefined) throw new DeployError(`${other} ruang tidak dapat diubah`);
    const space = file.spaces.find((item) => item.id === id);
    if (space === undefined) throw unknownSpace();
    if (patch.name !== undefined) space.name = /** @type {string} */ (cleanName(patch.name));
    if (patch.frozen !== undefined) space.frozen = patch.frozen;
    if (patch.limits !== undefined) {
      checkNewLimits(ctx.paths, patch.limits);
      space.limits = cleanLimits(patch.limits);
    }
    return space;
  });
}

/**
 * Change the limits of several spaces: all of them, or none when one is not valid.
 * @param {Context} ctx
 * @param {unknown} limits { <id>: { memoryMb, diskMb } | null }, at least one space
 * @returns {Promise<Space[]>} the changed spaces
 */
export async function setLimits(ctx, limits) {
  if (!isObject(limits)) throw new DeployError("jatah harus berupa objek: id ruang dan jatahnya");
  /** @type {Space[]} */
  let changed = [];
  await updateSpaces(ctx, (file) => {
    changed = Object.entries(limits).map(([id, value]) => {
      const space = file.spaces.find((item) => item.id === id);
      if (space === undefined) throw unknownSpace();
      checkNewLimits(ctx.paths, value);
      space.limits = cleanLimits(/** @type {SpaceLimits | null} */ (value));
      const problem = spaceProblem(space);
      if (problem !== null) throw new DeployError(problem);
      return space;
    });
    if (changed[0] === undefined) throw new DeployError("sebutkan jatah sedikitnya satu ruang");
    return changed[0];
  });
  return changed.map(known);
}

/**
 * Domains this space may use although they are related to a domain of another space (space-domains.js). Kept in the
 * entry of the space, so they go when it goes; not part of what readSpaces returns.
 * @param {PlatformPaths} paths
 * @param {string} id
 * @returns {string[]}
 */
export const allowedDomains = (paths, id) => storedDomains(readSpacesFile(paths).spaces.find((space) => space.id === id));

/** @param {any} space @returns {string[]} */
const storedDomains = (space) => (Array.isArray(space?.allowedDomains) ? space.allowedDomains : []);

/**
 * @param {Context} ctx
 * @param {string} id
 * @param {string} domain already checked
 */
export async function addAllowedDomain(ctx, id, domain) {
  await updateSpaces(ctx, (file) => {
    const space = file.spaces.find((item) => item.id === id);
    if (space === undefined) throw unknownSpace();
    return Object.assign(space, { allowedDomains: [...new Set([...storedDomains(space), domain])] });
  });
}

/**
 * @param {Context} ctx
 * @param {string} id
 * @param {string} domain
 * @param {() => void} check runs inside the lock of the list, and may refuse
 */
export async function removeAllowedDomain(ctx, id, domain, check) {
  await updateSpaces(ctx, (file) => {
    const space = file.spaces.find((item) => item.id === id);
    if (space === undefined) throw unknownSpace();
    if (!storedDomains(space).includes(domain)) throw new DeployError(`ruang itu tidak memiliki izin untuk domain ${domain}`);
    check();
    return Object.assign(space, { allowedDomains: storedDomains(space).filter((other) => other !== domain) });
  });
}

const unknownSpace = () => new DeployError("ruang tidak ditemukan");

// ---- Freezing and removing (space-freeze.js) ----------------------------------------------

/**
 * Refuse work that starts something in a frozen space. Callers ask again inside the lock of their work: `frozen` is
 * written before the first app stops.
 * @param {PlatformPaths} paths
 * @param {string} id
 */
export function requireActive(paths, id) {
  if (readSpaces(paths).some((space) => space.id === id && space.frozen)) {
    throw new DeployError("ruang aplikasi ini sedang dibekukan, jadi tidak ada yang dapat dijalankan atau ditambahkan; hubungi pengelola server");
  }
}

/** What people read about work that a freeze ended. */
export const STOPPED_BY_FREEZE = "dihentikan karena ruang dibekukan";

/** Is this app in a frozen space? No when its space cannot be determined. @param {PlatformPaths} paths @param {string} app */
export function inFrozenSpace(paths, app) {
  const owner = ownerOf(paths, app);
  return readSpaces(paths).some((space) => space.id === owner && space.frozen);
}

/**
 * inFrozenSpace for undoing work and for explaining why it failed: that must also be done when the list of spaces cannot
 * be read, which then counts as not frozen. What starts something new asks requireActive.
 * @param {PlatformPaths} paths
 * @param {string} app
 */
export function knownFrozen(paths, app) {
  try {
    return inFrozenSpace(paths, app);
  } catch {
    return false;
  }
}

/**
 * @param {Context} ctx
 * @param {string} id
 * @param {boolean} frozen
 * @param {() => void} check runs inside the lock of the list, and may refuse
 */
export async function setFrozen(ctx, id, frozen, check) {
  await updateSpaces(ctx, (file) => {
    check();
    const space = file.spaces.find((item) => item.id === id);
    if (space === undefined) throw unknownSpace();
    return Object.assign(space, { frozen });
  });
}

/**
 * The names whose data may be deleted, once the removal of a space has begun; null = it has not. Kept in the entry of
 * the space, like allowedDomains.
 * @param {PlatformPaths} paths
 * @param {string} id
 * @returns {string[] | null}
 */
export function removingApps(paths, id) {
  const { removing } = /** @type {any} */ (readSpacesFile(paths).spaces.find((space) => space.id === id) ?? {});
  if (removing === undefined) return null;
  return Array.isArray(removing) ? removing.filter((name) => typeof name === "string") : [];
}

/**
 * @param {Context} ctx
 * @param {string} id
 * @param {string[]} names added to those of an earlier attempt
 * @param {() => void} check like setFrozen
 */
export async function startRemoving(ctx, id, names, check) {
  await updateSpaces(ctx, (file) => {
    check();
    const space = file.spaces.find((item) => item.id === id);
    if (space === undefined) throw unknownSpace();
    if (!space.frozen) throw new DeployError("ruang ini tidak dibekukan");
    return Object.assign(space, { removing: [...new Set([...(removingApps(ctx.paths, id) ?? []), ...names])] });
  });
}

/**
 * Take a space off the list; its id stays in usedIds.
 * @param {Context} ctx
 * @param {string} id
 * @param {() => void} check like setFrozen
 */
export async function dropSpace(ctx, id, check) {
  await withSpacesLock(ctx, async () => {
    const file = readSpacesFile(ctx.paths);
    check();
    if (id === MAIN_SPACE || removingApps(ctx.paths, id) === null) throw new DeployError("ruang ini tidak sedang dihapus");
    writeSpacesFile(ctx.paths, { ...file, spaces: file.spaces.filter((space) => space.id !== id) });
  });
}

/**
 * @param {PlatformPaths} paths
 * @param {unknown} id
 * @returns {id is string}
 */
const spaceExists = (paths, id) => readSpaces(paths).some((space) => space.id === id);

/** @param {PlatformPaths} paths @param {string} id @throws {DeployError} not in readSpaces */
export function requireSpace(paths, id) {
  if (!spaceExists(paths, id)) throw unknownSpace();
}

/**
 * The `space` field of app.json or state.json. No field = main: written before spaces existed, or by 0.5.
 * @param {string} file
 * @returns {unknown} null when the content is broken; never the id of a space then
 */
function storedSpace(file) {
  /** @type {unknown} */
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!isObject(raw)) return null;
  return raw.space === undefined ? MAIN_SPACE : raw.space;
}

/**
 * @param {PlatformPaths} paths
 * @param {string} app
 * @returns {string} PANEL_SPACE for the panel app
 * @throws {DeployError} not registered, unknown space, or a broken file; never main instead
 */
export function spaceOf(paths, app) {
  if (app === PANEL_NAME) return PANEL_SPACE;
  if (!isRegistered(paths, app)) throw new DeployError(`aplikasi "${app}" belum terdaftar`);
  const file = appPaths(paths, app).registration;
  const space = storedSpace(file);
  if (!spaceExists(paths, space)) throw new DeployError(`ruang aplikasi "${app}" tidak dapat ditentukan; periksa ${file}`);
  return space;
}

/** @typedef {{ from: string, resumed: boolean }} Route resumed: the app is in the new space already; the rest was not finished */

/**
 * Where the app comes from. Decides nothing about who may move it.
 * @param {PlatformPaths} paths
 * @param {string} app
 * @param {string} to
 * @returns {Route}
 * @throws {DeployError} the space of the app cannot be determined
 */
export function moveSource(paths, app, to) {
  const space = spaceOf(paths, app);
  const before = space === to ? movingFrom(paths, app) : null;
  return before === null ? { from: space, resumed: false } : { from: before, resumed: true };
}

/** May a manager take apps out of this space? It is frozen, or gone after it was. @param {PlatformPaths} paths @param {string} id */
export const isEmptying = (paths, id) => readSpaces(paths).find((space) => space.id === id)?.frozen ?? true;

/** The systemd slice that holds the apps of a space (lib/space-units.js). @param {string} id */
export const sliceName = (id) => `shiplite-${id}.slice`;

/**
 * @param {PlatformPaths} paths
 * @param {string} app
 * @returns {string | null} null = the panel app: no space can take its resources
 * @throws {DeployError} like spaceOf
 */
export function sliceOf(paths, app) {
  const space = spaceOf(paths, app);
  return space === PANEL_SPACE ? null : sliceName(space);
}

/**
 * Registered apps of one space, the panel app with main. An app whose space cannot be determined is in none.
 * @param {PlatformPaths} paths
 * @param {string} id
 * @returns {string[]}
 */
export function appsOf(paths, id) {
  requireSpace(paths, id); // a broken spaces.json is an error, not a space without apps
  return listAppNames(paths).filter((name) => {
    const space = ownerOf(paths, name);
    return space === id || (space === PANEL_SPACE && id === MAIN_SPACE);
  });
}

/** Like spaceOf, but null when the space of a registered app cannot be determined. @param {PlatformPaths} paths @param {string} app */
export function ownerOf(paths, app) {
  try {
    return spaceOf(paths, app);
  } catch (error) {
    if (error instanceof DeployError) return null;
    throw error;
  }
}

/**
 * Record the space of an app that is about to be removed: app.json goes, and a folder that stays keeps its owner. An
 * unreadable space is recorded as such, so nobody gets the folder.
 * @param {PlatformPaths} paths
 * @param {string} name
 */
export function keepSpace(paths, name) {
  const app = appPaths(paths, name);
  writeState(app, { ...readState(app, name), space: storedSpace(app.registration) });
}

/**
 * Owner of the folder left by an app that was removed without its data.
 * @param {PlatformPaths} paths
 * @param {string} name an app that is not registered
 * @returns {string | null} null = no folder
 * @throws {DeployError} the owner cannot be determined
 */
export function leftoverSpace(paths, name) {
  const { dir, state } = appPaths(paths, name);
  if (!fs.existsSync(dir)) return null;
  // Removed before spaces existed, and never deployed.
  if (!fs.existsSync(state)) return MAIN_SPACE;
  const space = storedSpace(state);
  if (!spaceExists(paths, space)) throw new DeployError(`pemilik folder lama aplikasi "${name}" tidak dapat ditentukan; periksa ${state}`);
  return space;
}

/**
 * Folders in /srv/apps without an app: of apps that were removed without their data, and those a purge set aside and did
 * not delete (`aside`, app-admin.js).
 * @param {PlatformPaths} paths
 * @returns {{ name: string, space: string | null, aside: boolean, entry: string }[]} space: null = cannot be determined;
 *   entry: the folder in /srv/apps
 */
export function leftFolders(paths) {
  if (!fs.existsSync(paths.apps)) return [];
  return fs.readdirSync(paths.apps).flatMap((entry) => leftIn(paths, entry));
}

/**
 * @param {PlatformPaths} paths
 * @param {string} entry of /srv/apps
 * @returns {ReturnType<typeof leftFolders>}
 */
function leftIn(paths, entry) {
  const name = /^\.hapus-(.+)-[0-9a-f]{8}$/.exec(entry)?.[1];
  if (name !== undefined) {
    const space = storedSpace(path.join(paths.apps, entry, path.basename(appPaths(paths, name).state)));
    return [{ name, space: spaceExists(paths, space) ? space : null, aside: true, entry }];
  }
  if (!NAME_RE.test(entry) || isRegistered(paths, entry)) return [];
  try {
    const space = leftoverSpace(paths, entry);
    return space === null ? [] : [{ name: entry, space, aside: false, entry }];
  } catch (error) {
    if (error instanceof DeployError) return [{ name: entry, space: null, aside: false, entry }];
    throw error;
  }
}

/**
 * Same paths, but the connections and their state of that space. main and PANEL_SPACE = the files of the server itself.
 * @param {PlatformPaths} paths may already be those of another space
 * @param {string} id
 * @returns {PlatformPaths}
 */
export function spacePaths(paths, id) {
  const main = platformPaths(paths.root);
  if (id === MAIN_SPACE || id === PANEL_SPACE) {
    if (!paths.githubConfig.startsWith(`${paths.spacesDir}/`)) return paths;
    const { githubConfig, githubPending, dnsConfig, backupConfig, backupKept, backupState, databases, databasesLock } = main;
    return { ...paths, githubConfig, githubPending, dnsConfig, backupConfig, backupKept, backupState, databases, databasesLock };
  }
  requireSpace(paths, id);
  const own = (/** @type {string} */ file) => path.join(paths.spacesDir, id, path.basename(file));
  const state = (/** @type {string} */ file) => path.join(paths.spacesState, id, path.basename(file));
  return {
    ...paths,
    githubConfig: own(main.githubConfig),
    dnsConfig: own(main.dnsConfig),
    backupConfig: own(main.backupConfig),
    backupKept: own(main.backupKept),
    githubPending: state(main.githubPending),
    backupState: state(main.backupState),
    databases: own(main.databases),
    databasesLock: state(main.databasesLock),
  };
}

/**
 * @template {{ paths: PlatformPaths }} C
 * @param {C} ctx
 * @param {string} id
 * @returns {C}
 */
export const inSpace = (ctx, id) => ({ ...ctx, paths: spacePaths(ctx.paths, id) });

/**
 * ctx with the connections of the space this app is in, whatever space ctx was in.
 * @template {{ paths: PlatformPaths }} C
 * @param {C} ctx
 * @param {string} app
 * @returns {C}
 * @throws {DeployError} like spaceOf
 */
export const inSpaceOf = (ctx, app) => inSpace(ctx, spaceOf(ctx.paths, app));

/** The space whose connections these paths have; for PANEL_SPACE that is main. @param {PlatformPaths} paths */
export function connectionSpace(paths) {
  const folder = path.dirname(paths.dnsConfig);
  return path.dirname(folder) === paths.spacesDir ? path.basename(folder) : MAIN_SPACE;
}

/** What to add to a terminal command about the connections in these paths. @param {PlatformPaths} paths */
export const spaceOption = (paths) => (connectionSpace(paths) === MAIN_SPACE ? "" : ` --space ${connectionSpace(paths)}`);

/** Apps that use the connections in these paths. @param {PlatformPaths} paths */
export const appsHere = (paths) => appsOf(paths, connectionSpace(paths));

/**
 * Registered apps whose space cannot be determined, with the reason. They work for nobody until that is repaired.
 * @param {PlatformPaths} paths
 * @returns {{ app: string, problem: string }[]}
 */
export function appsWithoutSpace(paths) {
  return listAppNames(paths).flatMap((app) => {
    try {
      spaceOf(paths, app);
      return [];
    } catch (error) {
      if (error instanceof DeployError) return [{ app, problem: error.message }];
      throw error;
    }
  });
}
