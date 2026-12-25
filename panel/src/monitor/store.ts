import { type DatabaseSync, inTransaction } from "../db.js";
import { MAIN_SPACE, PANEL_SPACE } from "../store.js";

// Metrik per menit, sertifikat, peringatan, dan antrean pesan Telegram. Satu database dengan
// data login panel (data/panel.db). Semua waktu = epoch milidetik (UTC).

const SCHEMA = `
CREATE TABLE IF NOT EXISTS server_samples (
  ts             INTEGER PRIMARY KEY,
  cpu            REAL,
  load1          REAL    NOT NULL,
  mem_total      INTEGER NOT NULL,
  mem_available  INTEGER NOT NULL,
  swap_total     INTEGER NOT NULL,
  swap_free      INTEGER NOT NULL,
  disk_total     INTEGER NOT NULL,
  disk_available INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_samples (
  ts       INTEGER NOT NULL,
  app      TEXT    NOT NULL,
  up       INTEGER NOT NULL,
  status   INTEGER NOT NULL,
  ms       INTEGER NOT NULL,
  active   TEXT,
  memory   INTEGER,
  restarts INTEGER,
  PRIMARY KEY (app, ts)
);
CREATE INDEX IF NOT EXISTS app_samples_ts ON app_samples (ts);
CREATE TABLE IF NOT EXISTS certs (
  domain     TEXT    PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  valid_to   INTEGER,
  issuer     TEXT,
  error      TEXT
);
CREATE TABLE IF NOT EXISTS alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  key         TEXT    NOT NULL,
  kind        TEXT    NOT NULL CHECK (kind IN ('state', 'event')),
  level       TEXT    NOT NULL CHECK (level IN ('critical', 'warning', 'info')),
  title       TEXT    NOT NULL,
  detail      TEXT,
  opened_at   INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open ON alerts (key) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS alerts_opened ON alerts (opened_at);
CREATE TABLE IF NOT EXISTS outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel    TEXT    NOT NULL DEFAULT 'telegram',
  created_at INTEGER NOT NULL,
  text       TEXT    NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  sent_at    INTEGER,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sampled_apps (
  app   TEXT PRIMARY KEY,
  space TEXT NOT NULL
);
`;
/**
 * Columns added in 0.6: the space an alert is about, and the space whose channels a message goes to. NULL = the server,
 * and in alerts also what panel 0.5 wrote.
 */
const SPACE_COLUMNS = ["alerts", "outbox"] as const;

const DAY = 86_400_000;
/** Metrik disimpan 8 hari (grafik paling panjang 7 hari). */
export const SAMPLE_RETENTION_MS = 8 * DAY;
const ALERT_RETENTION_MS = 90 * DAY;
const OUTBOX_RETENTION_MS = 7 * DAY;

export type ServerSample = {
  ts: number;
  cpu: number | null;
  load1: number;
  memTotal: number;
  memAvailable: number;
  swapTotal: number;
  swapFree: number;
  diskTotal: number;
  diskAvailable: number;
};

export type AppSample = {
  ts: number;
  app: string;
  up: boolean;
  /** Status HTTP health check; 0 = tidak menjawab. */
  status: number;
  ms: number;
  /** ActiveState systemd; null untuk situs statis. */
  active: string | null;
  memory: number | null;
  restarts: number | null;
};

export type CertRow = {
  domain: string;
  checkedAt: number;
  validTo: number | null;
  issuer: string | null;
  error: string | null;
};

export type AlertLevel = "critical" | "warning" | "info";
const LEVEL_RANK: Record<AlertLevel, number> = { info: 0, warning: 1, critical: 2 };

/** Who is told: the space it is about, the managers through the server's channels, or both. */
export type Audience = "space" | "manager" | "both";
/** Every kind of alert. Those for a space have a key `<kind>:<what it is about>`, the others only `<kind>`. */
export const AUDIENCE = {
  app: "space",
  crash: "space",
  deploy: "space",
  backup: "space",
  "db-backup": "space",
  "db-service": "space",
  "db-connections": "space",
  "db-unreachable": "space",
  cert: "space",
  runtime: "space",
  "quota-ram": "both",
  "quota-disk": "both",
  ram: "manager",
  disk: "manager",
  agent: "manager",
  tunnel: "manager",
} as const satisfies Record<string, Audience>;
export type AlertKind = keyof typeof AUDIENCE;
type KindFor<A extends Audience> = {
  [K in AlertKind]: (typeof AUDIENCE)[K] extends A ? K : never;
}[AlertKind];
export type AlertKey = KindFor<"manager"> | `${KindFor<"space" | "both">}:${string}`;
/** `subject`: app, domain or space; null for a matter of the server. */
export function parseAlertKey(key: string): { kind: string; subject: string | null } {
  const colon = key.indexOf(":");
  return colon === -1
    ? { kind: key, subject: null }
    : { kind: key.slice(0, colon), subject: key.slice(colon + 1) };
}
/**
 * A service that is down has an alert for the managers, `db-service:<engine>`, and one for every space that uses it, with
 * the space behind that and only its own databases in the text. Managers read the first one only.
 */
