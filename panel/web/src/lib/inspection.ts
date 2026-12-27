import type { AppInfo, Inspection } from "../api";
import { bytes, limitBytes } from "../format";
import { commandWord } from "./commands";
import type { AppForm } from "./manifest";

// Warnings of the engine (engine/lib/detect*.js) sorted for the page: where they belong, and whether the app can work
// without doing something about them. The texts are the engine's own.

/** Input a warning is shown at. "env" = the variables step; null = above the form. */
export type WarningPlace = keyof AppForm | "env" | null;
export type PlacedWarning = { code: string; text: string; field: WarningPlace; action: boolean };

const PLACES: Record<string, { field: WarningPlace; action?: true }> = {
  "empty-repository": { field: null, action: true },
  "setup-file-unusual": { field: null, action: true },
  "workflow-other": { field: null, action: true },
  "not-recognized": { field: null, action: true },
  "language-unsupported": { field: null, action: true },
  monorepo: { field: null, action: true },
  "path-hides-page": { field: null, action: true },
  "folder-name": { field: null },
  "workspace-folder": { field: null, action: true },
  "workspace-shared": { field: "shared", action: true },
  "next-tracing-root": { field: null, action: true },
  "package-json-invalid": { field: null, action: true },
  wordpress: { field: null, action: true },
  "adapter-unsupported": { field: null, action: true },
  "astro-standalone": { field: null, action: true },
  "django-hosts": { field: null, action: true },
  "start-needed": { field: "start", action: true },
  "start-missing": { field: "start", action: true },
  "entry-missing": { field: "build", action: true },
  "port-fixed": { field: "port", action: true },
  "laravel-key": { field: "env", action: true },
  "symfony-env": { field: "env", action: true },
  "cakephp-env": { field: "env", action: true },
  "cakephp-home": { field: null },
  "cakephp-host": { field: null, action: true },
  "yii-dev-mode": { field: null, action: true },
  "yii-cookie-key": { field: null, action: true },
  "codeigniter-env": { field: "env" },
  "rocket-port": { field: "env", action: true },
  "laravel-database": { field: "env" },
  "laravel-log": { field: "env" },
  "php-limited": { field: "version" },
  "php-none": { field: "version", action: true },
  "php-extension": { field: "version" },
  "php-frankenphp": { field: null, action: true },
  "php-old-code": { field: null, action: true },
  "php-protected-folder": { field: null, action: true },
  "php-public-files": { field: null, action: true },
  "php-htaccess": { field: null },
  "php-version-unknown": { field: "version" },
  "laravel-eol": { field: null },
  "start-guessed": { field: "start" },
  "start-unchecked": { field: "start" },
  "listen-all": { field: "port" },
  "bun-hostname": { field: "port" },
  "many-programs": { field: "build" },
  "lockfile-missing": { field: "build" },
  "composer-lock": { field: "build" },
  "composer-lock-broken": { field: "build", action: true },
  "composer-scripts": { field: "build", action: true },
  "requirements-missing": { field: "build" },
  "version-unsupported": { field: "version" },
  "package-limit": { field: "package" },
  "package-name": { field: "package" },
  "php-public-root": { field: "package" },
  "next-standalone": { field: "package" },
  "bun-size": { field: "package" },
  "laravel-migration": { field: "release" },
  "symfony-var": { field: "shared" },
  "django-sqlite": { field: "shared" },
  "writable-folder": { field: "shared" },
};

/** What must be done first, in the engine's order; then advice. */
export function placeWarnings(warnings: Inspection["warnings"]): PlacedWarning[] {
  const placed = warnings.map(({ code, text }) => {
    const place = Object.hasOwn(PLACES, code) ? PLACES[code] : undefined;
    return { code, text, field: place?.field ?? null, action: place?.action === true };
  });
  return [...placed.filter(({ action }) => action), ...placed.filter(({ action }) => !action)];
}

/**
 * With "php-none" the version is a decision of the person, also when they pick the proposed one. A deploy.json in the
 * repository (`locked`) cannot be changed here, so nothing is asked then.
 */
export const versionUnchosen = (
  placed: PlacedWarning[],
  { locked, chosen }: { locked: boolean; chosen: boolean },
): boolean => !locked && !chosen && placed.some(({ code }) => code === "php-none");

/** The database to propose for this repository; null = propose none. MySQL apps get MariaDB, which needs less RAM. */
export function proposedDatabase({
  database,
}: Pick<Inspection, "database">): { engine: "postgres" | "mariadb"; name: string } | null {
  if (!database?.engine) return null;
  const engine = database.engine === "mysql" ? "mariadb" : "postgres";
  return { engine, name: database.name ?? "" };
}

/** Why this repository cannot be set up yet; the setup job would refuse it. */
export function blockedBy({ commit, existing }: Inspection): "empty" | "manifest" | null {
  if (commit === null) return "empty";
  return existing.deployJsonProblems.length > 0 ? "manifest" : null;
}

/**
 * The app on this server that the deploy.json of the repository names. Renaming it there would make the engine refuse
 * every later deployment, so nobody may be told to.
 */
export function appOfFile<App extends { name: string }>(
  { existing: { deployJson, deployJsonProblems } }: Inspection,
  apps: App[],
): App | undefined {
  if (deployJson === null || deployJsonProblems.length > 0) return undefined;
  return apps.find(({ name }) => name === deployJson.name && name !== "panel");
}

/** `lastDeploy` is absent in older engines. */
type Origin = Pick<AppInfo, "repo" | "current" | "lastDeploy">;

/** The repository an app belongs to: the one it is connected with, or else the one it was last deployed from. */
export const repositoryOf = ({ repo, current, lastDeploy }: Origin): string | undefined =>
  repo?.fullName ?? (current ?? lastDeploy)?.repository;

/** That repository, if it is known to be another one than `fullName`. GitHub ignores case in names. */
export function belongsElsewhere(app: Origin, fullName: string): string | null {
  const own = repositoryOf(app);
  return own === undefined || own.toLowerCase() === fullName.toLowerCase() ? null : own;
}

const REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
/** To be pasted into a terminal as root: a name that is not one of GitHub is never put in it. */
export const linkCommand = (app: string, repo: string | undefined): string =>
  `sudo shiplite github-link ${commandWord(app, "aplikasi")} ${repo !== undefined && REPO.test(repo) ? repo : "pemilik/repo"}`;

/** Every limit is only a ceiling, so more than the RAM of the server is allowed, but worth knowing. */
export function memoryWarning(
  { name, memory }: Pick<AppForm, "name" | "memory">,
  apps: { name: string; memoryLimit: string | null }[],
  totalBytes: number,
): string | null {
  const mine = limitBytes(memory);
  if (mine === null || totalBytes <= 0) return null;
  const others = apps.filter((app) => app.name !== name);
  const sum = others.reduce((total, app) => total + (limitBytes(app.memoryLimit) ?? 0), mine);
  if (sum <= totalBytes) return null;
  return `Jumlah batas RAM semua aplikasi menjadi ${bytes(sum)}, sedangkan RAM server ${bytes(totalBytes)}. Jika semuanya terpakai penuh, aplikasi dapat berhenti. Kecilkan batasnya jika aplikasi ini tidak membutuhkannya.`;
}
