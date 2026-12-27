import type { DomainDns } from "./lib/dns-words";
import * as unlocks from "./lib/unlock";
import type { Framework, Language } from "./ui/logos";

// Panggilan ke API panel. Cookie sesi dikirim otomatis (same-origin); Origin diisi browser.
// Rute dan jawabannya: panel/src/http. Kesalahan selalu berupa ApiError dengan pesan yang siap ditampilkan.

export class ApiError extends Error {
  constructor(
    /** 0 = panel tidak terhubung. */
    readonly status: number,
    message: string,
    /** Variabel dan Perintah aplikasi ini perlu dibuka dengan kode 2FA (423). */
    readonly locked = false,
    /** Tidak ada jawaban dari panel sendiri: koneksi putus, atau proxy di depannya yang menjawab. */
    readonly dropped = false,
  ) {
    super(message);
  }
}

export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : "Terjadi kesalahan.";

let sessionEnded: ((message: string) => void) | null = null;
/** Dipanggil saat server menjawab 401: sesi berakhir, tampilkan halaman masuk. */
export function onSessionEnded(handler: ((message: string) => void) | null): void {
  sessionEnded = handler;
}

let space: string | null = null;
/** The space named in every request of this tab; null = none is chosen. */
export function requestSpace(id: string | null): void {
  space = id;
}

let spaceLost: (() => void) | null = null;
/** Called when the server no longer knows the named space for this user: removed, or no longer a member. */
export function onSpaceLost(handler: (() => void) | null): void {
  spaceLost = handler;
}
/** Same text as NO_SPACE of the server (src/http/context.ts). */
const NO_SPACE = "Ruang tidak ditemukan.";
/** An app that does not exist, or is of a space the user is not in: the server tells no difference. */
export const isMissingApp = (message: string): boolean =>
  /tidak terdaftar|^Aplikasi tidak ditemukan/.test(message);

export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(space === null ? {} : { "x-space": space }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      signal,
    });
  } catch {
    throw new ApiError(0, "Tidak ada jawaban dari panel. Periksa koneksi Anda.", false, true);
  }
  const data = (await res.json().catch(() => null)) as Refusal;
  if (res.ok) return data as T;
  throw refusal(path, res.status, data);
}

type Refusal = { error?: unknown; locked?: unknown } | null;
/** The error for an answer that is not OK; a session or a space that is over is told to the page at once. */
function refusal(path: string, status: number, data: Refusal): ApiError {
  const message =
    typeof data?.error === "string" ? data.error : `Panel tidak menjawab (kode ${status}).`;
  if (status === 401 && path !== "/api/login") sessionEnded?.(message);
  if (status === 404 && message === NO_SPACE) spaceLost?.();
  const dropped = typeof data?.error !== "string";
  return new ApiError(status, message, data?.locked === true, dropped);
}

const get = <T>(path: string, signal?: AbortSignal) => api<T>("GET", path, undefined, signal);
const post = <T>(path: string, body: object = {}) => api<T>("POST", path, body);
const put = <T>(path: string, body: object) => api<T>("PUT", path, body);
const del = <T>(path: string, body: object = {}) => api<T>("DELETE", path, body);
const q = encodeURIComponent;