export const isSpaceCopy = (key: string): boolean => /^db-service:[^:]+:/.test(key);
const KINDS_FOR_BOTH = JSON.stringify(
  Object.entries(AUDIENCE).flatMap(([kind, audience]) => (audience === "both" ? [kind] : [])),
);

export type Alert = {
  id: number;
  key: string;
  kind: "state" | "event";
  level: AlertLevel;
  title: string;
  detail: string | null;
  openedAt: number;
  resolvedAt: number | null;
  /** Owner when it was opened: a space, or "panel" for the panel app. null = the server, or not known (panel 0.5). */
  space: string | null;
};
/** Whose alerts are asked for. */
export type AlertView = {
  spaces: string[];
  /** Also those of the server and of the panel app, and all for both audiences. */
  manager: boolean;
  /** Decides about alerts of an app or domain without a space, which panel 0.5 wrote. Without it they are left out. */
  legacy?: (alert: Alert) => boolean;
};

export type OutboxMessage = { id: number; createdAt: number; text: string; attempts: number };

export type ServerPoint = {
  t: number;
  cpu: number | null;
  mem: number | null;
  swap: number | null;
  disk: number | null;
};
export type AppPoint = { t: number; up: number | null; ms: number | null; memory: number | null };

type Row = Record<string, unknown>;
const num = (value: unknown): number | null => (value === null ? null : Number(value));
const str = (value: unknown): string | null => (value === null ? null : String(value));

const toAppSample = (row: Row): AppSample => ({
  ts: Number(row.ts),
  app: String(row.app),
  up: row.up === 1,
  status: Number(row.status),
  ms: Number(row.ms),
  active: str(row.active),
  memory: num(row.memory),
  restarts: num(row.restarts),
});

const toServerSample = (row: Row): ServerSample => ({
  ts: Number(row.ts),
  cpu: num(row.cpu),
  load1: Number(row.load1),
  memTotal: Number(row.mem_total),
  memAvailable: Number(row.mem_available),
  swapTotal: Number(row.swap_total),
  swapFree: Number(row.swap_free),
  diskTotal: Number(row.disk_total),
  diskAvailable: Number(row.disk_available),
});

const toAlert = (row: Row): Alert => ({
  id: Number(row.id),
  key: String(row.key),
  kind: row.kind === "event" ? "event" : "state",
  level: row.level === "critical" || row.level === "warning" ? row.level : "info",
  title: String(row.title),
  detail: str(row.detail),
  openedAt: Number(row.opened_at),
  resolvedAt: num(row.resolved_at),
  space: str(row.space),
});

