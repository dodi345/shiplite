import type { AppInfo, FoundApp, Inspection, Proposal } from "../api";
import { limitBytes } from "../format";
import type { Language } from "../ui/logos";

// A repository with several apps: which folder is which app, and how they divide one domain. The rules are those of
// engine/lib/{detect-apps,manifest,github-setup}.js; the engine checks everything again.

/** Warnings about the repository as a whole; the others in the answer are about the app in its root. */
const ABOUT_REPO = ["tree-truncated", "folder-name"];

/** The language of a deployment file; programs share one type and differ in what builds them. */
function languageOf(manifest: Record<string, unknown>): Language {
  const { type } = manifest;
  if (type !== "binary") return typeof type === "string" ? (type as Language) : "other";
  return (["go", "rust", "bun"] as const).find((key) => manifest[key] !== undefined) ?? "other";
}

const NOTHING: Proposal["existing"] = {
  deployJson: null,
  deployJsonProblems: [],
  workflow: false,
};

export type Wanted = {
  /** null = not registered yet. */
  app: string | null;
  separate: boolean;
  /** "" = the root, null = not known in this browser. */
  folder: string | null;
};

/**
 * What the pages of one app see of the repository: its own folder and its own files. null = nothing says which folder
 * is the one of this app.
 */
export function inspectionFor(
  whole: Inspection,
  { app, separate, folder }: Wanted,
): Inspection | null {
  if (!separate) {
    const root = whole.apps.find(({ directory }) => directory === "");
    if (!root || whole.existing.deployJson !== null) return whole;
    // Without the folders of the other apps in its package.
    return { ...whole, manifest: root.manifest };
  }
  const named = app === null ? undefined : whole.files.find(({ name }) => name === app);
  const at = folder ?? named?.manifest?.directory;
  const found =
    whole.apps.find(({ directory }) => directory === at) ??
    whole.apps.find(({ name }) => folder === null && name === app);
  const file =
    named ??
    (app === null
      ? whole.files.find(
          ({ name, manifest }) => name === found?.name || (at && manifest?.directory === at),
        )
      : undefined);
  const existing = file
    ? {
        deployJson: file.manifest,
        deployJsonProblems: file.problems,
        workflow: file.workflow,
      }
    : NOTHING;
  if (!found && !file) return null;
  const manifest = file?.manifest ?? found?.manifest ?? {};
  const language = file?.manifest ? languageOf(file.manifest) : (found?.language ?? "other");
  const place = {
    folder: found?.directory ?? (typeof at === "string" ? at : ""),
    separate,
    name: file?.name ?? found?.name ?? "",
    watch: found?.watch ?? [],
  };
  return {
    ...whole,
    language,
    framework: found?.language === language ? found.framework : null,
    reason: file?.manifest ? "Berkas deployment yang sudah ada" : (found?.reason ?? ""),
    manifest,
    warnings: [
      ...whole.warnings.filter(({ code }) => ABOUT_REPO.includes(code)),
      ...(file?.manifest ? [] : (found?.warnings ?? [])),
    ],
    envNames: found?.envNames ?? [],
    database: found?.database,
    existing,
    place,
  };
}

/** Folders and files whose changes deploy this app; empty = every push. */
export function watchOf({ place }: Inspection, directory: string): string[] {
  if (!place) return [];
  const folders = [...new Set([place.folder, directory].filter((folder) => folder !== ""))];
  return folders.length === 0 ? [] : [...folders.map((folder) => `${folder}/`), ...place.watch];
}

/** The app in the root builds the static frontend in `folder` too, and serves it itself. */
export function withServed(whole: Inspection, folder: string | null): Inspection {
  const site = whole.apps.find(({ directory }) => directory === folder);
  if (!site || folder === null || folder === "") return whole;
  const { build, root, node } = site.manifest;
  const own = whole.manifest.build;
  const inside = typeof build === "string" && build !== "" ? [`(cd ${folder} && ${build})`] : [];
  const sent = Array.isArray(whole.manifest.package) ? whole.manifest.package : [];
  const output = typeof root === "string" && root !== "." ? `${folder}/${root}` : folder;
  // First: a Go program can have the result inside (go:embed).
  const steps = [...inside, ...(typeof own === "string" && own !== "" ? [own] : [])];
  return {
    ...whole,
    envNames: [
      ...whole.envNames,
      ...site.envNames.filter(({ name }) => !whole.envNames.some((own) => own.name === name)),
    ],
    manifest: {
      ...whole.manifest,
      ...(steps.length > 0 && { build: steps.join(" && ") }),
      ...(whole.manifest.node === undefined && node !== undefined && { node }),
      package: [...sent.filter((path) => path !== folder), output],
    },
  };
}

// ---- Which of them are on the server already ---------------------------------------------------

export type Candidate = {
  found: FoundApp;
  /** The app on this server that it is already; null = it can be added. */
  app: AppInfo | null;
};

/** `folderOf` = what this browser knows about an app: the folder it was started from, or null. */
export function candidates(
  whole: Inspection,
  apps: AppInfo[],
  folderOf: (app: string) => string | null,
): Candidate[] {
  const bound = apps.filter(({ repo }) => repo?.id === whole.repo.id);
  const placeOf = ({ name, repo }: AppInfo): string | undefined => {
    if (repo?.separate !== true) return "";
    const seen = inspectionFor(whole, { app: name, separate: true, folder: folderOf(name) });
    return seen?.place?.folder;
  };
  const placed = new Map(bound.map((app) => [placeOf(app), app]));
  return whole.apps.map((found) => ({ found, app: placed.get(found.directory) ?? null }));
}