export type UnitInfo = {
  active: string;
  sub: string;
  restarts: number;
  memoryBytes: number | null;
  cpuNs: number | null;
  since: string | null;
};
export type ReleaseRef = {
  release: string;
  sha: string;
  at: string;
  repository?: string;
  /** Judul commit; tidak ada pada deployment dari workflow lama. */
  title?: string;
};
export type Deployment = ReleaseRef & { result: string; error?: string };
/** Where a failure is solved; the panel makes the button (lib/failure-action.ts). */
export type FailureAction = {
  kind:
    | "edit-manifest"
    | "open-run"
    | "variables"
    | "runtime"
    | "logs"
    | "resources"
    | "github-link"
    | "domains"
    | "database"
    | "disk";
  value: string | null;
  /** Only a manager of the server can do it. */
  manager: boolean;
};
/** One explained failure of a deployment, at GitHub or on the server. */
export type Failure = {
  id: string;
  at: string;
  source: "github" | "server";
  sha: string;
  commitTitle: string | null;
  branch: string | null;
  /** false = the cause is not recognised. */
  known: boolean;
  title: string;
  text: string;
  fix: string;
  action: FailureAction | null;
  step: string | null;
  run: { id: number; attempt: number; url: string } | null;
  /** How many times in a row. */
  count: number;
  /** Lines of the log: untrusted text. */
  evidence: string[];
};
/** The latest run of deploy.yml at GitHub. */
export type Build = {
  id: number;
  attempt: number;
  status: "queued" | "running" | "ok" | "failed" | "cancelled";
  sha: string;
  title: string | null;
  url: string;
  startedAt: string;
};
export type AppType = "node" | "python" | "php" | "binary" | "static";
export type RepoRef = {
  id: number;
  fullName: string;
  /** The app has files of its own beside those of other apps in the repository. */
  separate?: boolean;
};
export type AppInfo = {
  name: string;
  /** Its owner; "panel" for the panel itself. */
  space?: string | null;
  type: AppType | null;
  /** null = not known (yet). Absent in older engines, like the next two. */
  language?: Language | null;
  framework?: Framework | null;
  /** The repository whose secrets the server fills in; null = connected by hand. */
  repo?: RepoRef | null;
  /** null = program, situs statis, atau belum pernah di-deploy. */
  runtime: { lang: string; version: string | null } | null;
  /** Nama worker; kosong untuk situs statis dan yang belum pernah di-deploy. */
  workers: string[];
  domains: string[];
  /** The parts of its domains that it answers; empty = all of them. Absent in engines before 0.9. */
  paths?: string[];
  port: number | null;
  health: string | null;
  memoryLimit: string | null;
  current: ReleaseRef | null;
  previous: ReleaseRef | null;
  /** Deployment atau rollback terakhir, termasuk yang gagal. */
  lastDeploy?: Deployment | null;
  /** Why the latest deployment failed, until one succeeds. Absent in engines before 0.8, like `build`. */
  failure?: Omit<Failure, "evidence"> | null;
  build?: Build | null;
  /** A move into its space was interrupted; absent in older engines. */
  movePending?: boolean;
  unit: UnitInfo | null;
  healthCheck: { status: number; ms: number } | null;
  /** Hanya di overview: pecahan menit sehat 24 jam terakhir (null = belum ada data). */
  uptime24h?: number | null;
  /** Backup off-site; null = belum diatur di server. */
  backup?: {
    enabled: boolean;
    lastAt: string | null;
    ok: boolean | null;
    bytes: number | null;
    error: string | null;
    lastSuccessAt: string | null;
  } | null;
  /** Hanya di overview: hasil cek monitor terakhir. */
  lastCheck?: { up: boolean; status: number; ms: number; at: string } | null;
};
export type AppDetail = AppInfo & {
  history: Deployment[];
  /** Newest first; absent in engines before 0.8. */
  failures?: Failure[];
};
export type ServerStats = {
  hostname: string;
  cpus: number;
  load: [number, number, number];
  uptimeSeconds: number;
  memory: { totalBytes: number; availableBytes: number };
  swap: { totalBytes: number; freeBytes: number };
  disk: { totalBytes: number; availableBytes: number };
  updatesPending: number | null;
  rebootRequired: boolean;
};
export type Cert = {
  domain: string;
  validTo: string | null;
  daysLeft: number | null;
  issuer: string | null;
  error: string | null;
  checkedAt: string;
};
export type AlertLevel = "critical" | "warning" | "info";
export type Alert = {
  id: number;
  key: string;
  kind: "state" | "event";
  level: AlertLevel;
  title: string;
  detail: string | null;
  openedAt: string;
  resolvedAt: string | null;
};
export type Overview = {
  /** null for members: the state of the server is for managers. */
  server: ServerStats | null;
  /** Pemakaian CPU menit terakhir (0..1), dari monitor. */
  cpu: number | null;
  apps: AppInfo[];
  certs: Cert[];
  openAlerts: Alert[];
};
export type RangeKey = "1h" | "24h" | "7d";
type MetricsRange = { range: RangeKey; step: number; from: number; to: number };
export type ServerMetrics = MetricsRange & {
  points: {
    t: number;
    cpu: number | null;
    mem: number | null;
    swap: number | null;
    disk: number | null;
  }[];
};
export type AppMetrics = MetricsRange & {
  points: { t: number; up: number | null; ms: number | null; memory: number | null }[];
  uptime: number | null;
};
export type AlertsInfo = {
  open: Alert[];
  recent: Alert[];
  telegram: "off" | "no-chat" | "on";
  discord: "off" | "on";
  /** null = not told: a member of the main space while it uses the channels of the server. */
  unsent: number | null;
  heartbeat: { configured: boolean; okAt: string | null; error: string | null };
  lastTickAt: string | null;
};
export type LogEntry = { time: string; priority: number; message: string };
export type EnvKeys = {
  keys: string[];
  required: string[];
  missing: string[];
  /** Variables set by a database; they change on its page only. Absent in older engines. */
  locked?: Record<string, { id: string; name: string }>;
};
export type AuditEntry = {
  id: number;
  at: string;
  username: string | null;
  cfEmail: string | null;
  ip: string | null;
  action: string;
  target: string | null;
  ok: boolean;
  detail: string | null;
};
export type SpaceName = { id: string; name: string; frozen: boolean };
export type Session = {
  username: string;
  cfEmail: string | null;
  entry: "ip" | "domain" | "tunnel" | "local";
  role: "manager" | "member";
  /** The spaces of this user, the main space first. */
  spaces: SpaceName[];
  /** The server has more than one space. */
  shared: boolean;
  doorWarning: string | null;
  notice: string | null;
};
export type DoorsView = {
  ip: string | null;
  ipOpen: boolean;
  domain: string | null;
  access: { teamDomain: string; aud: string } | null;
  dnsAuto: boolean;
  entry: "ip" | "domain" | "tunnel" | "local";
  tunnel: boolean;
  tunnelHost: string | null;
  /** Tunnel tersambung ke Cloudflare. tunnelHost bisa terisi walau false. */
  tunnelReady: boolean;
  telegram: "off" | "no-chat" | "on";
};
/** skipped: belum pernah di-deploy, nilai hanya disimpan. reverted: gagal dan nilai lama sudah dikembalikan. */
export type RestartResult = { ok: boolean; skipped?: boolean; reverted?: boolean; error?: string };

// ---- Kode 2FA -------------------------------------------------------------------------------

/** Buka Variabel dan Perintah satu aplikasi selama 10 menit di sesi ini. */
export async function unlockApp(app: string, code: string): Promise<void> {
  const accepted = unlocks.opening(app);
  await post<{ until: string }>("/api/unlock", { app, code });
  accepted();
}

/** Catat aplikasi yang ternyata terkunci (423), supaya tampilan meminta kode lagi. */
async function guarded<T>(app: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ApiError && error.locked) unlocks.locked(app);
    throw error;
  }
}

// ---- Aplikasi -------------------------------------------------------------------------------

export type DeployKey = {
  name: string;
  /** Sent only once; never store it. Absent if the app is bound to a repository: the engine sets the secrets. */
  privateKey?: string;
  hostKey: string;
  /** null = alamat server tidak diketahui; minta pengguna mengisinya. */
  host: string | null;
  port: number | null;
};
export type ManifestCheck = {
  problems: string[];
  port: number | null;
  runtime: { lang: string; version: string | null; installed: boolean } | null;
};

export const getApp = (name: string, signal?: AbortSignal) =>
  get<AppDetail>(`/api/apps/${name}`, signal);
/** Makes the server ask GitHub now. */
export const getBuild = (name: string) =>
  get<{ build: Build | null; failure: Failure | null }>(`/api/apps/${name}/build`);
export const checkManifest = (manifest: object) =>
  post<ManifestCheck>("/api/manifest/check", { manifest });
