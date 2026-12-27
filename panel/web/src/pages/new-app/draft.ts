import type { Deployment, Inspection, RepoRef } from "../../api";
import type { DomainDns } from "../../lib/dns-words";
import {
  type AppForm,
  defaultsFor,
  domainsOf,
  FOLDER,
  isLanguage,
  sameAsFile,
} from "../../lib/manifest";
import type { SentSetup } from "../../lib/repo-setup";

// Aplikasi yang sudah terdaftar tetapi belum pernah di-deploy: server belum menyimpan deploy.json-nya, jadi isiannya
// diingat di peramban ini supaya penyiapannya dapat dilanjutkan. Kunci dan nilai variabel tidak pernah ada di sini.

/** Steps with an address of their own. By hand: 1 = information, 2 = GitHub, 3 = variables and deployment. */
export type ManualStep = 1 | 2 | 3;
/** The same for an app from a repository. */
export type RepoStepName = "check" | "database" | "variables" | "setup" | "progress";
export type Step = ManualStep | RepoStepName;
const STEPS: readonly Step[] = [1, 2, 3, "check", "database", "variables", "setup", "progress"];
export const stepOf = (text: string | null): Step | null =>
  STEPS.find((step) => String(step) === text) ?? null;
export const isRepoStep = (step: Step | null): step is RepoStepName => typeof step === "string";
/** Where a setup can be continued; the first step of each path only opens on request. */
type SavedStep = Exclude<Step, 1 | "check">;
/** Tanpa `step`: halamannya memilih langkah dari keadaan aplikasi. */
export const setupPath = (app: string, step?: Step) =>
  `/apps/new?app=${app}${step === undefined ? "" : `&step=${step}`}`;

/** Before the app is registered: everything by hand, or one repository. */
export const MANUAL_PATH = "/apps/new?manual=1";
export const repoPath = (id: number) => `/apps/new?repo=${id}`;

/** `folder` = the one of the app in the repository ("" = the root). The server does not know it. */
export type ChosenRepo = RepoRef & { folder?: string };

export type Draft = {
  form: AppForm | null;
  /** DNS modes stored on the server for the domains in `form`. A domain left out is not known in this browser. */
  dns: DomainDns[];
  /** The repository chosen for this app; null = connected by hand. */
  repo: ChosenRepo | null;
  /** The setup last started from this browser; null = none, or not certain. */
  sent: SentSetup | null;
  /** Since when a merged pull request (`of`) waits for its build, in ms. */
  waiting: { of: string; since: number } | null;
  step: SavedStep;
  /** Port yang dipesan saat mendaftar; null = tidak ada, atau tidak diketahui di peramban ini. */
  reserved: number | null;
  /** Baru didaftarkan dan riwayatnya belum pernah dilihat. */
  fresh: boolean;
  /** Waktu deployment terakhir dari sebelum aplikasi didaftarkan (dihapus tanpa datanya, lalu dibuat lagi). */
  before: string | null;
};

type Owner = { username: string; shared: boolean; space: string | null };
let owner: Owner | null = null;
/** Whose drafts are read and written from here on. */
export function ownDrafts(next: Owner | null): void {
  owner = next;
}
/**
 * For what is stored after an answer of the server: the user may have switched spaces by then. The result runs `act` for
 * the owner of now, whoever is the owner at that time.
 */
export function sameOwner(): (act: () => void) => void {
  const mine = owner;
  return (act) => {
    const present = owner;
    owner = mine;
    try {
      act();
    } finally {
      owner = present;
    }
  };
}
/** Names the owner of now in keys of other things that are remembered while an app is added. */
export const draftScope = (): string =>
  owner?.shared ? `${owner.space ?? ""}:${encodeURIComponent(owner.username)}` : "";
/** The key of 0.5, still used by a server with one space. */
const oldKey = (app: string) => `panel-new-app:${app}`;
/** On a shared server another space or account can have an app of the same name. */
const keyOf = (app: string) =>
  owner?.shared
    ? `panel-new-app:${owner.space ?? ""}:${encodeURIComponent(owner.username)}:${app}`
    : oldKey(app);
