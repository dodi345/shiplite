import type { AppInfo, Failure, FailureAction } from "../api";
import { dateTime, langLabel } from "../format";
import { repositoryOf } from "./inspection";
import { repoFiles } from "./manifest";

// The engine explains a failure and names the kind of place where it is solved; the panel turns that into one button.
// The address is made here from the kind and the data of the app. Nothing from a log is ever in it.

export type ActionLink = {
  label: string;
  /** A page of this panel. */
  to?: string;
  /** An address at GitHub. */
  href?: string;
  /** Instead of an address: who can do this. */
  note?: string;
};
type Place = {
  label: string;
  to?: string | null;
  href?: string | null;
  /** The page itself opens only for managers. */
  managers?: true;
};

/** The same words as in a message about the failure (panel/src/monitor/monitor.ts). */
const MANAGERS_ONLY = "Langkah ini hanya dapat dilakukan oleh pengelola server.";
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[\w.-]+$/;

/** The address itself if it is one of GitHub, or else null. */
export function githubAddress(address: string | null | undefined): string | null {
  return address?.startsWith("https://github.com/") ? address : null;
}

function repositoryAddress(app: AppInfo): string | null {
  const name = repositoryOf(app);
  return name !== undefined && REPOSITORY.test(name) ? `https://github.com/${name}` : null;
}

/** The editor on the branch that was built, or the file on the default branch. */
function manifestAddress(
  { name, repo }: AppInfo,
  repository: string | null,
  branch: string | null,
): string | null {
  if (repository === null) return null;
  const file = repoFiles(name, repo?.separate).manifest;
  const parts = branch?.split("/") ?? [];
  const usable =
    parts.length > 0 &&
    parts.every((part) => !["", ".", ".."].includes(part) && !/\p{Surrogate}/u.test(part));
  return usable
    ? `${repository}/edit/${parts.map(encodeURIComponent).join("/")}/${file}`
    : `${repository}/blob/HEAD/${file}`;
}

/** The log page shows the version that runs: nothing before the first one, and only the workers of that version. */
const hasLog = ({ current, workers }: AppInfo, worker: string | null) =>
  current !== null && (worker === null || workers.includes(worker));

export function failureAction(
  action: FailureAction | null,
  app: AppInfo,
  {
    manager,
    branch = null,
    run = null,
  }: {
    /** The reader manages the server. */
    manager: boolean;
    branch?: string | null;
    /** Address of the build. */
    run?: string | null;
  },
): ActionLink | null {
  if (action === null) return null;
  const page = `/apps/${app.name}`;
  const service = app.type !== "static";
  const repository = repositoryAddress(app);
  const { value } = action;
  const places: Record<FailureAction["kind"], Place> = {
    "edit-manifest": {
      label: "Ubah di GitHub",
      href: manifestAddress(app, repository, branch),
    },
    "open-run": {
      label: "Buka build di GitHub",
      href: githubAddress(run) ?? (repository && `${repository}/actions`),
    },
    variables: {
      label: "Buka Variabel",
      to: service ? `${page}/env` : null,
    },
    runtime: {
      label: value ? `Pasang ${value}` : "Buka Runtime",
      to: "/runtimes",
      managers: true,
    },
    logs: { label: "Buka log", to: service && hasLog(app, value) ? `${page}/logs` : null },
    resources: {
      label: "Lihat batas RAM",
      to: `${page}/settings`,
    },
    // A new key, and all secrets to GitHub again: pages/app/Settings.
    "github-link": {
      label: "Perbarui sambungan GitHub",
      to: `${page}/settings#github`,
    },
    domains: { label: "Buka Domain", to: "/domains" },
    database: { label: "Buka Database", to: "/databases" },
    // The quota of a space is set on its own page.
    disk: {
      label: app.space ? "Lihat jatah ruang" : "Lihat kondisi server",
      to: app.space ? `/spaces/${encodeURIComponent(app.space)}` : "/server",
      managers: true,
    },
  };
  // A kind of a newer engine has no place here.
  if (!Object.hasOwn(places, action.kind)) return null;
  const { label, to, href, managers } = places[action.kind];
  if (!manager && (action.manager || managers)) return { label, note: MANAGERS_ONLY };
  if (to) return { label, to };
  return href ? { label, href } : null;
}

/** For asking someone else. All of it was masked by the engine, and it is shown before it is copied. */
export function failureReport(failure: Omit<Failure, "evidence"> & Partial<Failure>, app: AppInfo) {
  const { title, text, fix, step, count, evidence = [] } = failure;
  return [
    `Aplikasi: ${app.name} (${langLabel(app)})`,
    `Waktu: ${dateTime(failure.at)}${count > 1 ? `, sudah ${count} kali` : ""}`,
    `Tempat: ${failure.source === "github" ? "build di GitHub" : "server"}`,
    `Commit: ${failure.sha.slice(0, 7)}`,
    ...(step ? [`Langkah: ${step}`] : []),
    "",
    title,
    text,
    "",
    "Yang perlu dilakukan:",
    fix,
    ...(evidence.length > 0 ? ["", "Bukti:", ...evidence] : []),
  ].join("\n");
}