export type AppOrigin = { language: Language; framework: Framework | null; repo?: RepoRef };
/**
 * `dns` = mode of the app's domain, stored before the app is registered; null = no domain. With a repository in
 * `origin` no key is asked for: the setup job makes it and stores it at GitHub.
 */
export async function registerApp(
  {
    name,
    port,
    dns,
    origin,
  }: {
    name: string;
    port: number | null;
    /** Modes of its domains, stored with the same code. */
    dns: DomainDns[];
    origin: AppOrigin;
  },
  code: string,
) {
  const accepted = unlocks.opening(name);
  const key = await post<DeployKey>("/api/apps", {
    name,
    port,
    ...(dns.length > 0 ? { dns } : {}),
    ...(origin.repo ? { key: false } : {}),
    origin,
    code,
  });
  accepted();
  return key;
}
export const rotateKey = (name: string, code: string) =>
  post<DeployKey>(`/api/apps/${name}/key`, { code });
/** `confirm` = nama aplikasi yang diketik pengguna. */
export const removeApp = (
  name: string,
  body: { confirm: string; purge: boolean; removeSecrets: boolean; code: string },
) => post<JobStarted>(`/api/apps/${name}/remove`, body);
export const restartApp = (name: string) => post<{ ok: true }>(`/api/apps/${name}/restart`);
export const rollbackApp = (name: string, confirm: string) =>
  post<{ ok: true }>(`/api/apps/${name}/rollback`, { confirm });
export const getLogs = (name: string, lines: number, worker?: string) =>
  get<LogEntry[]>(
    `/api/apps/${name}/logs?lines=${lines}${worker === undefined ? "" : `&worker=${q(worker)}`}`,
  );

export const getEnv = (name: string) => get<EnvKeys>(`/api/apps/${name}/env`);
/** Satu tulis, satu mulai ulang. Aplikasi harus terbuka (useUnlock). */
export const saveEnv = (name: string, values: Record<string, string>) =>
  guarded(name, put<{ restart: RestartResult }>(`/api/apps/${name}/env`, { values }));
export const removeEnv = (name: string, key: string) =>
  guarded(name, del<{ restart: RestartResult }>(`/api/apps/${name}/env/${key}`));
export const runCommand = (name: string, command: string) =>
  guarded(name, post<JobStarted>(`/api/apps/${name}/exec`, { command }));

// ---- Pekerjaan ------------------------------------------------------------------------------

export type JobType =
  | "app-remove"
  | "github-setup"
  | "app-exec"
  | "dns-sync"
  | "dns-origin"
  | "backup-now"
  | "backup-verify"
  | "backup-restore"
  | "runtime-add"
  | "runtime-update"
  | "runtime-remove"
  | "app-move"
  | "space-freeze"
  | "space-unfreeze"
  | "space-remove"
  | "db-install"
  | "db-uninstall"
  | "db-tools"
  | "db-remove"
  | "db-backup"
  | "db-verify"
  | "db-restore"
  | "db-import"
  | "db-switch"
  | "db-password";
export type JobView = {
  id: string;
  type: JobType;
  target: string | null;
  actor: string;
  startedAt: string;
  finishedAt: string | null;
  /** lost = catatannya masih berjalan, tetapi prosesnya sudah tidak ada. */
  status: "running" | "ok" | "failed" | "stopped" | "lost";
  error: string | null;
};
export type JobStarted = { job: JobView };
/** `offset` untuk permintaan berikutnya; truncated = bagian awal log sudah dibuang. */
export type JobLog = { job: JobView; text: string; offset: number; truncated: boolean };

export const getJobs = () => get<JobView[]>("/api/jobs");
/** Log perintah aplikasi (app-exec) hanya terbaca selama aplikasinya terbuka; selain itu 423. */
export const getJobLog = ({ id, target }: Pick<JobView, "id" | "target">, offset: number) => {
  const request = get<JobLog>(`/api/jobs/${id}?offset=${offset}`);
  return target === null ? request : guarded(target, request);
};
/** Pekerjaan yang tidak lagi ada di daftar; null = sudah tidak ada, atau hasilnya tidak boleh dibaca sesi ini. */
export async function findJob(job: JobView): Promise<JobView | null> {
  try {
    return (await getJobLog(job, 0)).job;
  } catch (error) {
    // Agent tidak membedakan "tidak ada" lewat kode status, hanya lewat pesannya.
    if (error instanceof ApiError && (error.locked || /tidak ditemukan/.test(error.message)))
      return null;
    throw error;
  }
}
export type AppCertificates = {
  domains: { domain: string; state: "ready" | "waiting" | "failed"; reason: string | null }[];
};
/** Whether the domains of the active version can be opened with HTTPS. */
export const getAppCertificates = (name: string) =>
  get<AppCertificates>(`/api/apps/${name}/certificates`);

export const stopJob = (id: string) => post<JobStarted>(`/api/jobs/${id}/stop`);

// ---- Connections ----------------------------------------------------------------------------

export type GithubStatus = {
  /** not-installed = the App exists but is not installed on its account yet. */
  state: "none" | "not-installed" | "ok" | "broken";
  app: { name: string; url: string; owner: string | null } | null;
  /** Number of repositories it may use. */
  repos: number;
  problem: string | null;
};
export type LastTest = { at: string; ok: boolean } | null;
type Linked<S extends string> = { state: S; problem: string | null; lastTest: LastTest };
export type FirstStep = "github" | "domain" | "backup" | "notifications";
/** `state: "ok"` for Cloudflare and storage only means that the credential is stored; see `lastTest`. */
export type Connections = {
  github: GithubStatus & { lastTest: LastTest };
  cloudflare: Linked<"none" | "ok" | "broken">;
  storage: Linked<"none" | "ok" | "broken">;
  telegram: Linked<"none" | "no-chat" | "ok">;
  discord: Linked<"none" | "ok">;
  healthchecks: Linked<"none" | "ok" | "broken">;
  access: Linked<"none" | "ok">;
  steps: { closed: boolean; skipped: FirstStep[] };
};
/** Accounts tested and disconnected through /api/connections; notification channels have their own routes. */
export type AccountKind = "github" | "cloudflare" | "storage";

