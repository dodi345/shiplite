// @ts-check
// Domains between spaces. A domain, its parent and its subdomains belong to the space that serves one of them: a domain
// that already points to this server could be served by any app on it, so someone else could put a false page below yours.
// The rule looks at what is active; a domain is free again once its app is removed or stops listing it. Answers never say
// whose domain or port it is. The manager of the server can allow one domain for one space (allowDomain). While a file
// that says who serves what cannot be read, a space keeps what it serves but gets no new domain.
// panel.js imports this file indirectly: do not use its imports outside functions.
import fs from "node:fs";
import { DeployError } from "./errors.js";
import { conflicts, DOMAIN_RE, isService, pathsOf, suffixProblems } from "./manifest.js";
import { PANEL_NAME, readPanelState } from "./panel.js";
import { appPaths, isRegistered, listAppNames, readActiveManifest, readAppOrigin, sharedDomains } from "./registry.js";
import { addAllowedDomain, allowedDomains, connectionSpace, MAIN_SPACE, ownerOf, PANEL_SPACE, removeAllowedDomain, spaceOf } from "./spaces.js";

/** @typedef {import("./system.js").PlatformPaths} PlatformPaths */
/** @typedef {import("./manifest.js").Manifest} Manifest */
/** @typedef {{ manifest: Manifest, space: string | null }} ActiveApp space: null = cannot be determined, so it is nobody's */

/** The panel app and its domain count as main's. @param {string} space */
const groupOf = (space) => (space === PANEL_SPACE ? MAIN_SPACE : space);

/** @param {PlatformPaths} paths @param {string} app */
function groupOfApp(paths, app) {
  const owner = ownerOf(paths, app);
  return owner === null ? null : groupOf(owner);
}

/** @param {PlatformPaths} paths @returns {ActiveApp[]} */
function activeApps(paths) {
  return listAppNames(paths).flatMap((name) => {
    const manifest = readActiveManifest(paths, name);
    return manifest === null ? [] : [{ manifest, space: groupOfApp(paths, name) }];
  });
}

/**
 * Deployed apps whose active deploy.json cannot be read, so nobody knows their domains. The panel's are in panel.json.
 * @param {PlatformPaths} paths
 * @returns {string[]}
 */
export const unreadableApps = (paths) =>
  listAppNames(paths).filter(
    (name) => name !== PANEL_NAME && fs.lstatSync(appPaths(paths, name).current, { throwIfNoEntry: false }) !== undefined && readActiveManifest(paths, name) === null,
  );

/** Same domain, or one is below the other. @param {string} a @param {string} b */
const related = (a, b) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

/**
 * @param {PlatformPaths} paths
 * @returns {{ domain: string | null, broken: boolean }} broken: whether the panel has a domain is unknown
 */
function panelDomain(paths) {
  try {
    return { domain: readPanelState(paths)?.domain ?? null, broken: false };
  } catch (error) {
    if (error instanceof DeployError) return { domain: null, broken: true };
    throw error;
  }
}

/**
 * Domains served for others than this space.
 * @param {PlatformPaths} paths
 * @param {ActiveApp[]} apps
 * @param {string} space
 * @returns {{ domains: { domain: string, space: string | null }[], complete: boolean }} complete: false = there can be more
 */
function foreignDomains(paths, apps, space) {
  const panel = space === MAIN_SPACE ? { domain: null, broken: false } : panelDomain(paths);
  return {
    domains: [
      ...apps.filter((app) => app.space !== space).flatMap((app) => app.manifest.domains.map((domain) => ({ domain, space: app.space }))),
      ...(panel.domain === null ? [] : [{ domain: panel.domain, space: MAIN_SPACE }]),
    ],
    complete: !panel.broken && unreadableApps(paths).every((app) => groupOfApp(paths, app) === space),
  };
}

/**
 * The space that serves each domain. Reads every active manifest once.
 * @param {PlatformPaths} paths
 * @returns {Map<string, string | null>} null = served, but the space cannot be determined
 */