/** `everShared`: see store.ts. Without it: one space. */
export function createMonitorStore(db: DatabaseSync, everShared: () => boolean = () => false) {
  db.exec(SCHEMA);
  // Database dari versi sebelum Discord: outbox belum punya kolom channel (semua pesan Telegram).
  const outboxColumns = db.prepare("PRAGMA table_info(outbox)").all() as { name: string }[];
  if (!outboxColumns.some((c) => c.name === "channel"))
    db.exec("ALTER TABLE outbox ADD COLUMN channel TEXT NOT NULL DEFAULT 'telegram'");
  for (const table of SPACE_COLUMNS) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((c) => c.name === "space"))
      db.exec(`ALTER TABLE ${table} ADD COLUMN space TEXT`);
  }
  // As long as there was only the main space, whatever is about an app or a domain can only be of it.
  if (!everShared())
    db.exec(
      `UPDATE alerts SET space = CASE WHEN key LIKE '%:panel' THEN '${PANEL_SPACE}' ELSE '${MAIN_SPACE}' END
        WHERE space IS NULL AND instr(key, ':') > 0`,
    );

  const listCerts = (): CertRow[] =>
    (db.prepare("SELECT * FROM certs ORDER BY domain").all() as Row[]).map((row) => ({
      domain: String(row.domain),
      checkedAt: Number(row.checked_at),
      validTo: num(row.valid_to),
      issuer: str(row.issuer),
      error: str(row.error),
    }));

  const findOpenAlert = (key: string): Alert | null => {
    const row = db.prepare("SELECT * FROM alerts WHERE key = ? AND resolved_at IS NULL").get(key) as
      | Row
      | undefined;
    return row ? toAlert(row) : null;
  };

  return {
    insertServerSample(s: ServerSample): void {
      db.prepare(
        `INSERT OR REPLACE INTO server_samples
           (ts, cpu, load1, mem_total, mem_available, swap_total, swap_free, disk_total, disk_available)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        s.ts,
        s.cpu,
        s.load1,
        s.memTotal,
        s.memAvailable,
        s.swapTotal,
        s.swapFree,
        s.diskTotal,
        s.diskAvailable,
      );
    },

    insertAppSamples(samples: AppSample[]): void {
      const insert = db.prepare(
        `INSERT OR REPLACE INTO app_samples (ts, app, up, status, ms, active, memory, restarts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      inTransaction(db, () => {
        for (const s of samples)
          insert.run(s.ts, s.app, s.up ? 1 : 0, s.status, s.ms, s.active, s.memory, s.restarts);
      });
    },

    /** Sampel terbaru dulu. */
    lastServerSamples(limit: number): ServerSample[] {
      return (
        db.prepare("SELECT * FROM server_samples ORDER BY ts DESC LIMIT ?").all(limit) as Row[]
      ).map(toServerSample);
    },

    /** Sampel terbaru dulu. */
    lastAppSamples(app: string, limit: number): AppSample[] {
      return (
        db
          .prepare("SELECT * FROM app_samples WHERE app = ? ORDER BY ts DESC LIMIT ?")
          .all(app, limit) as Row[]
      ).map(toAppSample);
    },

    /** Rata-rata per ember `step` ms sejak `from`; nilai = pecahan 0..1 (terpakai). */
    serverSeries(from: number, step: number): ServerPoint[] {
      const rows = db
        .prepare(
          `SELECT (ts / CAST(@step AS INTEGER)) * CAST(@step AS INTEGER) AS t,
                  AVG(cpu) AS cpu,
                  AVG(1.0 - CAST(mem_available AS REAL) / NULLIF(mem_total, 0)) AS mem,
                  AVG(1.0 - CAST(swap_free AS REAL) / NULLIF(swap_total, 0)) AS swap,
                  AVG(1.0 - CAST(disk_available AS REAL) / NULLIF(disk_total, 0)) AS disk
             FROM server_samples WHERE ts >= @from GROUP BY t ORDER BY t`,
        )
        .all({ from, step }) as Row[];
      return rows.map((row) => ({
        t: Number(row.t),
        cpu: num(row.cpu),
        mem: num(row.mem),
        swap: num(row.swap),
        disk: num(row.disk),
      }));
    },

    /** up = pecahan menit sehat; ms = rata-rata waktu respons yang menjawab. */
    appSeries(app: string, from: number, step: number): AppPoint[] {
      const rows = db
        .prepare(
          `SELECT (ts / CAST(@step AS INTEGER)) * CAST(@step AS INTEGER) AS t,
                  AVG(up) AS up,
                  AVG(CASE WHEN status > 0 THEN ms END) AS ms,
                  AVG(memory) AS memory
             FROM app_samples WHERE app = @app AND ts >= @from GROUP BY t ORDER BY t`,
        )
        .all({ app, from, step }) as Row[];
      return rows.map((row) => ({
        t: Number(row.t),
        up: num(row.up),
        ms: row.ms === null ? null : Math.round(Number(row.ms)),
        memory: row.memory === null ? null : Math.round(Number(row.memory)),
      }));
    },

    /** Pecahan menit sehat sejak `from` (null = belum ada sampel). */
    uptime(app: string, from: number): number | null {
      const row = db
        .prepare("SELECT AVG(up) AS up FROM app_samples WHERE app = ? AND ts >= ?")
        .get(app, from) as Row | undefined;
      return row ? num(row.up) : null;
    },

    upsertCert(cert: CertRow): void {
      db.prepare(
        `INSERT INTO certs (domain, checked_at, valid_to, issuer, error) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (domain) DO UPDATE SET checked_at = excluded.checked_at,
           valid_to = excluded.valid_to, issuer = excluded.issuer, error = excluded.error`,
      ).run(cert.domain, cert.checkedAt, cert.validTo, cert.issuer, cert.error);
    },

    listCerts,

    /** Hapus sertifikat domain yang sudah tidak dipakai app mana pun. */
    retainCerts(domains: string[]): void {
      const keep = new Set(domains);
      for (const cert of listCerts())
        if (!keep.has(cert.domain))
          db.prepare("DELETE FROM certs WHERE domain = ?").run(cert.domain);
    },

    /** Look at this domain again in the next round, not only after 12 hours. */
    forgetCert(domain: string): void {
      db.prepare("DELETE FROM certs WHERE domain = ?").run(domain);
    },

    /**
     * All apps of the server with their space; null = the engine cannot tell, so nothing is concluded. The samples of an
     * app that is gone or has another owner are removed. Returns the apps that have another owner.
     */
    syncSampledApps(owners: Map<string, string | null>): Set<string> {
      const moved = new Set<string>();
      inTransaction(db, () => {
        const rows = db.prepare("SELECT app, space FROM sampled_apps").all() as {
          app: string;
          space: string;
        }[];
        const known = new Map(rows.map(({ app, space }) => [app, space]));
        for (const app of new Set([...known.keys(), ...owners.keys()])) {
          const owner = owners.get(app);
          const before = known.get(app);
          if (owner === null || owner === before) continue;
          // First seen on a shared server: there may be samples of a former app with this name.
          if (before !== undefined || everShared())
            db.prepare("DELETE FROM app_samples WHERE app = ?").run(app);
          if (before !== undefined && owner !== undefined) moved.add(app);
          if (owner === undefined) db.prepare("DELETE FROM sampled_apps WHERE app = ?").run(app);
          else
            db.prepare("INSERT OR REPLACE INTO sampled_apps (app, space) VALUES (?, ?)").run(
              app,
              owner,
            );
        }
      });
      return moved;
    },

    findOpenAlert,

    /**
     * Buka peringatan, atau perbarui yang masih terbuka dengan key yang sama: judul dan detail selalu
     * diganti yang terbaru, level hanya naik (level puncak dipertahankan sampai pulih, supaya nilai yang
     * naik-turun di sekitar batas tidak mengirim pesan berulang). Mengembalikan peringatan kalau baru
     * dibuka atau levelnya naik (= perlu dikirim), null kalau tidak.
     */
    openAlert(
      key: string,
      level: AlertLevel,
      title: string,
      detail: string | null,
      at: number,
      space: string | null = null,
    ): Alert | null {
      const existing = findOpenAlert(key);
      if (existing) {
        const escalated = LEVEL_RANK[level] > LEVEL_RANK[existing.level];
        const nextLevel = escalated ? level : existing.level;
        db.prepare("UPDATE alerts SET level = ?, title = ?, detail = ? WHERE id = ?").run(
          nextLevel,
          title,
          detail,
          existing.id,
        );
        return escalated ? { ...existing, level: nextLevel, title, detail } : null;
      }
      const result = db
        .prepare(
          "INSERT INTO alerts (key, kind, level, title, detail, opened_at, space) VALUES (?, 'state', ?, ?, ?, ?, ?)",
        )
        .run(key, level, title, detail, at, space);
      return {
        id: Number(result.lastInsertRowid),
        key,
        kind: "state",
        level,
        title,
        detail,
        openedAt: at,
        resolvedAt: null,
        space,
      };
    },

    /** Tutup peringatan yang terbuka; null kalau tidak ada. */
    resolveAlert(key: string, at: number): Alert | null {
      const open = findOpenAlert(key);
      if (!open) return null;
      db.prepare("UPDATE alerts SET resolved_at = ? WHERE id = ?").run(at, open.id);
      return { ...open, resolvedAt: at };
    },

    /** Kejadian sekali (deploy gagal, crash): langsung tercatat selesai. */
    recordEvent(
      key: string,
      level: AlertLevel,
      title: string,
      detail: string | null,
      at: number,
      space: string | null = null,
    ) {
      db.prepare(
        "INSERT INTO alerts (key, kind, level, title, detail, opened_at, resolved_at, space) VALUES (?, 'event', ?, ?, ?, ?, ?, ?)",
      ).run(key, level, title, detail, at, at, space);
    },

    setAlertSpace(id: number, space: string): void {
      db.prepare("UPDATE alerts SET space = ? WHERE id = ?").run(space, id);
    },

    listOpenAlerts(): Alert[] {
      return (
        db
          .prepare("SELECT * FROM alerts WHERE resolved_at IS NULL ORDER BY opened_at DESC")
          .all() as Row[]
      ).map(toAlert);
    },

    /** Newest first; `limit` counts only what this view shows. */
    listVisibleAlerts(
      { spaces, manager, legacy = () => false }: AlertView,
      { open = false, limit = 500 }: { open?: boolean; limit?: number },
    ): Alert[] {
      const rows = db
        .prepare(
          `SELECT * FROM alerts
            WHERE (@open = 0 OR resolved_at IS NULL)
              AND (space IN (SELECT value FROM json_each(@spaces))
                OR (space IS NULL AND instr(key, ':') > 0)
                OR (@manager = 1 AND (space IS NULL OR space = @panel
                  OR substr(key, 1, instr(key, ':') - 1) IN (SELECT value FROM json_each(@both)))))
            ORDER BY opened_at DESC, id DESC`,
        )
        .iterate({
          open: open ? 1 : 0,
          spaces: JSON.stringify(spaces),
          manager: manager ? 1 : 0,
          panel: PANEL_SPACE,
          both: KINDS_FOR_BOTH,
        }) as Iterable<Row>;
      const found: Alert[] = [];
      for (const row of rows) {
        const alert = toAlert(row);
        if (manager && isSpaceCopy(alert.key)) continue;
        if (alert.space !== null || parseAlertKey(alert.key).subject === null || legacy(alert))
          found.push(alert);
        if (found.length === limit) break;
      }
      return found;
    },

    /** `space`: whose channel; null = the server's. */
    enqueue(channel: string, text: string, at: number, space: string | null = null): void {
      db.prepare("INSERT INTO outbox (channel, created_at, text, space) VALUES (?, ?, ?, ?)").run(
        channel,
        at,
        text,
        space,
      );
    },

    /** What still waits for a channel of this space goes to the server's channel of that kind. */
    giveToServer(space: string): void {
      db.prepare("UPDATE outbox SET space = NULL WHERE space = ? AND sent_at IS NULL").run(space);
    },

    /** Pesan kanal ini yang belum terkirim (terlama dulu), maks. 10 percobaan dan umur 24 jam. */
    pendingMessages(
      channel: string,
      now: number,
      limit: number,
      space: string | null = null,
    ): OutboxMessage[] {
      return (
        db
          .prepare(
            "SELECT * FROM outbox WHERE channel = ? AND space IS ? AND sent_at IS NULL AND attempts < 10 AND created_at > ? ORDER BY id LIMIT ?",
          )
          .all(channel, space, now - DAY, limit) as Row[]
      ).map((row) => ({
        id: Number(row.id),
        createdAt: Number(row.created_at),
        text: String(row.text),
        attempts: Number(row.attempts),
      }));
    },

    markSent(id: number, at: number): void {
      db.prepare("UPDATE outbox SET sent_at = ?, attempts = attempts + 1 WHERE id = ?").run(at, id);
    },

    markFailed(id: number, error: string): void {
      db.prepare("UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?").run(
        error.slice(0, 300),
        id,
      );
    },

    /** `spaces`: whose channels, null = the server's. Without it: all. */
    countUnsent(now: number, spaces?: (string | null)[]): number {
      const rows = db
        .prepare(
          "SELECT space, COUNT(*) AS n FROM outbox WHERE sent_at IS NULL AND attempts < 10 AND created_at > ? GROUP BY space",
        )
        .all(now - DAY) as Row[];
      return rows
        .filter(({ space }) => spaces === undefined || spaces.includes(str(space)))
        .reduce((sum, { n }) => sum + Number(n), 0);
    },

    getValue(key: string): string | null {
      const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as Row | undefined;
      return row ? String(row.value) : null;
    },

    setValue(key: string, value: string): void {
      db.prepare(
        "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      ).run(key, value);
    },

    /** Buang data lama: metrik > 8 hari, peringatan selesai > 90 hari, pesan > 7 hari. */
    prune(now: number): void {
      inTransaction(db, () => {
        db.prepare("DELETE FROM server_samples WHERE ts < ?").run(now - SAMPLE_RETENTION_MS);
        db.prepare("DELETE FROM app_samples WHERE ts < ?").run(now - SAMPLE_RETENTION_MS);
        db.prepare("DELETE FROM alerts WHERE resolved_at IS NOT NULL AND resolved_at < ?").run(
          now - ALERT_RETENTION_MS,
        );
        db.prepare("DELETE FROM outbox WHERE created_at < ?").run(now - OUTBOX_RETENTION_MS);
      });
    },
  };
}

export type MonitorStore = ReturnType<typeof createMonitorStore>;