export const getConnections = () => get<Connections>("/api/connections");
export const testConnection = (kind: AccountKind) =>
  post<{ ok: boolean; problem: string | null; at: string }>(`/api/connections/${kind}/test`);
/** settingsUrl only for GitHub, affected (domains that become manual) only for Cloudflare. */
export const disconnect = (kind: AccountKind, code: string) =>
  del<{ settingsUrl?: string | null; affected?: string[] }>(`/api/connections/${kind}`, { code });
export const saveFirstSteps = (change: Partial<Connections["steps"]>) =>
  put<Connections["steps"]>("/api/connections/steps", change);

export const getGithub = () => get<GithubStatus>("/api/github");
/** `owner` null = personal account. `page` is opened by loading it, not through the router. */
export const startGithub = (owner: string | null, code: string) =>
  post<{ page: string }>("/api/github/start", { ...(owner === null ? {} : { owner }), code });
/** `code` and `state` from GitHub, not the 2FA code. */
export const finishGithub = (body: { code: string; state: string }) =>
  post<GithubStatus>("/api/github/finish", body);

export type Repo = RepoRef & {
  private: boolean;
  pushedAt: string | null;
  /** The apps that use this repository. */
  apps: string[];
};
/** The engine's proposal for one folder of a repository (engine/lib/detect.js). */
export type Proposal = {
  language: Language;
  framework: Framework | null;
  /** "Astro, dari package.json" */
  reason: string;
  /** deploy.json without name, domains and port. */
  manifest: Record<string, unknown>;
  warnings: { code: string; text: string }[];
  envNames: { name: string; buildTime: boolean }[];
  existing: {
    deployJson: Record<string, unknown> | null;
    deployJsonProblems: string[];
    workflow: boolean;
  };
  /** The database server the repository asks for. Absent in older engines. */
  database?: {
    engine: "postgres" | "mysql" | null;
    name: string | null;
    variables: DatabaseVariable[];
    evidence: string | null;
  };
};
/** One of the apps in a repository (engine/lib/detect-apps.js). */
export type FoundApp = Proposal & {
  /** "" = the root. */
  directory: string;
  /** A suggestion. */
  name: string;
  /** library = nothing in it runs or is served. */
  role: "frontend" | "backend" | "library";
  /** Suggested parts of a shared domain, for a backend next to a frontend. */
  paths: string[];
  /** What else in the repository must deploy the app when it changes. */
  watch: string[];
};
/** .shiplite/<name>.json in the repository; `manifest` null = it cannot be read. */
export type AppFile = {
  name: string;
  manifest: Record<string, unknown> | null;
  problems: string[];
  workflow: boolean;
};
export type Inspection = Proposal & {
  repo: RepoRef;
  /** The default branch: merging or pushing there deploys. */
  branch: string;
  /** null = the repository is empty. */
  commit: string | null;
  /** Empty when the repository holds a single app in its root. */
  apps: FoundApp[];
  /** Folders that were not looked into. */
  more: string[];
  /** Folder of a static frontend that the app in the root may serve itself. */
  servedBy: string | null;
  files: AppFile[];
  /** Not from the server: this is the view of one app in the repository (lib/repo-apps.ts). */
  place?: { folder: string; separate: boolean; name: string; watch: string[] };
};
export type SetupProgress = {
  pull: { url: string; state: "open" | "merged" | "closed"; mergedAt: string | null } | null;
  run: {
    url: string;
    status: "queued" | "running" | "ok" | "failed";
    /** The step that failed. */
    step: string | null;
    commit: string;
    /** Stopped by someone at GitHub; its status is "failed". */
    cancelled: boolean;
  } | null;
};

export const getRepos = () => get<Repo[]>("/api/github/repos");
export const inspectRepo = (id: number) => get<Inspection>(`/api/github/repos/${id}`);
type SetupBody = {
  repo: number;
  manifest: object;
  /** For an app with files of its own; `watch` = folders and files whose changes deploy it. */
  separate?: boolean;
  watch?: string[];
  code: string;
};
export const setupRepo = (name: string, body: SetupBody) =>
  post<JobStarted>(`/api/apps/${name}/github`, body);
/** `now` = the time at the server. `fresh` = not an answer of some seconds ago, for after something changed. */
export const getProgress = (name: string, fresh = false) =>
  get<SetupProgress & { now: string }>(`/api/apps/${name}/github${fresh ? "?fresh=1" : ""}`);

// ---- Domain ---------------------------------------------------------------------------------

export type DnsZone = {
  name: string;
  status: string;
  /** null = tidak terbaca. */
  ssl: string | null;
  origin: { kind: "missing" | "foreign" | "here" | "elsewhere"; ip: string | null };
  domains: {
    domain: string;
    app: string;
    state: "ok" | "create" | "fix" | "adopt" | "conflict";
    /** Hanya untuk conflict. */
    reason: string | null;
  }[];
};
export type DnsStatus =
  | { configured: false; serverIp?: string | null }
  | {
      configured: true;
      originIp: string;
      /** Address of this server for a record made by hand; null = unknown. */
      serverIp?: string | null;
      zones: DnsZone[];
      /** Domain yang zonanya tidak ada di akun Cloudflare ini. */
      outside: { domain: string; app: string }[];
      /** Domains whose record the user makes; absent in older engines. */
      manual?: { domain: string; app: string }[];
      /** Every zone the token can reach; null or absent = unknown. `zones` has only the zones in use. */
      zoneNames?: string[] | null;
    };
/** Record of a manual domain as public resolvers see it, and its certificate on this server. */
export type DomainCheck = {
  state: "ok" | "missing" | "elsewhere" | "ipv6" | "unknown";
  a: string[];
  aaaa: string[];
  /** Address of this server; null = unknown. */
  expected: string | null;
  certificate: "ok" | "waiting";
};
export type OriginPlan = {
  moves: {
    zoneId: string;
    zone: string;
    recordId: string;
    from: string;
    to: string;
    apps: string[];
  }[];
  notHere: string[];
  missingCertificates: string[];
};

