import { type DatabaseSync, inTransaction } from "../db.js";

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
`;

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
export type Alert = {
  id: number;
  key: string;
  kind: "state" | "event";
  level: AlertLevel;
  title: string;
  detail: string | null;
  openedAt: number;
  resolvedAt: number | null;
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
});

export function createMonitorStore(db: DatabaseSync) {
  db.exec(SCHEMA);
  // Database dari versi sebelum Discord: outbox belum punya kolom channel (semua pesan Telegram).
  const outboxColumns = db.prepare("PRAGMA table_info(outbox)").all() as { name: string }[];
  if (!outboxColumns.some((c) => c.name === "channel"))
    db.exec("ALTER TABLE outbox ADD COLUMN channel TEXT NOT NULL DEFAULT 'telegram'");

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
          "INSERT INTO alerts (key, kind, level, title, detail, opened_at) VALUES (?, 'state', ?, ?, ?, ?)",
        )
        .run(key, level, title, detail, at);
      return {
        id: Number(result.lastInsertRowid),
        key,
        kind: "state",
        level,
        title,
        detail,
        openedAt: at,
        resolvedAt: null,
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
    recordEvent(key: string, level: AlertLevel, title: string, detail: string | null, at: number) {
      db.prepare(
        "INSERT INTO alerts (key, kind, level, title, detail, opened_at, resolved_at) VALUES (?, 'event', ?, ?, ?, ?, ?)",
      ).run(key, level, title, detail, at, at);
    },

    listOpenAlerts(): Alert[] {
      return (
        db
          .prepare("SELECT * FROM alerts WHERE resolved_at IS NULL ORDER BY opened_at DESC")
          .all() as Row[]
      ).map(toAlert);
    },

    listRecentAlerts(limit: number): Alert[] {
      return (
        db
          .prepare("SELECT * FROM alerts ORDER BY opened_at DESC, id DESC LIMIT ?")
          .all(Math.min(Math.max(limit, 1), 500)) as Row[]
      ).map(toAlert);
    },

    enqueue(channel: string, text: string, at: number): void {
      db.prepare("INSERT INTO outbox (channel, created_at, text) VALUES (?, ?, ?)").run(
        channel,
        at,
        text,
      );
    },

    /** Pesan kanal ini yang belum terkirim (terlama dulu), maks. 10 percobaan dan umur 24 jam. */
    pendingMessages(channel: string, now: number, limit: number): OutboxMessage[] {
      return (
        db
          .prepare(
            "SELECT * FROM outbox WHERE channel = ? AND sent_at IS NULL AND attempts < 10 AND created_at > ? ORDER BY id LIMIT ?",
          )
          .all(channel, now - DAY, limit) as Row[]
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

    countUnsent(now: number): number {
      const row = db
        .prepare(
          "SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL AND attempts < 10 AND created_at > ?",
        )
        .get(now - DAY) as Row;
      return Number(row.n);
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