/** Every key a draft can be under: the main space goes on with those from before the server was shared. */
const keysOf = (app: string) =>
  owner?.shared && owner.space !== "main" ? [keyOf(app)] : [keyOf(app), oldKey(app)];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Isian yang utuh untuk aplikasi ini, atau null. Isinya dapat berasal dari versi panel lain. */
function formOf(value: unknown, app: string): AppForm | null {
  if (!isRecord(value) || value.name !== app) return null;
  // Drafts of 0.4 have no language; its programs were always Go.
  const language = value.language ?? (value.type === "binary" ? "go" : value.type);
  if (!isLanguage(language)) return null;
  const usual = defaultsFor(language);
  if (value.type !== usual.type) return null;
  // Drafts from before 0.9 know no folder.
  const form = { ...FOLDER, base: null, locked: false, ...value, language } as unknown as AppForm;
  if (form.base !== null && !isRecord(form.base)) return null;
  const texts = (list: unknown) => Array.isArray(list) && list.every((v) => typeof v === "string");
  const sound = Object.entries({ ...usual, domain: "" }).every(([key, example]) => {
    const mine = form[key as keyof AppForm];
    if (key === "base") return true;
    if (key === "buildEnv") return isRecord(mine);
    if (key === "port") return mine === null || Number.isInteger(mine);
    return Array.isArray(example) ? texts(mine) : typeof mine === typeof example;
  });
  return sound ? form : null;
}

function repoOf(value: unknown): ChosenRepo | null {
  if (!isRecord(value) || !Number.isInteger(value.id) || typeof value.fullName !== "string")
    return null;
  return {
    id: Number(value.id),
    fullName: value.fullName,
    ...(value.separate === true && { separate: true }),
    ...(typeof value.folder === "string" && { folder: value.folder }),
  };
}

/** Only for the domains in the form: other modes would describe another app. Once there was one, without a list. */
function dnsOf(value: unknown, form: AppForm | null): DomainDns[] {
  const known = form ? domainsOf(form) : [];
  return (Array.isArray(value) ? value : [value]).flatMap((item) => {
    const { domain, mode } = (isRecord(item) ? item : {}) as Partial<DomainDns>;
    if (!domain || !known.includes(domain) || (mode !== "auto" && mode !== "manual")) return [];
    return [{ domain, mode }];
  });
}

function sentOf(value: unknown): SentSetup | null {
  if (!isRecord(value) || typeof value.job !== "string" || typeof value.manifest !== "string")
    return null;
  return { job: value.job, manifest: value.manifest };
}

function waitingOf(value: unknown): Draft["waiting"] {
  if (!isRecord(value) || typeof value.of !== "string" || typeof value.since !== "number")
    return null;
  return { of: value.of, since: value.since };
}

export function readDraft(app: string): Draft | null {
  try {
    const texts = keysOf(app).map((key) => localStorage.getItem(key));
    const saved = JSON.parse(texts.find((text) => text !== null) ?? "null");
    if (!saved) return null;
    const form = formOf(saved.form, app);
    const repo = repoOf(saved.repo);
    const step = stepOf(String(saved.step));
    return {
      form,
      dns: dnsOf(saved.dns, form),
      repo,
      sent: sentOf(saved.sent),
      waiting: waitingOf(saved.waiting),
      step: isRepoStep(step)
        ? step === "check"
          ? "database"
          : step
        : step === 3
          ? 3
          : repo
            ? "database"
            : 2,
      reserved: Number.isInteger(saved.reserved) ? saved.reserved : null,
      fresh: saved.fresh === true,
      before: typeof saved.before === "string" ? saved.before : null,
    };
  } catch {
    return null;
  }
}

function write(app: string, draft: Draft): void {
  try {
    localStorage.setItem(keyOf(app), JSON.stringify(draft));
  } catch {
    // Penyimpanan diblokir: penyiapan tetap dapat diselesaikan selama halaman ini terbuka.
  }
}

/** Only for what the user drops; everything else goes through `endDraft`. */
export function dropDraft(app: string): void {
  try {
    for (const key of keysOf(app)) localStorage.removeItem(key);
  } catch {
    // Tidak ada yang tersimpan.
  }
}