export const getDns = () => get<DnsStatus>("/api/dns");
export const setupDns = (body: { token: string; originIp: string | null; code: string }) =>
  post<{ zones: { name: string; status: string }[]; originIp: string }>("/api/dns/setup", body);
export const setDomainMode = ({ domain, mode }: DomainDns, code: string) =>
  put<DomainDns>(`/api/domains/${q(domain)}/mode`, { mode, code });
/**
 * The same for all domains of one app, with one code. Before its first deployment only the name of the app tells the server
 * whose domains they are.
 */
export const setDomainModes = (app: string, modes: DomainDns[], code: string) =>
  put<{ ok: true }>("/api/domains/modes", { app, modes, code });
export const checkDomain = (domain: string) => post<DomainCheck>(`/api/domains/${q(domain)}/check`);
/** Tanpa `app` = semua aplikasi. */
export const syncDns = (app?: string) => post<JobStarted>("/api/dns/sync", { app });
export const getOriginPlan = () => get<OriginPlan>("/api/dns/origin");
export const moveOrigin = (body: { confirm: string; force: boolean; code: string }) =>
  post<JobStarted>("/api/dns/origin", body);

// ---- Cadangan -------------------------------------------------------------------------------

export type BackupResult = {
  at: string;
  ok: boolean;
  key: string | null;
  bytes: number | null;
  warnings: string[];
  error: string | null;
  lastSuccessAt: string | null;
};
export type BackupStatus =
  /** `publicKey` = key of the disconnected storage; it can still be used again. */
  | { configured: false; publicKey?: string }
  | {
      configured: true;
      endpointHost: string;
      bucket: string;
      region: string;
      publicKey: string;
      includeEnv: boolean;
      retention: { daily: number; weekly: number; monthly: number };
      nextRunAt: string | null;
      lastRun: { at: string; ok: boolean } | null;
      apps: {
        name: string;
        planned: boolean;
        reason: "static" | "no-backup" | null;
        last: BackupResult | null;
        /** Shared folders with data that are not in the backup; absent in older engines. */
        unlisted?: string[];
      }[];
      /** Absent in older engines, like `removed`. */
      databases?: {
        id: string;
        name: string;
        planned: boolean;
        last: DatabaseBackupResult | null;
      }[];
      /** Removed databases that can be restored as a new one. */
      removed?: { id: string; name: string; engine: DatabaseEngine; removedAt: string }[];
    };
export type BackupFile = { key: string; file: string; at: string; bytes: number };
export type BackupStorage = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
};

export const getBackup = () => get<BackupStatus>("/api/backup");
export const getBackupFiles = (name: string) => get<BackupFile[]>(`/api/backup/${name}`);
/** 48 byte pertama berkas cadangan (base64), untuk menghitung `fileKey` di peramban. */
export const getBackupHeader = (name: string, key: string) =>
  get<{ header: string }>(`/api/backup/${name}/header?key=${q(key)}`);
/** Tanpa `app` = semua aplikasi. */
export const backupNow = (app?: string) => post<JobStarted>("/api/backup/now", { app });
export const verifyBackup = (name: string, body: { key: string; fileKey: string }) =>
  post<JobStarted>(`/api/backup/${name}/verify`, body);
export const restoreBackup = (
  name: string,
  body: { key: string; fileKey: string; withEnv: boolean; confirm: string; code: string },
) => post<JobStarted>(`/api/backup/${name}/restore`, body);
/** publicKey null = tetap memakai kunci yang tersimpan. */
export const saveBackupStorage = (body: {
  storage: BackupStorage;
  publicKey: string | null;
  code: string;
}) => put<{ ok: true }>("/api/backup/storage", body);

// ---- Runtime dan server ---------------------------------------------------------------------

export type Runtime = {
  lang: string;
  version: string | null;
  full: string | null;
  apps: string[];
  latest: string | null;
};
export type RuntimeList = {
  installed: Runtime[];
  available: { lang: string; version: string | null }[];
};
export type Check = {
  name: string;
  status: "ok" | "warn" | "fail" | "skip";
  label: string;
  fix?: string;
};
export type VersionInfo = { version: string | null; commit: string | null; latest: string | null };

export const getRuntimes = () => get<RuntimeList>("/api/runtimes");
/** `version` null = bahasa tanpa versi (Go). */
export const changeRuntime = (
  action: "add" | "update" | "remove",
  lang: string,
  version: string | null,
) => post<JobStarted>("/api/runtimes", { action, lang, version });
export const getChecks = () => get<Check[]>("/api/checks");
export const getVersion = () => get<VersionInfo>("/api/version");

// ---- Spaces ---------------------------------------------------------------------------------

export type SpaceLimits = { memoryMb: number; diskMb: number };
/** What the apps of the active space use. */
export type SpaceUsage = {
  space: string;
  memoryMb: number | null;
  /** CPU time since its apps were started. */
  cpuUsec: number | null;
  /** Measured from time to time, last at `diskAt`. */
  diskMb: number | null;
  diskAt: string | null;
  /** null = no quota. */
  limits: SpaceLimits | null;
  /** Apps outside the limits of the space until they are restarted. */
  pendingRestart: string[];
};

/** For managers only. */
export const getDoors = () => get<DoorsView>("/api/doors");

export const getUsage = () => get<SpaceUsage>("/api/usage");

// For managers only.