export function servingSpaces(paths) {
  const { domain } = panelDomain(paths);
  /** @type {Map<string, string | null>} */
  const result = new Map(domain === null ? [] : [[domain, MAIN_SPACE]]);
  for (const { manifest, space } of activeApps(paths)) for (const served of manifest.domains) result.set(served, space);
  return result;
}

/** The answer for a domain another space has. @param {string} domain */
const takenText = (domain) =>
  `domain ${domain} tidak dapat dipakai, karena domain itu, induknya, atau subdomainnya sudah dipakai di server ini; hubungi pengelola server`;

/** @param {PlatformPaths} paths @param {ActiveApp[]} apps @param {string} space @param {string} domain */
function clashIn(paths, apps, space, domain) {
  const { domains, complete } = foreignDomains(paths, apps, space);
  const served = apps.some((app) => app.space === space && app.manifest.domains.includes(domain));
  const taken = domains.filter((other) => related(domain, other.domain));
  // The other side can be here by an exception: that must not stop the space that was serving this domain already.
  const excepted = () =>
    !taken.some((other) => other.domain === domain) &&
    (allowedDomains(paths, space).includes(domain) ||
      (served && taken.every((other) => other.space !== null && allowedDomains(paths, other.space).includes(other.domain))));
  if (taken.length > 0 && !excepted()) return takenText(domain);
  // An exception is also the way out when two spaces cannot be read: each would wait for the repair of the other.
  if (complete || served || allowedDomains(paths, space).includes(domain)) return null;
  return `domain ${domain} belum dapat dipakai, karena pemakaian domain di server ini tidak dapat diperiksa seluruhnya; hubungi pengelola server`;
}

/**
 * Whether a domain is the same as, a parent of, or below a domain of another space.
 * @param {PlatformPaths} paths
 * @param {string | null} app null = no app yet: the space whose connections `paths` has
 * @param {string} domain
 * @returns {string | null} a reason for the user that names no other app or space
 * @throws {DeployError} the space of the app cannot be determined
 */
export function domainClash(paths, app, domain) {
  const space = app === null ? connectionSpace(paths) : groupOf(spaceOf(paths, app));
  return clashIn(paths, activeApps(paths), space, domain);
}

/**
 * Domains of other apps in the space that this one may not have a part of. The deploy.json alone does not decide it: who
 * holds the key of one app must not get addresses, visitors and cookies of another. Apps of one repository belong
 * together, and what is shared already stays so; anything else is allowed by root (`domain-share`).
 * @param {PlatformPaths} paths
 * @param {Manifest} manifest
 * @param {Manifest[]} others active, of the same space
 * @returns {string[]}
 */
function unapproved(paths, manifest, others) {
  const { name } = manifest;
  const { repo } = readAppOrigin(paths, name);
  const now = readActiveManifest(paths, name)?.domains ?? [];
  const allowed = [...now, ...sharedDomains(paths, name)];
  return others.flatMap((other) => {
    if (other.name === name || (pathsOf(manifest).length === 0 && pathsOf(other).length === 0)) return [];
    if (repo !== null && readAppOrigin(paths, other.name).repo?.id === repo.id) return [];
    return manifest.domains
      .filter((domain) => other.domains.includes(domain) && !allowed.includes(domain))
      .map(
        (domain) =>
          `domain ${domain} sudah dipakai aplikasi "${other.name}", yang tidak berasal dari repositori yang sama; untuk mengizinkan aplikasi ini memakai sebagian alamatnya: sudo shiplite domain-share ${name} ${domain}`,
      );
  });
}

/**
 * Conflicts of a manifest with the active version of the other apps, for the space whose connections `paths` has. Only
 * apps of that space are named.
 * @param {PlatformPaths} paths
 * @param {Manifest} manifest
 * @returns {string[]}
 * @throws {DeployError} like domainClash
 */