/**
 * The setup is over. What was filled in for a repository is only deleted if a reading of it showed that nothing is lost:
 * not because the app runs, is gone, or the repository could not be read (`inspection` null). A locked form only
 * showed the file.
 */
export function endDraft(app: string, inspection: Inspection | null): void {
  const { form = null, repo = null } = readDraft(app) ?? {};
  if (form !== null && !form.locked && repo !== null) {
    if (inspection?.repo.id !== repo.id || sameAsFile(form, inspection) !== true) return;
  }
  dropDraft(app);
}

/**
 * Sebelum pendaftaran dikirim: jika jawabannya hilang, isiannya tetap ada. Hasilnya mengembalikan yang tersimpan
 * sebelumnya, untuk pendaftaran yang ditolak.
 */
export function startDraft(
  form: AppForm,
  dns: DomainDns[] = [],
  repo: ChosenRepo | null = null,
): () => void {
  const mine = sameOwner();
  const old = readDraft(form.name);
  write(form.name, {
    ...EMPTY,
    form,
    dns,
    repo,
    step: repo ? "database" : 2,
    reserved: form.port,
    fresh: true,
  });
  return () => mine(() => (old ? write(form.name, old) : dropDraft(form.name)));
}

const EMPTY: Draft = {
  form: null,
  dns: [],
  repo: null,
  sent: null,
  waiting: null,
  step: 2,
  reserved: null,
  fresh: false,
  before: null,
};
const update = (app: string, change: Partial<Draft>) =>
  write(app, { ...(readDraft(app) ?? EMPTY), ...change });

/** Isian yang diubah setelah aplikasi terdaftar. */
export const saveForm = (form: AppForm, dns: DomainDns[] = [], repo: ChosenRepo | null = null) =>
  update(form.name, { form, dns, repo, step: repo ? "database" : 2 });
export const saveRepo = (app: string, repo: ChosenRepo) => update(app, { repo });
export const saveStep = (app: string, step: SavedStep) => update(app, { step });

export const saveSent = (app: string, sent: SentSetup | null) => update(app, { sent });

/** Since when this pull request waits for its build: the first time it was seen so, also after a reload. */
export function waitingSince(app: string, of: string, now: number): number {
  const known = readDraft(app)?.waiting;
  if (known?.of === of) return known.since;
  update(app, { waiting: { of, since: now } });
  return now;
}

/** The app that was started from this repository and is not running yet. `unfinished` = names that may be continued. */
export const draftOfRepo = (id: number, unfinished: string[]): string | null =>
  unfinished.find((app) => readDraft(app)?.repo?.id === id) ?? null;

/** Dipanggil dengan keadaan pertama setelah mendaftar: deployment yang sudah ada saat itu berasal dari sebelumnya. */
export function setBaseline(app: string, lastDeploy: Deployment | null): void {
  if (readDraft(app)?.fresh) update(app, { fresh: false, before: lastDeploy?.at ?? null });
}

/**
 * Deployment gagal milik penyiapan ini, untuk aplikasi yang belum memiliki versi berjalan. Riwayat tetap ada saat
 * aplikasi dihapus tanpa datanya, dan engine tidak mengirim waktu pendaftaran: di peramban lain, kegagalan lama
 * tidak dapat dibedakan.
 */
export function recentFailure(
  draft: Draft | null,
  lastDeploy: Deployment | null,
): Deployment | null {
  // Yang berhasil selalu memiliki versi berjalan; tanpa itu, hasilnya dari sebelum aplikasi dihapus.
  if (lastDeploy?.result !== "failed" || draft?.fresh || lastDeploy.at === draft?.before)
    return null;
  return lastDeploy;
}

/**
 * Langkah yang dibuka oleh "Lanjutkan penyiapan". Ada deployment yang masuk = GitHub sudah terhubung. `bound` = the
 * server knows the repository of this app, also if this browser has no draft of it.
 */
export function resumeStep(
  draft: Draft | null,
  lastDeploy: Deployment | null,
  bound = false,
): SavedStep {
  const failed = recentFailure(draft, lastDeploy) !== null;
  if (draft?.repo) return failed ? "progress" : draft.step;
  if (bound) return "progress";
  return failed ? 3 : (draft?.step ?? 2);
}