export type SpaceMember = { id: number; username: string; role: Session["role"] };
/** All a manager learns about an app of a space they are not in. */
export type SpaceApp = {
  name: string;
  /** State of its service in systemd; null = a site, or not deployed yet. */
  status: string | null;
  domains: string[];
  /** Bytes. */
  memory: number | null;
  /** A move into this space was interrupted. */
  movePending: boolean;
};
export type SpaceView = SpaceName & {
  createdAt: string | null;
  limits: SpaceLimits | null;
  apps: SpaceApp[];
  members: SpaceMember[];
  /** null = could not be measured. */
  usage: SpaceUsage | null;
  /** May be used although they are related to a domain of another space. */
  allowedDomains: string[];
  /** The oldest of the latest backups of its apps; null = there is an app without one, or no app. */
  lastBackup: string | null;
};
export type ServerTotals = SpaceLimits & {
  /** RAM of the system itself, so not for apps. */
  reservedMemoryMb: number;
};
export type SpaceList = {
  spaces: SpaceView[];
  /** Accounts that see nothing until they are added to a space. */
  withoutSpace: SpaceMember[];
  /** null = the figures of the server cannot be read. */
  server: ServerTotals | null;
  /** An even split for one space more than now. */
  suggested: SpaceLimits | null;
};
/** An existing account has access at once (`user`); a new one gets a code. */
export type AddedMember = { user: SpaceMember | null; setup: SetupCode | null };

const spacePath = (id: string, rest = "") => `/api/spaces/${q(id)}${rest}`;
export const getSpaces = () => get<SpaceList>("/api/spaces");
/**
 * With one 2FA code: the space, its first member, and the quota of existing spaces (`limitsOf`). `limitsProblem` = the
 * space was made, but those quotas were refused.
 */
export const createSpace = (body: {
  name: string;
  /** Not sent = no limit. */
  limits?: SpaceLimits;
  limitsOf?: Record<string, SpaceLimits | null>;
  member: string;
  code: string;
}) =>
  post<{ id: string; name: string; limitsProblem: string | null; member: AddedMember }>(
    "/api/spaces",
    body,
  );
export const renameSpace = (id: string, name: string, code: string) =>
  api<SpaceName>("PATCH", spacePath(id), { name, code });
export const saveSpaceLimits = (limits: Record<string, SpaceLimits | null>, code: string) =>
  put<{ ok: true }>("/api/spaces/limits", { limits, code });
/** `role` is of the account, for every space. */
export const addSpaceMember = (
  id: string,
  body: { username: string; role?: SpaceMember["role"]; code: string },
) => post<AddedMember>(spacePath(id, "/members"), body);
export const saveRole = (user: number, role: SpaceMember["role"], code: string) =>
  put<{ ok: true }>(`/api/users/${user}/role`, { role, code });
/** `freeze` = the last member leaves: the space is frozen with the same code. */
export const removeSpaceMember = (
  id: string,
  user: number,
  body: { freeze: boolean; code: string },
) => del<{ ok: true; job: JobView | null }>(spacePath(id, `/members/${user}`), body);
export const allowSpaceDomain = (id: string, domain: string, code: string) =>
  post<{ domain: string }>(spacePath(id, "/domains"), { domain, code });
export const disallowSpaceDomain = (id: string, domain: string, code: string) =>
  del<{ ok: true }>(spacePath(id, `/domains/${q(domain)}`), { code });
export const changeSpace = (id: string, action: "freeze" | "unfreeze", code: string) =>
  post<JobStarted>(spacePath(id, `/${action}`), { code });
/** `confirm` = the name of the space as typed. */
export const removeSpace = (
  id: string,
  body: { confirm: string; withoutBackup: boolean; code: string },
) => post<JobStarted>(spacePath(id, "/remove"), body);
/** What a move will change, as planMove in engine/lib/space-admin.js tells it. */
export type MovePlan = {
  repo: "kept" | "unlinked" | "none";
  /** Unlinked because other apps in the old space use it, so it cannot be linked again; absent in older engines. */
  repoShared?: boolean;
  domains: { domain: string; mode: "kept" | "manual" }[];
  /** kept-at-old: the copies made so far stay in the storage of the space it leaves. */
  backups: "kept-at-old" | "none";
  /** false = the move is refused. */
  diskOk: boolean;
  deployed: boolean;
  /** Those that go along; absent in older engines. */
  databases?: { id: string; name: string; engine: DatabaseEngine; bytes: number | null }[];
  notes: string[];
};
/** `to` = the present space of the app: is there an interrupted move to finish? Refused if there is none. */
export const getMovePlan = (name: string, to: string) =>
  get<MovePlan>(`/api/apps/${name}/move-plan?to=${q(to)}`);
export const moveApp = (name: string, to: string, code: string) =>
  post<JobStarted>(`/api/apps/${name}/move`, { to, code });

// ---- Pengaturan -----------------------------------------------------------------------------

export type PanelUser = { id: number; username: string; createdAt: string };
/** Kode penyiapan, hanya ditampilkan sekali. */
export type SetupCode = { code: string; expiresAt: string };

export const getUsers = () => get<PanelUser[]>("/api/users");
export const addUser = (username: string, code: string) =>
  post<SetupCode>("/api/users", { username, code });
export const resetUser = (id: number, code: string) =>
  post<SetupCode>(`/api/users/${id}/reset`, { code });
export const removeUser = (id: number, code: string) =>
  del<{ ok: true }>(`/api/users/${id}`, { code });

export type NotificationKey =
  | "TELEGRAM_BOT_TOKEN"
  | "TELEGRAM_CHAT_ID"
  | "DISCORD_WEBHOOK_URL"
  | "HEALTHCHECKS_PING_URL"
  | "ALERT_TIMEZONE"
  | "DAILY_SUMMARY_TIME";
/** "" = hapus pengaturan itu. */
export type NotificationValues = Partial<Record<NotificationKey, string>>;
export type Notifications = {
  telegram: "off" | "no-chat" | "on";
  discord: "off" | "on";
  heartbeat: boolean;
  /** Waktu mulai panel, untuk waitForPanel. */
  startedAt: string;
  lastSave: { at: string; state: "pending" | "applied" | "failed"; error: string | null } | null;
  /** "HH:MM"; null = ringkasan harian dimatikan. */
  summaryTime: string | null;
  timezone: string;
};

export const getNotifications = (signal?: AbortSignal) =>
  get<Notifications>("/api/notifications", signal);
export const testNotification = (channel: "telegram" | "discord", values: NotificationValues) =>
  post<{ ok: true }>("/api/notifications/test", { channel, values });