/** The other apps from the repository of this one. */
export const partnersOf = (app: Pick<AppInfo, "name" | "repo">, apps: AppInfo[]): AppInfo[] =>
  app.repo == null
    ? []
    : apps.filter(({ name, repo }) => name !== app.name && repo?.id === app.repo?.id);

/** First the apps that stand alone, then those that share a repository, under its name. */
export function byRepository(apps: AppInfo[]): { app: AppInfo; group: string | null }[] {
  const isShared = (app: AppInfo) => partnersOf(app, apps).length > 0;
  const repos = new Set(apps.filter(isShared).map(({ repo }) => repo?.id));
  return [
    ...apps.filter((app) => !isShared(app)).map((app) => ({ app, group: null })),
    ...[...repos].flatMap((id) =>
      apps
        .filter(({ repo }) => repo?.id === id)
        .map((app) => ({ app, group: app.repo?.fullName ?? null })),
    ),
  ];
}

/** Those of them that answer other parts of a domain of this app. */
export const sharingWith = (app: AppInfo, apps: AppInfo[]): AppInfo[] =>
  apps.filter(
    ({ name, domains }) =>
      name !== app.name && domains.some((domain) => app.domains.includes(domain)),
  );

// ---- One domain for several apps ---------------------------------------------------------------

export type Sharing = {
  /** Folder of the app that answers everything the others do not; null = the one that is on the server already. */
  main: string | null;
  /** Folders of the apps that answer one part each. */
  parts: string[];
};

/** How these apps can share a domain; null = there is nothing to share. `present` = its main app is there already. */
export function sharingOf(chosen: FoundApp[], present = false): Sharing | null {
  const frontend = chosen.find(({ role }) => role === "frontend");
  const main = present ? null : ((frontend ?? chosen[0])?.directory ?? null);
  // A static site has no process that Caddy could hand a part of the domain to.
  const parts = chosen
    .filter(({ directory, role, language }) => {
      return directory !== main && role !== "frontend" && language !== "static";
    })
    .map(({ directory }) => directory);
  return parts.length === 0 ? null : { main, parts };
}

const PATH_RE = /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+$/;
const covers = (outer: string, inner: string) =>
  `${inner.toLowerCase()}/`.startsWith(`${outer.toLowerCase()}/`);

export const pathsFrom = (text: string): string[] =>
  text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((path) => path.replace(/(?<=[^/])\/$/, ""));

/** What is wrong with the parts of a domain that an app wants; `taken` = those of the others. */
export function pathsProblem(paths: string[], taken: string[] = []): string | null {
  if (paths.length === 0) return "Tulis bagian domain untuk aplikasi ini, misalnya /api.";
  if (paths.length > 10) return "Tulis paling banyak 10 awalan.";
  const wrong = paths.find((path) => path.length > 200 || !PATH_RE.test(path));
  if (wrong !== undefined)
    return `${wrong} tidak dapat dipakai. Awali dengan garis miring, misalnya /api.`;
  const double = paths.find((path, i) => paths.some((other, j) => i !== j && covers(other, path)));
  if (double !== undefined) return `${double} sudah tercakup awalan lain.`;
  const used = paths.find((path) => taken.some((one) => covers(one, path) || covers(path, one)));
  return used === undefined ? null : `${used} sudah dipakai aplikasi lain di domain ini.`;
}

/** The first address of an app, without https://. */
export const addressOf = ({ domains, paths }: Pick<AppInfo, "domains" | "paths">): string | null =>
  domains[0] === undefined ? null : `${domains[0]}${paths?.[0] ?? ""}`;

// ---- How they reach each other -----------------------------------------------------------------

const ADDRESS_NAME = /(?:^|_)(?:API|BACKEND|SERVER)(?:_|$)/;
/** Whether a variable probably holds the address of the backend. */
export const wantsBackend = (name: string): boolean =>
  ADDRESS_NAME.test(name) &&
  /(?:URL|URI|HOST|BASE|ORIGIN|ENDPOINT|API|BACKEND)$/.test(name) &&
  !/KEY|SECRET|TOKEN/.test(name);

/** RAM limits of the chosen apps together; a static site has none. */
export const memoryOf = (chosen: Pick<Proposal, "manifest">[]): number =>
  chosen.reduce((sum, { manifest: { memory } }) => {
    return sum + (typeof memory === "string" ? (limitBytes(memory) ?? 0) : 0);
  }, 0);

/** Names that tools put into the pages while they are built, like BUILD_TIME_RE in engine/lib/detect.js. */
const BUILD_TIME_RE = /^(?:VITE_|NEXT_PUBLIC_|PUBLIC_|REACT_APP_)/;

/**
 * Variables that only work during the build and have no value there yet: those of the repository, and those that somebody
 * put on the server, such as with a whole .env. There they change nothing.
 */
export function unsetBuildNames(
  names: Inspection["envNames"],
  onServer: string[],
  buildEnv: Record<string, string>,
): string[] {
  const asked = names.filter(({ buildTime }) => buildTime).map(({ name }) => name);
  const misplaced = onServer.filter((name) => BUILD_TIME_RE.test(name));
  return [...new Set([...asked, ...misplaced])].filter((name) => !Object.hasOwn(buildEnv, name));
}
