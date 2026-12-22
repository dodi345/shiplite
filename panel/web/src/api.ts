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
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      signal,
    });
  } catch {
    throw new ApiError(0, "Tidak ada jawaban dari panel. Periksa koneksi Anda.", false, true);
  }
  const data = (await res.json().catch(() => null)) as { error?: unknown; locked?: unknown } | null;
  if (res.ok) return data as T;
  const message =
    typeof data?.error === "string" ? data.error : `Panel tidak menjawab (kode ${res.status}).`;
  if (res.status === 401 && path !== "/api/login") sessionEnded?.(message);
  const dropped = typeof data?.error !== "string";
  throw new ApiError(res.status, message, data?.locked === true, dropped);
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
export type AppType = "node" | "python" | "php" | "binary" | "static";
export type RepoRef = { id: number; fullName: string };
export type AppInfo = {
  name: string;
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
  port: number | null;
  health: string | null;
  memoryLimit: string | null;
  current: ReleaseRef | null;
  previous: ReleaseRef | null;
  /** Deployment atau rollback terakhir, termasuk yang gagal. */
  lastDeploy?: Deployment | null;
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
export type AppDetail = AppInfo & { history: Deployment[] };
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
  server: ServerStats;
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
  unsent: number;
  heartbeat: { configured: boolean; okAt: string | null; error: string | null };
  lastTickAt: string | null;
};
export type LogEntry = { time: string; priority: number; message: string };
export type EnvKeys = { keys: string[]; required: string[]; missing: string[] };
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
export type Session = {
  username: string;
  cfEmail: string | null;
  entry: "ip" | "domain" | "tunnel" | "local";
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
  | "runtime-remove";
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
  /** The app that uses this repository. */
  app: string | null;
};
/** The engine's proposal for one repository (engine/lib/detect.js). */
export type Inspection = {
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
  repo: RepoRef;
  /** The default branch: merging or pushing there deploys. */
  branch: string;
  /** null = the repository is empty. */
  commit: string | null;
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
export const setupRepo = (name: string, body: { repo: number; manifest: object; code: string }) =>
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
  | { configured: false }
  | {
      configured: true;
      originIp: string;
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

export const getDoors = () => get<DoorsView>("/api/doors");
export const getDns = () => get<DnsStatus>("/api/dns");
export const setupDns = (body: { token: string; originIp: string | null; code: string }) =>
  post<{ zones: { name: string; status: string }[]; originIp: string }>("/api/dns/setup", body);
export const setDomainMode = ({ domain, mode }: DomainDns, code: string) =>
  put<DomainDns>(`/api/domains/${q(domain)}/mode`, { mode, code });
/** The same for all domains of one app, with one code. */
export const setDomainModes = (modes: DomainDns[], code: string) =>
  put<{ ok: true }>("/api/domains/modes", { modes, code });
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
      }[];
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