/** Panel memulai ulang dirinya setelah menjawab; lanjutkan dengan waitForPanel(startedAt). */
export const saveNotifications = (values: NotificationValues, code: string) =>
  put<{ startedAt: string }>("/api/notifications", { values, code });

/** Channels of the active space itself. */
export type SpaceNotifications = {
  telegram: "off" | "no-chat" | "on";
  discord: "off" | "on";
  /** Only the last digits. */
  chatId: string | null;
  /** The main space without channels of its own uses those of the server. */
  usesServer: boolean;
};
export const getSpaceNotifications = () => get<SpaceNotifications>("/api/notifications/space");
/** Works at once; the panel does not restart. */
export const saveSpaceNotifications = (values: NotificationValues, code: string) =>
  put<SpaceNotifications>("/api/notifications/space", { values, code });
/** Without `values` the saved ones are tested. */
export const testSpaceNotification = (
  channel: "telegram" | "discord",
  values?: NotificationValues,
) => post<{ ok: true }>("/api/notifications/space/test", { channel, values });

// ---- Databases ------------------------------------------------------------------------------

/** Engines that Shiplite installs and creates databases in; a connected database may also be MySQL. */
export type ServiceEngine = "postgres" | "mariadb";
export type DatabaseEngine = ServiceEngine | "mysql";
export type DatabaseTls = "off" | "verify" | "unverified";
export type DatabaseVariable = {
  name: string;
  part: "connection" | "host" | "port" | "database" | "user" | "password" | "url";
  /** Start of the address, or the value of DB_CONNECTION. */
  scheme?: string;
};
export type DatabaseConnection = {
  engine: DatabaseEngine;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  tls: DatabaseTls;
  ca: string | null;
  /** The query of the address. */
  options: string;
};
/** Holds a password: keep it in memory only, never in a draft or in storage. */
export type ConnectionInput = DatabaseConnection | { url: string; tls?: DatabaseTls; ca?: string };
export type DatabaseView = {
  id: string;
  name: string;
  origin: "created" | "connected";
  engine: DatabaseEngine;
  host: string;
  port: number;
  database: string;
  user: string;
  /** The host is this server. */
  local: boolean;
  tls: DatabaseTls;
  backup: boolean;
  connectionLimit: number | null;
  /** null = not known; always so for a connected database. */
  connections: number | null;
  bytes: number | null;
  createdAt: string;
  /** Only when it had to go and is still there: why. It can then be removed again or forgotten, and nothing else. */
  removalProblem?: string;
  links: { app: string; variables: DatabaseVariable[] }[];
  /** Databases it was switched away from, oldest last. */
  previous: PreviousDatabase[];
  /** Apps that are not linked but still use it, so they stop working when it is removed. */
  unlinkedUsers?: string[];
  lastBackup: DatabaseBackupResult | null;
};
/** It can be used again until then. keptFor: that is over, but these apps still have its user in their variables; [] = only an app elsewhere. */
export type PreviousDatabase = {
  database: string;
  /** host:port; an older engine does not say it. */
  server?: string;
  until: string;
  keptFor?: string[];
};
export type DatabaseBackupResult = {
  at: string;
  ok: boolean;
  key: string | null;
  bytes: number | null;
  warnings: string[];
  error: string | null;
  lastSuccessAt: string | null;
};
/** What a manager sees of a database of any space. */
export type ManagedDatabase = Omit<
  DatabaseView,
  "host" | "port" | "database" | "user" | "links" | "previous" | "lastBackup"
> & { links: { app: string }[]; lastBackup: { ok: boolean; at: string } | null };
export type DatabaseService = {
  engine: ServiceEngine;
  state: "absent" | "ours" | "existing" | "blocked";
  product: DatabaseEngine;
  version: string | null;
  port: number | null;
  running: boolean;
  problem: string | null;
};
/** For managers only. */
export type DatabaseServiceDetail = DatabaseService & {
  memoryMb: number | null;
  /** Absent in older engines. */
  memoryBytes?: number | null;
  databases: number;
  /** Only while absent. */
  estimate: { availableMb: number; afterMb: number; needsConsent: boolean } | null;
};
export type DatabaseTool = "postgresql-client-16" | "mariadb-client";
export type DatabaseTest =
  | { missing: DatabaseTool }
  | {
      steps: {
        step: "address" | "port" | "login" | "database" | "create-table";
        ok: boolean;
        ms: number;
        problem: string | null;
      }[];
      server: { product: DatabaseEngine; version: string } | null;
      encrypted: boolean | null;
    };
/** The only answer with a password. */
export type DatabaseSecret = {
  engine: DatabaseEngine;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  url: string;
};
export type DatabaseChanged = { database: DatabaseView; restart: RestartResult | null };
/** An app to link at once. `replace` = its variables that already have another value may be overwritten. */
export type DatabaseLink = { app?: string; variables?: DatabaseVariable[]; replace?: boolean };

const databasePath = (id: string, rest = "") => `/api/databases/${q(id)}${rest}`;
/** Writing variables of an app needs it to be open (useUnlock), as with saveEnv. */
const guardedLink = <T>(app: string | undefined, request: Promise<T>): Promise<T> =>
  app === undefined ? request : guarded(app, request);

export const getDatabases = () =>
  get<{ databases: DatabaseView[]; services: DatabaseService[] }>("/api/databases");
/** For managers only. `unreadable` = ids of the spaces whose databases are missing. */
export const getDatabaseOverview = () =>
  get<{
    services: DatabaseServiceDetail[];
    /** Are the programs for a newer PostgreSQL installed? Absent in older engines. */
    tools?: { "17": boolean; "18": boolean };
    databases: (ManagedDatabase & { space: string })[];
    unreadable?: string[];
  }>("/api/databases/overview");
/** The real name that would be used now, such as "toko_2" when "toko" is taken. */
export const getDatabaseName = (engine: ServiceEngine, name: string) =>
  get<{ database: string }>(`/api/databases/name?engine=${engine}&name=${q(name)}`);
