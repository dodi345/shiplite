// Panggilan ke API panel. Cookie sesi dikirim otomatis (same-origin); Origin diisi browser.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message =
      typeof data === "object" && data && "error" in data
        ? String((data as { error: unknown }).error)
        : res.statusText;
    throw new ApiError(res.status, message);
  }
  return data as T;
}

export type UnitInfo = {
  active: string;
  sub: string;
  restarts: number;
  memoryBytes: number | null;
  cpuNs: number | null;
  since: string | null;
};
export type ReleaseRef = { release: string; sha: string; at: string; repository?: string };
export type AppInfo = {
  name: string;
  type: "node" | "python" | "static" | null;
  domains: string[];
  port: number | null;
  health: string | null;
  memoryLimit: string | null;
  current: ReleaseRef | null;
  previous: ReleaseRef | null;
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
export type AppDetail = AppInfo & { history: (ReleaseRef & { result: string; error?: string })[] };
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
/** reverted: agent engine yang baru sudah mengembalikan nilai env lama karena restart gagal. */
export type RestartResult = { ok: true } | { ok: false; error: string; reverted?: boolean };