export function manifestConflicts(paths, manifest) {
  const space = connectionSpace(paths);
  const own = activeApps(paths).filter((app) => app.space === space);
  const others = own.map((app) => app.manifest);
  const clash = conflicts(manifest, others);
  // Of an app that is not there yet, nobody knows its repository: a person is filling in the form.
  if (clash.length === 0 && isRegistered(paths, manifest.name)) clash.push(...unapproved(paths, manifest, others));
  return [...clash, ...foreignConflicts(paths, manifest)];
}

/**
 * The part of manifestConflicts that is about apps of other spaces.
 * @param {PlatformPaths} paths
 * @param {Manifest} manifest
 * @returns {string[]}
 * @throws {DeployError} like domainClash
 */
export function foreignConflicts(paths, manifest) {
  const space = connectionSpace(paths);
  const apps = activeApps(paths);
  const others = apps.filter((app) => app.space !== space && app.manifest.name !== manifest.name);
  const portTaken = isService(manifest) && others.some((app) => isService(app.manifest) && app.manifest.port === manifest.port);
  return [
    ...manifest.domains.flatMap((domain) => clashIn(paths, apps, space, domain) ?? []),
    ...(portTaken ? [`port ${manifest.port} sudah dipakai di server ini`] : []),
  ];
}

/**
 * What stops an app from serving its domains for the space whose connections `paths` has, before it moves there. An
 * exception of the manager for that space helps, except for a domain that another app serves too.
 * @param {PlatformPaths} paths
 * @param {Manifest} manifest its active version
 * @returns {string[]}
 */
export function moveConflicts(paths, manifest) {
  const others = activeApps(paths).filter((app) => app.manifest.name !== manifest.name);
  return manifest.domains.flatMap((domain) => {
    const clash = clashIn(paths, others, connectionSpace(paths), domain);
    if (clash === null) return [];
    // Not a word about who: the manager of the server, who may not see the apps of a space, can read this too.
    const source = ownerOf(paths, manifest.name);
    if (others.some((app) => app.manifest.domains.includes(domain) && app.space !== null && source !== null && app.space === groupOf(source))) {
      return `domain ${domain} dipakai bersama aplikasi lain di ruang asalnya; pisahkan domainnya dahulu`;
    }
    const same = others.some((app) => app.manifest.domains.includes(domain));
    return same ? clash : `${clash}. Pengelola server dapat mengizinkan domain ${domain} untuk ruang tujuan`;
  });
}

/**
 * Allow one domain for one space although it is above or below a domain of another space, or it is unknown whether
 * another space serves it. While another space serves the
 * domain itself the permission has no effect; it is stored for the app that is about to move here with that domain.
 * @param {import("./spaces.js").Context} ctx
 * @param {string} domain
 * @param {string} spaceId
 * @returns {Promise<void>}
 */
export async function allowDomain(ctx, domain, spaceId) {
  if (typeof domain !== "string" || !DOMAIN_RE.test(domain)) throw new DeployError("domain tidak valid (huruf kecil, misalnya toko.contoh.com)");
  const [suffix] = suffixProblems([domain]);
  if (suffix !== undefined) throw new DeployError(suffix);
  await addAllowedDomain(ctx, spaceId, domain);
}

/**
 * Withdraw what allowDomain gave. Refused while the space serves that domain next to a related one of another space: the
 * next deployment of both would be refused, also of the space that was here first.
 * @param {import("./spaces.js").Context} ctx
 * @param {string} domain
 * @param {string} spaceId
 * @returns {Promise<void>}
 */
export async function disallowDomain(ctx, domain, spaceId) {
  const { paths } = ctx;
  await removeAllowedDomain(ctx, spaceId, domain, () => {
    const others = foreignDomains(paths, activeApps(paths), spaceId).domains;
    if (servingSpaces(paths).get(domain) !== spaceId || !others.some((other) => related(domain, other.domain))) return;
    throw new DeployError(
      `Izin untuk ${domain} belum dapat dicabut, karena domain itu sedang dipakai aplikasi di ruang tersebut. Tanpa izin itu, deployment berikutnya di kedua ruang akan ditolak. Lepaskan domain itu dari deploy.json aplikasinya lalu deploy, atau hapus aplikasinya, kemudian cabut izinnya.`,
    );
  });
}