export const getDatabase = (id: string) => get<DatabaseView>(databasePath(id));
export const createDatabase = (body: DatabaseLink & { engine: ServiceEngine; name: string }) =>
  guardedLink(body.app, post<DatabaseChanged>("/api/databases", body));
export const connectDatabase = (
  body: DatabaseLink & { name: string; connection: ConnectionInput; backup: boolean },
) => guardedLink(body.app, post<DatabaseChanged>("/api/databases/connect", body));
export const testNewDatabase = (connection: ConnectionInput) =>
  post<DatabaseTest>("/api/databases/test", { connection });
export const testDatabase = (id: string) => post<DatabaseTest>(databasePath(id, "/test"));
export const installDatabaseTool = (tool: DatabaseTool) =>
  post<JobStarted>("/api/databases/tools", { tool });
/** `consent` = install although little RAM is left. */
export const installDatabaseService = (engine: ServiceEngine, consent: boolean) =>
  post<JobStarted>(`/api/databases/services/${engine}/install`, { consent });
export const removeDatabaseService = (engine: ServiceEngine, code: string) =>
  post<JobStarted>(`/api/databases/services/${engine}/uninstall`, { code });
export const linkDatabase = (
  id: string,
  body: { app: string; variables: DatabaseVariable[]; replace?: boolean },
) => guarded(body.app, post<DatabaseChanged>(databasePath(id, "/links"), body));
export const unlinkDatabase = (id: string, app: string, keepValues: boolean) =>
  guarded(app, del<DatabaseChanged>(databasePath(id, `/links/${q(app)}`), { keepValues }));
/** The programs for a newer PostgreSQL, for managers: it changes the server. */
export const installNewerTools = (version: 17 | 18, code: string) =>
  post<JobStarted>("/api/databases/tools/newer", { version, code });
/** Are the programs for a newer PostgreSQL installed? Nothing in it = an older engine. */
export const getNewerTools = () => get<{ "17"?: boolean; "18"?: boolean }>("/api/databases/tools");
/** Whether a connected database is in the daily backup. */
export const setDatabaseBackup = (id: string, backup: boolean) =>
  api<DatabaseView>("PATCH", databasePath(id), { backup });
export const revealDatabase = (id: string, code: string) =>
  post<DatabaseSecret>(databasePath(id, "/reveal"), { code });
export const limitDatabase = (id: string, limit: number) =>
  post<ManagedDatabase>(databasePath(id, "/limit"), { limit });
/** One without apps, connected or with a `removalProblem`; the data stays where it is, `note` says what stays here. */
export const forgetDatabase = (id: string) =>
  post<{ ok: true; note?: string }>(databasePath(id, "/forget"));
/** `name` = as typed. Without `withoutBackup` a last backup is made first. */
export const removeDatabase = (id: string, name: string, code: string, withoutBackup: boolean) =>
  post<JobStarted>(databasePath(id, "/remove"), { name, withoutBackup, code });
/** Also for a removed database (`removed` of getBackup). */
export const getDatabaseBackups = (id: string) => get<BackupFile[]>(databasePath(id, "/backups"));
export const getDatabaseBackupHeader = (id: string, key: string) =>
  get<{ header: string }>(databasePath(id, `/backups/header?key=${q(key)}`));
export const backupDatabase = (id: string) => post<JobStarted>(databasePath(id, "/backups"));
export const verifyDatabaseBackup = (id: string, body: { key: string; fileKey: string }) =>
  post<JobStarted>(databasePath(id, "/backups/verify"), body);
/**
 * `connection` = the empty database to fill, required for a connected one (memory only, as every ConnectionInput).
 * `as` = the name of the new database, only and always for a removed one.
 */
export const restoreDatabase = (
  id: string,
  body: {
    key: string;
    fileKey: string;
    connection?: ConnectionInput;
    as?: string;
    code: string;
  },
) => post<JobStarted>(databasePath(id, "/backups/restore"), body);
/** `until` as in the list: two on different servers can have the same name. */
export const switchBackDatabase = (
  id: string,
  { database, until }: Pick<PreviousDatabase, "database" | "until">,
  code: string,
) => post<JobStarted>(databasePath(id, "/previous"), { database, until, code });
/**
 * Sends a SQL file for an import. With XMLHttpRequest, because fetch does not tell how far it is. `onSent` gets the bytes
 * that were sent so far. Aborting `signal` rejects with an AbortError.
 */
export function uploadSql(
  id: string,
  file: Blob,
  { onSent, signal }: { onSent: (bytes: number) => void; signal: AbortSignal },
): Promise<{ upload: string; bytes: number }> {
  const path = databasePath(id, "/import/upload");
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const lost = () =>
      reject(
        new ApiError(0, "Unggahan terputus. Periksa koneksi Anda, lalu coba lagi.", false, true),
      );
    request.open("POST", path);
    request.setRequestHeader("content-type", "application/octet-stream");
    if (space !== null) request.setRequestHeader("x-space", space);
    request.responseType = "json";
    request.upload.onprogress = ({ loaded }) => onSent(loaded);
    request.onerror = lost;
    request.ontimeout = lost;
    request.onabort = () => reject(new DOMException("aborted", "AbortError"));
    request.onload = () => {
      const { status, response } = request;
      if (status === 200 && response !== null) return resolve(response);
      // A proxy in front of the panel has a limit of its own.
      if (status === 413 && typeof response?.error !== "string")
        return reject(new ApiError(413, "Berkas itu terlalu besar untuk dikirim lewat panel."));
      reject(refusal(path, status, response));
    };
    signal.addEventListener("abort", () => request.abort(), { once: true });
    if (signal.aborted) return reject(new DOMException("aborted", "AbortError"));
    request.send(file);
  });
}
/** Exactly one of `upload` (from uploadSql) and `connection` (memory only, as every ConnectionInput). */
export const importDatabase = (
  id: string,
  body: ({ upload: string } | { connection: ConnectionInput }) & { code: string },
) => post<JobStarted>(databasePath(id, "/import"), body);
export const resetDatabasePassword = (id: string, code: string) =>
  post<JobStarted>(databasePath(id, "/password"), { code });
