import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { generateSetupCode, normalizeSetupCode, SETUP_CODE_MINUTES } from "./auth/setup-code.js";
import { type DatabaseSync, inTransaction, openDatabase } from "./db.js";
import type { ChannelSettings } from "./notify.js";

// Data panel sendiri (SQLite): admin, sesi login, audit. Tidak berisi data app lain.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash  TEXT    NOT NULL,
  totp_secret    TEXT    NOT NULL,
  totp_last_step INTEGER,
  created_at     TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TEXT    NOT NULL,
  expires_at TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT    NOT NULL,
  username TEXT,
  cf_email TEXT,
  ip       TEXT,
  action   TEXT    NOT NULL,
  target   TEXT,
  ok       INTEGER NOT NULL,
  detail   TEXT
);
CREATE INDEX IF NOT EXISTS audit_at ON audit (at);
CREATE TABLE IF NOT EXISTS trusted_devices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash   TEXT    NOT NULL UNIQUE,
  created_at   TEXT    NOT NULL,
  last_used_at TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS setup_codes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash      TEXT    NOT NULL UNIQUE,
  purpose        TEXT    NOT NULL,
  username       TEXT    COLLATE NOCASE,
  pending_secret TEXT,
  expires_at     TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS panel_setup_codes (
  code_id INTEGER PRIMARY KEY REFERENCES setup_codes (id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS code_failures (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  at      TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS unlocks (
  session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
  app          TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  PRIMARY KEY (session_hash, app)
);
CREATE TABLE IF NOT EXISTS exec_jobs (
  job_id       TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS github_states (
  state_hash   TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
  expires_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  space   TEXT    NOT NULL,
  PRIMARY KEY (user_id, space)
);
CREATE TABLE IF NOT EXISTS setup_grants (
  code_id INTEGER PRIMARY KEY REFERENCES setup_codes (id) ON DELETE CASCADE,
  role    TEXT NOT NULL,
  space   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spaces (
  id     TEXT    PRIMARY KEY,
  name   TEXT    NOT NULL,
  frozen INTEGER NOT NULL DEFAULT 0,
  gone   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS app_spaces (
  app   TEXT    PRIMARY KEY,
  space TEXT    NOT NULL,
  since INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS app_domains (
  app      TEXT    NOT NULL REFERENCES app_spaces (app) ON DELETE CASCADE,
  domain   TEXT    NOT NULL,
  since    INTEGER NOT NULL,
  declared INTEGER NOT NULL,
  PRIMARY KEY (app, domain)
);
CREATE INDEX IF NOT EXISTS app_domains_domain ON app_domains (domain);
CREATE TABLE IF NOT EXISTS space_channels (
  space       TEXT NOT NULL,
  channel     TEXT NOT NULL,
  values_json TEXT NOT NULL,
  PRIMARY KEY (space, channel)
);
`;
/** Columns added in 0.6. All may be NULL, because panel 0.5 does not fill them in when it opens this database again. */
const SPACE_COLUMNS = [
  ["users", "role"],
  ["audit", "space"],
  ["github_states", "space"],
  ["unlocks", "space"],
  ["exec_jobs", "space"],
] as const;

/** The first space; everything that existed before 0.6 is in it. */
export const MAIN_SPACE = "main";
/** Pseudo-space of the panel app, which belongs to the server. Nobody is a member of it. */
export const PANEL_SPACE = "panel";
const PANEL_APP = "panel";

export type Role = "manager" | "member";
/** What a new account gets. */
export type Grant = { role: Role; space: string };
/** The power every account had before 0.6. */
export const OWNER: Grant = { role: "manager", space: MAIN_SPACE };
export type SpaceName = { id: string; name: string; frozen: boolean };
export type Member = { id: number; username: string; role: Role };
/** One app in an answer of `list`. */
export type ListedApp = {
  name: string;
  /** null = the engine cannot determine it. Not sent by engines before 0.6. */
  space?: string | null;
  /** Of the active version; empty before the first deployment. */
  domains?: string[];
  /** The active version; null = never deployed. */
  current?: unknown;
};

export type User = {
  id: number;
  username: string;
  role: Role;
  passwordHash: string;
  totpSecret: string;
  totpLastStep: number | null;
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
  /** null = a matter of the server, or from before 0.6: for managers only. */
  space: string | null;
};

export type SetupPurpose = "first" | "add" | "reset";
export type SetupCode = {
  id: number;
  purpose: SetupPurpose;
  username: string | null;
  pendingSecret: string | null;
  expiresAt: string;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Perangkat tepercaya berlaku 180 hari sejak terakhir dipakai login; maksimal 20 per user. */
export const TRUSTED_DEVICE_DAYS = 180;
const MAX_TRUSTED_DEVICES = 20;
/** Jendela hitungan kode 2FA salah untuk aksi berisiko (src/auth/step-up.ts). */
const CODE_FAILURE_WINDOW_MS = 15 * 60_000;
/** Lama satu kode 2FA membuka Variabel dan Perintah satu app. */
const UNLOCK_MS = 10 * 60_000;
/** Batas GitHub untuk menyelesaikan pembuatan App. */
const GITHUB_STATE_MS = 60 * 60_000;

const roleOf = (value: unknown): Role => (value === "manager" ? "manager" : "member");

/**
 * Bring a database from before 0.6 to this version. In one write transaction, because the setup code CLI may open the
 * same file at the same moment.
 */
function migrate(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    let firstTime = false;
    for (const [table, column] of SPACE_COLUMNS) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (columns.some(({ name }) => name === column)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      if (table === "users") firstTime = true;
    }
    db.prepare("INSERT OR IGNORE INTO spaces (id, name) VALUES (?, 'Utama')").run(MAIN_SPACE);
    // An account without a role was made by panel 0.5 after a downgrade. With one space it gets full power, as there.
    // On a shared server it stays without rights until a manager decides, unless nobody could decide.
    const exists = (sql: string) => db.prepare(sql).get() !== undefined;
    const shared = exists(`SELECT 1 FROM spaces WHERE id <> '${MAIN_SPACE}'`);
    const managed = exists("SELECT 1 FROM users WHERE role = 'manager'");
    if (firstTime || !shared || !managed) {
      db.prepare(
        "INSERT OR IGNORE INTO memberships (user_id, space) SELECT id, ? FROM users WHERE role IS NULL",
      ).run(MAIN_SPACE);
      db.exec("UPDATE users SET role = 'manager' WHERE role IS NULL");
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openStore(file: string, now: () => Date = () => new Date()) {
  if (file !== ":memory:") mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = openDatabase(file);
  // It holds 2FA secrets and the channels of the spaces. SQLite makes its other files with the same mode.
  if (file !== ":memory:")
    for (const name of [file, `${file}-wal`, `${file}-shm`])
      if (existsSync(name)) chmodSync(name, 0o600);
  db.exec(SCHEMA);
  migrate(db);
  const iso = () => now().toISOString();
  const codeFailuresSince = () => new Date(now().getTime() - CODE_FAILURE_WINDOW_MS).toISOString();
  const countCodeFailures = (userId: number): number =>
    Number(
      (
        db
          // Tanggal di masa depan = jam server pernah maju; tidak boleh memblokir tanpa batas.
          .prepare(
            "SELECT COUNT(*) AS n FROM code_failures WHERE user_id = ? AND at > ? AND at <= ?",
          )
          .get(userId, codeFailuresSince(), iso()) as { n: number }
      ).n,
    );

  const toUser = (row: Record<string, unknown> | undefined): User | null =>
    row
      ? {
          id: Number(row.id),
          username: String(row.username),
          role: roleOf(row.role),
          passwordHash: String(row.password_hash),
          totpSecret: String(row.totp_secret),
          totpLastStep: row.totp_last_step === null ? null : Number(row.totp_last_step),
        }
      : null;

  /**
   * Has there ever been a second space, as far as this panel knows? While there has not, everything without a known
   * owner can only be of the main space, as before 0.6. Afterwards, no known owner means: refuse.
   */
  const everShared = (): boolean =>
    db.prepare("SELECT 1 FROM spaces WHERE id <> ? LIMIT 1").get(MAIN_SPACE) !== undefined;
  const soleOwner = (): string | null => (everShared() ? null : MAIN_SPACE);

  // Answers of the agent can arrive in another order than they were asked for. Each question gets a number, and what was
  // learned from a later one, or done here since, is not undone by an earlier one. Only this process asks.
  let questions = 0;
  const ask = (): number => ++questions;
  /** App or space → number of the question that its row comes from. */
  const appsAsOf = new Map<string, number>();
  const spacesAsOf = new Map<string, number>();
  const isStale = (asOf: Map<string, number>, id: string, question: number) =>
    (asOf.get(id) ?? 0) > question;

  /** A space seen for the first time in another answer than `space-list`, which gives its name later. */
  const meetSpace = (id: string) => {
    if (id === PANEL_SPACE) return;
    const { changes } = db
      .prepare("INSERT OR IGNORE INTO spaces (id, name) VALUES (?, ?)")
      .run(id, id);
    if (changes === 1) spacesAsOf.set(id, ask());
  };
  /** What the monitor and the routes keep about a space in kv (spaceKey in context.ts, monitor.ts). */
  const forgetValues = (space: string) => {
    // Made by monitor/store.ts, so not there yet in a database that only the terminal has used.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'kv'").get()) return;
    db.prepare(
      `DELETE FROM kv WHERE substr(key, 1, length(@space) + 1) = @space || ':'
         OR (substr(key, -length(@space) - 1) = ':' || @space
           AND (key LIKE 'tunnel-announced%' OR key LIKE 'frozen-at:%'))`,
    ).run({ space });
  };
  const writeSpace = ({ id, name, frozen }: SpaceName) =>
    db
      .prepare(
        `INSERT INTO spaces (id, name, frozen) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, frozen = excluded.frozen, gone = 0`,
      )
      .run(id, name, frozen ? 1 : 0);

  const appRow = (app: string) =>
    db.prepare("SELECT space, since FROM app_spaces WHERE app = ?").get(app) as
      | { space: string; since: number }
      | undefined;

  /** The space of an app; null = not known, so refuse. */
  const ownerOf = (app: string): string | null =>
    app === PANEL_APP ? PANEL_SPACE : (appRow(app)?.space ?? soleOwner());

  type DomainRow = { domain: string; since: number; declared: number };
  const domainsOf = (app: string) =>
    db
      .prepare("SELECT domain, since, declared FROM app_domains WHERE app = ?")
      .all(app) as DomainRow[];
  /** Spaces with an app on this domain, each with the time since when. */
  const holdersOf = (domain: string) =>
    db
      .prepare(
        `SELECT a.space, MIN(d.since) AS since FROM app_domains d JOIN app_spaces a ON a.app = d.app
          WHERE d.domain = ? GROUP BY a.space`,
      )
      .all(domain) as { space: string; since: number }[];

  /** What was recorded before belongs to whoever had the name or domain then. */
  const sinceNow = (space: string): number =>
    space !== PANEL_SPACE && everShared() ? now().getTime() : 0;

  /**
   * `listed`: the domains of its active version. `declared`: domains named in the panel for a version that is still to
   * come; whoever names one first has it, until the agent lists it for another app.
   */
  const saveApp = (app: string, space: string, listed: string[], declared: string[]) => {
    meetSpace(space);
    const row = appRow(app);
    if (row?.space !== space) {
      db.prepare("DELETE FROM unlocks WHERE app = ?").run(app);
      db.prepare("DELETE FROM app_domains WHERE app = ?").run(app);
      db.prepare("INSERT OR REPLACE INTO app_spaces (app, space, since) VALUES (?, ?, ?)").run(
        app,
        space,
        sinceNow(space),
      );
    }
    const before = domainsOf(app);
    const wanted = new Map(declared.map((domain) => [domain, 1]));
    for (const domain of listed) wanted.set(domain, 0);
    for (const { domain } of before)
      if (!wanted.has(domain))
        db.prepare("DELETE FROM app_domains WHERE app = ? AND domain = ?").run(app, domain);
    for (const [domain, isDeclared] of wanted) {
      const known = before.find((entry) => entry.domain === domain);
      if (known?.declared === isDeclared) continue;
      const holders = holdersOf(domain);
      if (isDeclared === 1 && holders.some((holder) => holder.space !== space)) continue;
      const since =
        known?.since ?? holders.find((holder) => holder.space === space)?.since ?? sinceNow(space);
      db.prepare(
        "INSERT OR REPLACE INTO app_domains (app, domain, since, declared) VALUES (?, ?, ?, ?)",
      ).run(app, domain, since, isDeclared);
      if (isDeclared === 0)
        db.prepare(
          `DELETE FROM app_domains WHERE domain = ? AND declared = 1
             AND app IN (SELECT app FROM app_spaces WHERE space <> ?)`,
        ).run(domain, space);
    }
  };
  const forgetApp = (app: string) => {
    db.prepare("DELETE FROM app_spaces WHERE app = ?").run(app);
    db.prepare("DELETE FROM unlocks WHERE app = ?").run(app);
  };
  const listedOf = (app: string) => domainsOf(app).filter(({ declared }) => declared === 0);
  const declaredOf = (app: string) => domainsOf(app).filter(({ declared }) => declared === 1);
  const names = (rows: DomainRow[]) => rows.map(({ domain }) => domain);

  const countManagers = (): number =>
    Number(
      (
        db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'manager'").get() as {
          n: number;
        }
      ).n,
    );

  /** Every setup code made in the panel, for whichever name: whoever loses their power must not still hold one. */
  const deletePanelCodes = () =>
    db.exec("DELETE FROM setup_codes WHERE id IN (SELECT code_id FROM panel_setup_codes)");

  return {
    /** Koneksi yang sama dipakai penyimpanan metrik (src/monitor/store.ts). */
    db,
    close: () => db.close(),

    findUser(username: string): User | null {
      return toUser(
        db.prepare("SELECT * FROM users WHERE username = ?").get(username) as
          | Record<string, unknown>
          | undefined,
      );
    },

    /**
     * Buat admin baru, atau ganti password + secret 2FA admin yang sudah ada (semua sesi, perangkat tepercaya, dan
     * hitungan kode salahnya dihapus). `grant` is only for a new account; an existing one keeps its role and spaces.
     * Without it, a new account gets full power on a server with one space and none on a shared server.
     */
    upsertUser(
      username: string,
      passwordHash: string,
      totpSecret: string,
      grant: Grant | null = everShared() ? null : OWNER,
    ): void {
      inTransaction(db, () => {
        const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username) as
          | { id: number }
          | undefined;
        if (existing) {
          db.prepare(
            "UPDATE users SET password_hash = ?, totp_secret = ?, totp_last_step = NULL WHERE id = ?",
          ).run(passwordHash, totpSecret, existing.id);
          db.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
          db.prepare("DELETE FROM trusted_devices WHERE user_id = ?").run(existing.id);
          db.prepare("DELETE FROM code_failures WHERE user_id = ?").run(existing.id);
        } else {
          const { lastInsertRowid } = db
            .prepare(
              "INSERT INTO users (username, password_hash, totp_secret, created_at, role) VALUES (?, ?, ?, ?, ?)",
            )
            .run(username, passwordHash, totpSecret, iso(), grant?.role ?? "member");
          if (grant !== null) {
            meetSpace(grant.space);
            db.prepare("INSERT INTO memberships (user_id, space) VALUES (?, ?)").run(
              lastInsertRowid,
              grant.space,
            );
          }
        }
      });
    },

    countUsers(): number {
      return Number((db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n);
    },

    listUsers(): { id: number; username: string; createdAt: string }[] {
      const rows = db
        .prepare("SELECT id, username, created_at FROM users ORDER BY id")
        .all() as Record<string, unknown>[];
      return rows.map((row) => ({
        id: Number(row.id),
        username: String(row.username),
        createdAt: String(row.created_at),
      }));
    },

    /**
     * Sesi, perangkat tepercaya, bukaan, dan hitungan kodenya ikut terhapus (ON DELETE CASCADE). Semua kode setup yang
     * dibuat dari panel juga dihapus, untuk nama siapa pun: admin yang dikeluarkan tidak boleh masih memegang kode
     * yang berlaku. Kode dari terminal untuk nama lain tetap ada.
     */
    deleteUser(id: number): void {
      inTransaction(db, () => {
        db.prepare(
          "DELETE FROM setup_codes WHERE username = (SELECT username FROM users WHERE id = ?)",
        ).run(id);
        deletePanelCodes();
        db.prepare("DELETE FROM users WHERE id = ?").run(id);
      });
    },

    // ---- Roles and memberships -------------------------------------------------------------

    /** Role and spaces as they are now; null = the account no longer exists. */
    accessOf(userId: number): { role: Role; spaces: string[] } | null {
      const row = db.prepare("SELECT role FROM users WHERE id = ?").get(userId) as
        | { role: string | null }
        | undefined;
      return row ? { role: roleOf(row.role), spaces: this.membershipsOf(userId) } : null;
    },

    /** IDs of the spaces of a user, the main space first. A removed space no longer counts. */
    membershipsOf(userId: number): string[] {
      const rows = db
        .prepare(
          `SELECT m.space FROM memberships m JOIN spaces s ON s.id = m.space
            WHERE m.user_id = ? AND s.gone = 0 ORDER BY s.id <> ?, s.name COLLATE NOCASE, s.id`,
        )
        .all(userId, MAIN_SPACE) as { space: string }[];
      return rows.map(({ space }) => space);
    },

    membersOf(space: string): Member[] {
      const rows = db
        .prepare(
          "SELECT u.id, u.username, u.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.space = ? ORDER BY u.id",
        )
        .all(space) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: Number(row.id),
        username: String(row.username),
        role: roleOf(row.role),
      }));
    },

    setMembership(userId: number, space: string): void {
      inTransaction(db, () => {
        meetSpace(space);
        db.prepare("INSERT OR IGNORE INTO memberships (user_id, space) VALUES (?, ?)").run(
          userId,
          space,
        );
      });
    },

    /** Also closes what the sessions of this user had open in that space; false = was not a member. */
    removeMembership(userId: number, space: string): boolean {
      return inTransaction(db, () => {
        for (const table of ["unlocks", "exec_jobs", "github_states"])
          db.prepare(
            `DELETE FROM ${table} WHERE (space = ? OR space IS NULL)
               AND session_hash IN (SELECT token_hash FROM sessions WHERE user_id = ?)`,
          ).run(space, userId);
        return (
          db.prepare("DELETE FROM memberships WHERE user_id = ? AND space = ?").run(userId, space)
            .changes === 1
        );
      });
    },

    countManagers,

    /** false = refused: this is the last manager. */
    setRole(userId: number, role: Role): boolean {
      return inTransaction(db, () => {
        const before = toUser(
          db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as
            | Record<string, unknown>
            | undefined,
        );
        if (before === null || before.role === role) return true;
        if (role === "member") {
          if (countManagers() <= 1) return false;
          deletePanelCodes();
        }
        db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, userId);
        return true;
      });
    },

    // ---- Spaces and their apps, as last told by the agent ----------------------------------

    everShared,

    /** Existing spaces, the main space first. */
    listSpaces(): SpaceName[] {
      const rows = db
        .prepare(
          "SELECT id, name, frozen FROM spaces WHERE gone = 0 ORDER BY id <> ?, name COLLATE NOCASE, id",
        )
        .all(MAIN_SPACE) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        frozen: row.frozen === 1,
      }));
    },

    /** For texts; the ID as long as the name is not known. */
    spaceName(id: string): string {
      const row = db.prepare("SELECT name FROM spaces WHERE id = ?").get(id);
      return row === undefined ? id : String(row.name);
    },

    /** Number of a question that is about to be asked; pass it on with its answer. */
    ask,

    /** A space just made or changed here. */
    saveSpace(space: SpaceName): void {
      writeSpace(space);
      spacesAsOf.set(space.id, ask());
    },

    /** All spaces of the server. The rest is kept as gone, so that this server never counts as unshared again. */
    syncSpaces(spaces: SpaceName[], question = ask()): void {
      inTransaction(db, () => {
        const told = new Map(spaces.map((space) => [space.id, space]));
        const rows = db.prepare("SELECT id FROM spaces").all() as { id: string }[];
        for (const id of new Set([...told.keys(), ...rows.map((row) => row.id)])) {
          if (isStale(spacesAsOf, id, question)) continue;
          spacesAsOf.set(id, question);
          const space = told.get(id);
          if (space !== undefined) writeSpace(space);
          else if (id !== MAIN_SPACE) {
            db.prepare("UPDATE spaces SET gone = 1 WHERE id = ?").run(id);
            db.prepare("DELETE FROM space_channels WHERE space = ?").run(id);
            forgetValues(id);
          }
        }
      });
    },

    /**
     * Apps in an answer of `list` for these spaces. An app that is missing there no longer belongs to them. Returns the
     * space of every app in the answer; null = not told, and it cannot be known.
     */
    syncApps(
      asked: string[] | "*",
      apps: ListedApp[],
      question = ask(),
    ): Map<string, string | null> {
      const owners = new Map<string, string | null>();
      inTransaction(db, () => {
        for (const { name, space, domains = [], current } of apps) {
          if (isStale(appsAsOf, name, question)) {
            owners.set(name, ownerOf(name));
            continue;
          }
          appsAsOf.set(name, question);
          const owner =
            name === PANEL_APP ? PANEL_SPACE : space === undefined ? soleOwner() : space;
          owners.set(name, owner);
          if (owner === null) forgetApp(name);
          else {
            const waiting = current === null && appRow(name)?.space === owner;
            saveApp(name, owner, domains, waiting ? names(declaredOf(name)) : []);
          }
        }
        const rows = db.prepare("SELECT app, space FROM app_spaces").all() as {
          app: string;
          space: string;
        }[];
        for (const { app, space } of rows) {
          const missing = !owners.has(app) && (asked === "*" || asked.includes(space));
          if (!missing || isStale(appsAsOf, app, question)) continue;
          appsAsOf.set(app, question);
          forgetApp(app);
        }
      });
      return owners;
    },

    /** An app just registered in this space, with the domains it is going to have. */
    claimApp(app: string, space: string, domains: string[] = []): void {
      inTransaction(db, () => {
        const listed = appRow(app)?.space === space ? names(listedOf(app)) : [];
        saveApp(app, space, listed, domains);
        appsAsOf.set(app, ask());
      });
    },

    /** Domains that an app of the panel's user is going to have as well. */
    declareDomains(app: string, domains: string[]): void {
      const space = appRow(app)?.space;
      if (space === undefined) return;
      inTransaction(db, () =>
        saveApp(app, space, names(listedOf(app)), [...names(declaredOf(app)), ...domains]),
      );
    },

    ownerOf,

    /** From when on what the panel recorded under this name belongs to its present owner (epoch ms). */
    ownedSince: (app: string): number => appRow(app)?.since ?? 0,

    /** Spaces with an app on this domain, and since when (epoch ms); empty = no app that the panel knows of. */
    holdersOf,

    // ---- Channels of a space (secrets; never in an answer or a log) --------------------------

    channelsOf(space: string): ChannelSettings {
      const rows = db
        .prepare("SELECT channel, values_json AS json FROM space_channels WHERE space = ?")
        .all(space) as { channel: string; json: string }[];
      const read = (channel: string) => {
        const row = rows.find((entry) => entry.channel === channel);
        return row === undefined ? null : JSON.parse(row.json);
      };
      return { telegram: read("telegram"), discordWebhookUrl: read("discord")?.url ?? null };
    },

    saveChannels(space: string, { telegram, discordWebhookUrl }: ChannelSettings): void {
      const discord = discordWebhookUrl === null ? null : { url: discordWebhookUrl };
      inTransaction(db, () => {
        db.prepare("DELETE FROM space_channels WHERE space = ?").run(space);
        for (const [channel, values] of Object.entries({ telegram, discord }))
          if (values !== null)
            db.prepare(
              "INSERT INTO space_channels (space, channel, values_json) VALUES (?, ?, ?)",
            ).run(space, channel, JSON.stringify(values));
      });
    },

    // ---- Kode setup ------------------------------------------------------------------------

    /**
     * Kode setup baru; kode lama dengan tujuan + username sama dihapus. Database hanya menyimpan hash-nya. `grant` =
     * role and space of the new account (purpose "add").
     */
    createSetupCode(
      purpose: SetupPurpose,
      username: string | null,
      source: "terminal" | "panel" = "terminal",
      grant: Grant | null = null,
    ): { code: string; expiresAt: string } {
      const code = generateSetupCode();
      const expiresAt = new Date(now().getTime() + SETUP_CODE_MINUTES * 60_000).toISOString();
      inTransaction(db, () => {
        db.prepare("DELETE FROM setup_codes WHERE expires_at <= ?").run(iso());
        db.prepare("DELETE FROM setup_codes WHERE purpose = ? AND username IS ?").run(
          purpose,
          username,
        );
        const { lastInsertRowid } = db
          .prepare(
            "INSERT INTO setup_codes (code_hash, purpose, username, expires_at) VALUES (?, ?, ?, ?)",
          )
          .run(sha256(normalizeSetupCode(code) ?? code), purpose, username, expiresAt);
        if (source === "panel")
          db.prepare("INSERT INTO panel_setup_codes (code_id) VALUES (?)").run(lastInsertRowid);
        if (grant !== null)
          db.prepare("INSERT INTO setup_grants (code_id, role, space) VALUES (?, ?, ?)").run(
            lastInsertRowid,
            grant.role,
            grant.space,
          );
      });
      return { code, expiresAt };
    },

    /** Cari kode (huruf kecil, spasi, tanpa strip boleh). Yang kedaluwarsa dihapus dan dianggap tidak ada. */
    findSetupCode(input: string): SetupCode | null {
      const normalized = normalizeSetupCode(input);
      if (normalized === null) return null;
      const row = db
        .prepare("SELECT * FROM setup_codes WHERE code_hash = ?")
        .get(sha256(normalized)) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (String(row.expires_at) <= iso()) {
        db.prepare("DELETE FROM setup_codes WHERE id = ?").run(Number(row.id));
        return null;
      }
      return {
        id: Number(row.id),
        purpose: String(row.purpose) as SetupPurpose,
        username: row.username === null ? null : String(row.username),
        pendingSecret: row.pending_secret === null ? null : String(row.pending_secret),
        expiresAt: String(row.expires_at),
      };
    },

    /**
     * What the account made with this code gets. A code without a stored grant is from the terminal or from panel 0.5
     * and means full power there; on a shared server that is refused (null).
     */
    grantOf(codeId: number): Grant | null {
      const row = db
        .prepare("SELECT role, space FROM setup_grants WHERE code_id = ?")
        .get(codeId) as { role: string; space: string } | undefined;
      if (row) return { role: roleOf(row.role), space: row.space };
      return everShared() ? null : OWNER;
    },

    setPendingSecret(id: number, secret: string): void {
      db.prepare("UPDATE setup_codes SET pending_secret = ? WHERE id = ?").run(secret, id);
    },

    deleteSetupCode(id: number): void {
      db.prepare("DELETE FROM setup_codes WHERE id = ?").run(id);
    },

    deleteSetupCodes(purpose: SetupPurpose): void {
      db.prepare("DELETE FROM setup_codes WHERE purpose = ?").run(purpose);
    },

    /** Catat langkah TOTP yang dipakai (hanya kalau lebih baru), supaya kode tidak bisa dipakai ulang. */
    consumeTotpStep(userId: number, step: number): boolean {
      const result = db
        .prepare(
          "UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)",
        )
        .run(step, userId, step);
      return result.changes === 1;
    },

    /** Token acak 32 byte; database hanya menyimpan hash SHA-256-nya. */
    createSession(userId: number, hours: number): { token: string; expiresAt: string } {
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now().getTime() + hours * 3_600_000).toISOString();
      db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(iso());
      db.prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      ).run(sha256(token), userId, iso(), expiresAt);
      return { token, expiresAt };
    },

    findSession(token: string): { userId: number; username: string } | null {
      const row = db
        .prepare(
          "SELECT s.user_id AS userId, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?",
        )
        .get(sha256(token), iso()) as { userId: number; username: string } | undefined;
      return row ?? null;
    },

    deleteSession(token: string): void {
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
    },

    /** Catat satu kode 2FA salah; mengembalikan jumlahnya dalam 15 menit terakhir. */
    addCodeFailure(userId: number): number {
      return inTransaction(db, () => {
        db.prepare("DELETE FROM code_failures WHERE at <= ?").run(codeFailuresSince());
        db.prepare("INSERT INTO code_failures (user_id, at) VALUES (?, ?)").run(userId, iso());
        return countCodeFailures(userId);
      });
    },

    countCodeFailures,

    /**
     * Buka Variabel dan Perintah satu app untuk sesi ini; mengembalikan waktu berakhirnya. Sesi yang sudah tidak ada
     * (keluar di tengah permintaan) tidak membuka apa pun.
     */
    unlock(sessionToken: string, app: string): string {
      const expiresAt = new Date(now().getTime() + UNLOCK_MS).toISOString();
      inTransaction(db, () => {
        db.prepare("DELETE FROM unlocks WHERE expires_at <= ?").run(iso());
        db.prepare(
          "INSERT OR REPLACE INTO unlocks (session_hash, app, expires_at, space) SELECT token_hash, ?, ?, ? FROM sessions WHERE token_hash = ?",
        ).run(app, expiresAt, ownerOf(app), sha256(sessionToken));
      });
      return expiresAt;
    },

    /** Only while the app is still in the space it was in when it was opened. */
    isUnlocked(sessionToken: string, app: string): boolean {
      const row = db
        .prepare(
          "SELECT 1 FROM unlocks u JOIN sessions s ON s.token_hash = u.session_hash WHERE u.session_hash = ? AND u.app = ? AND u.space = ? AND u.expires_at > ? AND s.expires_at > ?",
        )
        .get(sha256(sessionToken), app, ownerOf(app), iso(), iso());
      return row !== undefined;
    },

    /** Tandai pekerjaan `app-exec` sebagai milik sesi yang menjalankannya (hilang bersama sesi). */
    rememberExecJob(sessionToken: string, jobId: string, space: string | null = null): void {
      db.prepare(
        "INSERT OR REPLACE INTO exec_jobs (job_id, session_hash, space) SELECT ?, token_hash, ? FROM sessions WHERE token_hash = ?",
      ).run(jobId, space, sha256(sessionToken));
    },

    ownsExecJob(sessionToken: string, jobId: string): boolean {
      const row = db
        .prepare(
          "SELECT 1 FROM exec_jobs j JOIN sessions s ON s.token_hash = j.session_hash WHERE j.job_id = ? AND j.session_hash = ? AND s.expires_at > ?",
        )
        .get(jobId, sha256(sessionToken), iso());
      return row !== undefined;
    },

    /** Sambungan GitHub yang dimulai sesi ini; database hanya menyimpan hash `state`-nya (hilang bersama sesi). */
    rememberGithubState(sessionToken: string, state: string, space: string): void {
      const expiresAt = new Date(now().getTime() + GITHUB_STATE_MS).toISOString();
      inTransaction(db, () => {
        db.prepare("DELETE FROM github_states WHERE expires_at <= ?").run(iso());
        db.prepare(
          "INSERT OR REPLACE INTO github_states (state_hash, session_hash, expires_at, space) SELECT ?, token_hash, ?, ? FROM sessions WHERE token_hash = ?",
        ).run(sha256(state), expiresAt, space, sha256(sessionToken));
      });
    },

    /**
     * The space that `state` was started in, if it is of this session and still valid; null = refuse. Removed at the
     * same time, so it can be used only once.
     */
    takeGithubState(sessionToken: string, state: string): string | null {
      const row = db
        .prepare(
          "DELETE FROM github_states WHERE state_hash = ? AND session_hash = ? AND expires_at > ? RETURNING space",
        )
        .get(sha256(state), sha256(sessionToken), iso()) as { space: string | null } | undefined;
      return row === undefined ? null : (row.space ?? soleOwner());
    },

    /**
     * Perangkat tepercaya baru (browser yang berhasil login atau menyelesaikan setup): token acak 32 byte, database
     * hanya menyimpan hash SHA-256-nya. Lebih dari 20 per user: yang paling lama tidak dipakai dihapus.
     */
    createTrustedDevice(userId: number): string {
      const token = randomBytes(32).toString("base64url");
      inTransaction(db, () => {
        db.prepare(
          "INSERT INTO trusted_devices (user_id, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?)",
        ).run(userId, sha256(token), iso(), iso());
        db.prepare(
          `DELETE FROM trusted_devices WHERE user_id = ? AND id NOT IN (
             SELECT id FROM trusted_devices WHERE user_id = ? ORDER BY last_used_at DESC, id DESC LIMIT ?
           )`,
        ).run(userId, userId, MAX_TRUSTED_DEVICES);
      });
      return token;
    },

    /** Perangkat tepercaya dari token cookie; null kalau tidak ada atau 180 hari tidak dipakai. */
    findTrustedDevice(token: string): { id: number; userId: number; username: string } | null {
      if (token === "") return null;
      const since = new Date(now().getTime() - TRUSTED_DEVICE_DAYS * 86_400_000).toISOString();
      const row = db
        .prepare(
          "SELECT d.id, d.user_id AS userId, u.username FROM trusted_devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ? AND d.last_used_at > ?",
        )
        .get(sha256(token), since) as { id: number; userId: number; username: string } | undefined;
      return row
        ? { id: Number(row.id), userId: Number(row.userId), username: row.username }
        : null;
    },

    touchTrustedDevice(id: number): void {
      db.prepare("UPDATE trusted_devices SET last_used_at = ? WHERE id = ?").run(iso(), id);
    },

    audit(entry: Omit<AuditEntry, "id" | "at">): void {
      db.prepare(
        "INSERT INTO audit (at, username, cf_email, ip, action, target, ok, detail, space) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        iso(),
        entry.username,
        entry.cfEmail,
        entry.ip,
        entry.action,
        entry.target,
        entry.ok ? 1 : 0,
        entry.detail,
        entry.space,
      );
    },

    /** `only`: the entries of one space, and with `server` also those without a space. Without it: all of them. */
    listAudit(limit: number, only?: { space: string; server: boolean }): AuditEntry[] {
      const most = Math.min(Math.max(limit, 1), 500);
      const rows = (
        only === undefined
          ? db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?").all(most)
          : db
              .prepare(
                "SELECT * FROM audit WHERE space = ? OR (? AND space IS NULL) ORDER BY id DESC LIMIT ?",
              )
              .all(only.space, only.server ? 1 : 0, most)
      ) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: Number(row.id),
        at: String(row.at),
        username: row.username === null ? null : String(row.username),
        cfEmail: row.cf_email === null ? null : String(row.cf_email),
        ip: row.ip === null ? null : String(row.ip),
        action: String(row.action),
        target: row.target === null ? null : String(row.target),
        ok: row.ok === 1,
        detail: row.detail === null ? null : String(row.detail),
        space: row.space === null ? null : String(row.space),
      }));
    },
  };
}

export type Store = ReturnType<typeof openStore>;
