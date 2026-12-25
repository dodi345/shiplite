import { readFileSync } from "node:fs";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_DATABASE } from "../../src/http/databases";
import {
  connectDatabase,
  createDatabase,
  type DatabaseService,
  type DatabaseTest,
  linkDatabase,
  type Session,
  unlinkDatabase,
} from "../../web/src/api";
import { dateTime } from "../../web/src/format";
import {
  backupWords,
  chosenVariables,
  databaseNameProblem,
  failedFirst,
  isMissingDatabase,
  isUsable,
  KEEP_DAYS,
  limitHint,
  namesVisible,
  nearestBackup,
  nearestText,
  passwordText,
  placeOf,
  previousText,
  restoreCommands,
  restoreEffects,
  switchText,
  tunnelCommand,
  unreadableSpaces,
  variableRows,
  variablesProblem,
} from "../../web/src/lib/database-words";
import * as unlocks from "../../web/src/lib/unlock";
import { OverviewProvider } from "../../web/src/overview";
import { RestoreForm, RestoreStep } from "../../web/src/pages/AppBackups";
import { keptDatabases, untouchedDatabases } from "../../web/src/pages/databases/AppDatabases";
import { nextStep, restoreResult } from "../../web/src/pages/databases/Backups";
import {
  type ConnectionDraft,
  ConnectionFields,
  connectionBody,
  connectionProblem,
  emptyConnection,
  familyOf,
  readConnection,
  ServicePicker,
  serviceReady,
  TestResultView,
  targetText,
  testPassed,
} from "../../web/src/pages/databases/parts";
import { RemoveDialog } from "../../web/src/pages/databases/RemoveDialog";
import { SettingsTab } from "../../web/src/pages/databases/Settings";
import { SessionProvider } from "../../web/src/session";
import { ConfirmProvider } from "../../web/src/ui/dialog";
import { JobProvider } from "../../web/src/ui/jobs";

// Reads the open dialogs of the browser.
vi.mock("../../web/src/toast", () => ({ useToast: () => ({ show: () => 0, update: () => {} }) }));

afterEach(() => {
  unlocks.clear();
  vi.unstubAllGlobals();
});

const answer = (status: number, body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );

describe("requests that write variables of an app", () => {
  const connection = { url: "postgres://u:x@db.example.com/toko" };
  const variables = [{ name: "DATABASE_URL", part: "url" as const }];
  it.each([
    ["create", () => createDatabase({ engine: "postgres", name: "toko", app: "toko" })],
    ["connect", () => connectDatabase({ name: "toko", connection, backup: false, app: "toko" })],
    ["link", () => linkDatabase("dabcd1234", { app: "toko", variables })],
    ["unlink", () => unlinkDatabase("dabcd1234", "toko", false)],
  ])("%s: 423 marks the app as locked again", async (_, send) => {
    unlocks.opened("toko");
    answer(423, { error: "Terkunci.", locked: true });
    await expect(send()).rejects.toMatchObject({ status: 423, locked: true });
    expect(unlocks.isOpen("toko")).toBe(false);
  });

  it("another refusal leaves it open, and a database without an app needs none", async () => {
    unlocks.opened("toko");
    answer(400, { error: "Isian database tidak valid." });
    await expect(linkDatabase("dabcd1234", { app: "toko", variables })).rejects.toThrow("Isian");
    await expect(createDatabase({ engine: "postgres", name: "toko" })).rejects.toThrow("Isian");
    expect(unlocks.isOpen("toko")).toBe(true);
  });
});

const SESSION: Session = {
  username: "budi",
  cfEmail: null,
  entry: "domain",
  role: "manager",
  spaces: [{ id: "main", name: "Utama", frozen: false }],
  shared: false,
  doorWarning: null,
  notice: null,
};
const html = (element: ReactElement) => {
  const jobs = createElement(JobProvider, null, createElement(ConfirmProvider, null, element));
  const children = createElement(OverviewProvider, null, jobs);
  const session = { session: SESSION, active: "main", onSwitch: () => {}, children };
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(SessionProvider, session)),
  );
};

const draft = (part: Partial<ConnectionDraft>): ConnectionDraft => ({
  ...emptyConnection("postgres"),
  host: "db.example.com",
  database: "toko",
  user: "toko_user",
  password: "s3cret-example",
  ...part,
});
const byUrl = (url: string, part: Partial<ConnectionDraft> = {}) =>
  draft({ mode: "url", url, ...part });
const noop = () => {};
const SECRET_URL = "postgres://toko_user:s3cret-example@db.example.com:5432/toko?schema=public";

describe("choosing a backup", () => {
  const files = [
    { key: "databases/dabcd1234/b", file: "b", at: "2026-12-24T20:00:00.000Z", bytes: 10 },
    { key: "databases/dabcd1234/a", file: "a", at: "2026-12-23T20:00:00.000Z", bytes: 10 },
  ];
  it("shows only the list at first, with what can be done with the chosen one", () => {
    const never = () => Promise.reject(new Error("not asked here"));
    const page = html(
      createElement(RestoreForm, {
        name: "toko",
        files,
        publicKey: "",
        blocked: false,
        header: never,
        verify: never,
        restore: noop,
        effects: (_, when) => `Akibat ${when}`,
        before: () => "Database tujuan",
        commands: () => "sudo shiplite",
        failed: () => ({ status: "bad" as const, title: "", text: "" }),
      }),
    );
    expect(page).toContain("Pilih cadangan");
    expect(page).toMatch(/<footer>.*Periksa.*Pulihkan.*<\/footer>/s);
    for (const later of ["Kunci privat", "Akibat", "Database tujuan", "sudo shiplite"])
      expect(page).not.toContain(later);
  });

  it("asks only for the key to check it, and everything else to restore it", () => {
    const step = (kind: "verify" | "restore") =>
      html(
        createElement(RestoreStep, {
          kind,
          title: `${kind} toko 24 Des`,
          action: "Pulihkan",
          risky: true,
          busy: null,
          waiting: false,
          effects: "Akibat",
          before: "Database tujuan",
          keyField: "Kunci privat",
          problem: null,
          onCancel: noop,
        }),
      );
    expect(step("verify")).toMatch(/verify toko 24 Des.*Kunci privat.*Batal.*Periksa/s);
    expect(step("verify")).not.toMatch(/Akibat|Database tujuan|Pulihkan/);
    expect(step("restore")).toMatch(
      /aria-label="restore toko 24 Des".*Akibat.*Database tujuan.*Kunci privat.*Batal.*Pulihkan/s,
    );
  });
});

describe("the target of a restore", () => {
  const fields = (engine: "postgres" | "mariadb" | "mysql") =>
    html(
      createElement(ConnectionFields, {
        value: emptyConnection(engine),
        engines: familyOf(engine),
        onChange: noop,
      }),
    );
  it("offers only what the backup fits in", () => {
    expect(fields("postgres")).toContain("PostgreSQL");
    expect(fields("postgres")).not.toMatch(/<option value="(postgres|mysql|mariadb)"/);
    for (const engine of ["mysql", "mariadb"] as const) {
      expect(fields(engine)).toContain('<option value="mysql"');
      expect(fields(engine)).toContain('<option value="mariadb"');
      expect(fields(engine)).not.toContain("PostgreSQL");
    }
    // Everywhere else all of them.
    const all = html(
      createElement(ConnectionFields, { value: emptyConnection("mysql"), onChange: noop }),
    );
    expect(all).toContain('<option value="postgres"');
  });

  it("refuses an address of the other kind before anything is sent", () => {
    const mysql = byUrl("mysql://toko:s3cret-example@db.example.com/toko");
    expect(connectionProblem(byUrl(SECRET_URL), familyOf("postgres"))).toBeNull();
    expect(connectionProblem(mysql, familyOf("mariadb"))).toBeNull();
    expect(connectionProblem(mysql, familyOf("postgres"))).toBe(
      "Hanya PostgreSQL yang dapat dipakai di sini, jadi alamat harus diawali postgres://.",
    );
    expect(connectionProblem(byUrl(SECRET_URL), familyOf("mysql"))).toBe(
      "Hanya MySQL atau MariaDB yang dapat dipakai di sini, jadi alamat harus diawali mysql://.",
    );
  });
});

describe("the connection form", () => {
  it("says what is missing, and never repeats what was typed", () => {
    expect(connectionProblem(draft({}))).toBeNull();
    expect(connectionProblem(byUrl(SECRET_URL))).toBeNull();
    const wrong = [
      draft({ host: " " }),
      draft({ host: "postgres://s3cret-example@x" }),
      draft({ port: "70000" }),
      draft({ port: "5432x" }),
      draft({ database: "" }),
      draft({ user: "" }),
      draft({ ca: "s3cret-example" }),
      byUrl(""),
      byUrl("s3cret-example"),
      byUrl("https://toko:s3cret-example@example.com/toko"),
      byUrl("postgres://db.example.com/toko"),
      byUrl("postgres://toko:s3cret-example@db.example.com"),
    ];
    for (const value of wrong) {
      expect(connectionProblem(value)).toEqual(expect.any(String));
      expect(connectionProblem(value)).not.toContain("s3cret-example");
    }
  });

  it("asks for an encrypted connection unless the address is this server", () => {
    expect(connectionBody(draft({}))).toMatchObject({ port: 5432, tls: "verify", ca: null });
    expect(connectionBody(draft({ tls: "unverified" }))).toMatchObject({ tls: "unverified" });
    for (const host of ["localhost", "127.0.0.1", "::1"])
      expect(connectionBody(draft({ host }))).toMatchObject({ host, tls: "off" });
    expect(connectionBody(byUrl(SECRET_URL))).toEqual({ url: SECRET_URL, tls: "verify" });
    expect(connectionBody(byUrl("mysql://a:b@127.0.0.1/toko"))).toMatchObject({ tls: "off" });
    // Looks like this server, but is not.
    expect(connectionBody(draft({ host: "localhost.example.com" }))).toMatchObject({
      tls: "verify",
    });
  });

  it("sends a certificate only when it is used, and the password as typed", () => {
    const ca = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    expect(connectionBody(draft({ ca: `${ca}\n` }))).toMatchObject({ ca });
    expect(connectionBody(draft({ ca, tls: "unverified" }))).toMatchObject({ ca: null });
    expect(connectionBody(draft({ password: " a b " }))).toMatchObject({ password: " a b " });
  });

  it("hides the password, also inside an address", () => {
    for (const value of [draft({}), byUrl(SECRET_URL)])
      expect(html(createElement(ConnectionFields, { value, onChange: noop }))).toMatch(
        /<input[^>]*type="password"[^>]*value="[^"]*s3cret-example/,
      );
  });

  it("warns about a connection without encryption, unless it stays on this server", () => {
    const warns = (value: ConnectionDraft) =>
      html(createElement(ConnectionFields, { value, onChange: noop })).includes(
        "Pihak lain di jaringan dapat membaca kata sandi dan isi data.",
      );
    expect(warns(draft({ tls: "off" }))).toBe(true);
    expect(warns(byUrl(SECRET_URL, { tls: "off" }))).toBe(true);
    expect(warns(draft({}))).toBe(false);
    expect(warns(draft({ tls: "off", host: "127.0.0.1" }))).toBe(false);
    expect(warns(byUrl("mysql://a:b@localhost/toko", { tls: "off" }))).toBe(false);
  });
});

const service = (part: Partial<DatabaseService>): DatabaseService => ({
  engine: "postgres",
  state: "ours",
  product: "postgres",
  version: "16.4",
  port: 5432,
  running: true,
  problem: null,
  ...part,
});
const picker = (services: DatabaseService[], manager: boolean) =>
  html(
    createElement(ServicePicker, {
      engine: "postgres",
      onEngine: () => {},
      services,
      manager,
      onInstalled: () => {},
    }),
  );

describe("the service", () => {
  it("is ready only while it runs", () => {
    expect(serviceReady([service({})], "postgres")).toBe(true);
    expect(serviceReady([service({ state: "existing" })], "postgres")).toBe(true);
    expect(serviceReady([service({ running: false })], "postgres")).toBe(false);
    expect(serviceReady([service({ state: "blocked" })], "postgres")).toBe(false);
    expect(serviceReady([service({})], "mariadb")).toBe(false);
    expect(serviceReady([], "postgres")).toBe(false);
  });

  it("is installed here by a manager; a member reads who can", () => {
    const absent = [service({ state: "absent", version: null, running: false })];
    expect(picker(absent, true)).toContain("Pasang PostgreSQL");
    const member = picker(absent, false);
    expect(member).not.toContain("Pasang PostgreSQL");
    expect(member).toContain("Hanya pengelola server yang dapat memasangnya");
    expect(picker([service({})], true)).not.toContain("belum terpasang di server");
  });

  it("names the MySQL that a server has in place of MariaDB", () => {
    const mysql = service({
      engine: "mariadb",
      state: "existing",
      product: "mysql",
      version: "8.0",
    });
    expect(picker([service({}), mysql], true)).toContain("MySQL 8.0");
  });
});

describe("the connection test", () => {
  const step = (name: "address" | "port" | "login", ok = true, problem: string | null = null) => ({
    step: name,
    ok,
    ms: 3.4,
    problem,
  });
  const failed: DatabaseTest = {
    steps: [step("address"), step("port"), step("login", false, "Kata sandi ditolak")],
    server: null,
    encrypted: null,
  };
  it("passes only with every step", () => {
    expect(testPassed(failed)).toBe(false);
    expect(testPassed(null)).toBe(false);
    expect(testPassed({ missing: "mariadb-client" })).toBe(false);
    expect(testPassed({ steps: [], server: null, encrypted: null })).toBe(false);
    expect(testPassed({ ...failed, steps: [step("address")] })).toBe(true);
  });
  it("shows the step that failed, why, and what was not reached", () => {
    const text = html(createElement(TestResultView, { result: failed })).replace(/<[^>]+>/g, "");
    expect(text).toContain("Koneksi gagal");
    expect(text).toContain("Gagal: Pengguna dan kata sandi diterimaKata sandi ditolak.");
    expect(text).toContain("Belum diperiksa: Boleh membuat tabel");
  });
});

describe("the variables of an app", () => {
  it("start with the names the app has already", () => {
    const { form, rows } = variableRows(["APP_KEY", "MYSQL_HOST", "MYSQL_USER", "MAIL_PASSWORD"]);
    expect(form).toBe("fields");
    // Nothing the app does not have is proposed beside its own names.
    expect(chosenVariables(form, rows)).toEqual([
      { name: "MYSQL_HOST", part: "host" },
      { name: "MYSQL_USER", part: "user" },
    ]);
    expect(variableRows(["DATABASE_URL"]).form).toBe("url");
    expect(variableRows(["DATABASE_URL", "DB_HOST"]).form).toBe("both");
  });

  it("are the usual ones for an app without any", () => {
    const { form, rows } = variableRows(["APP_KEY"]);
    expect(chosenVariables(form, rows).map(({ name }) => name)).toEqual([
      "DB_CONNECTION",
      "DB_HOST",
      "DB_PORT",
      "DB_DATABASE",
      "DB_USERNAME",
      "DB_PASSWORD",
    ]);
    expect(chosenVariables("url", rows)).toEqual([{ name: "DATABASE_URL", part: "url" }]);
  });

  it("are refused when wrong, twice, none, or set by another database", () => {
    const row = (id: string, name: string) => ({ id, part: "host" as const, name });
    expect(variablesProblem("fields", [row("a", "DB_HOST"), row("b", "")])).toBeNull();
    expect(variablesProblem("fields", [row("a", "1X")])?.id).toBe("a");
    expect(variablesProblem("fields", [row("a", "X"), row("b", "X ")])?.id).toBe("b");
    expect(variablesProblem("fields", [row("a", " ")])?.id).toBeNull();
    const locked = { DB_HOST: { name: "blog" } };
    expect(variablesProblem("fields", [row("a", "DB_HOST")], locked)?.text).toContain("blog");
    expect(variablesProblem("fields", [row("a", "constructor")], locked)?.id).toBe("a");
  });
});

it("a name for a new database follows the rule of the engine", () => {
  for (const name of ["toko", "Toko_2", "a-b", "1a", "a".repeat(48)])
    expect(databaseNameProblem(name)).toBeNull();
  for (const name of ["", "_a", "a b", "a.b", "a'b", "a".repeat(49)])
    expect(databaseNameProblem(name)).toEqual(expect.any(String));
});

it("a missing database is recognised by the text of the server", () => {
  expect(isMissingDatabase(NO_DATABASE)).toBe(true);
  expect(isMissingDatabase("Terlalu banyak percobaan.")).toBe(false);
});

it("the SSH command opens the port of the database at a free port of the laptop", () => {
  const at = (engine: "postgres" | "mysql", host: string, port: number, server: string | null) =>
    tunnelCommand({ engine, host, port }, server);
  expect(at("postgres", "127.0.0.1", 5432, "192.0.2.10")).toBe(
    "ssh -N -L 15432:127.0.0.1:5432 <pengguna>@192.0.2.10",
  );
  expect(at("mysql", "::1", 3307, null)).toBe("ssh -N -L 13306:[::1]:3307 <pengguna>@<ip-server>");
});

const BASE = {
  id: "dabcd1234",
  name: "toko",
  origin: "connected" as const,
  engine: "postgres" as const,
  tls: "verify" as const,
  backup: false,
  connectionLimit: null,
  connections: null,
  bytes: null,
  createdAt: "2026-12-24T00:00:00.000Z",
  links: [],
  lastBackup: null,
};

it("words about a database", () => {
  expect(placeOf({ ...BASE, local: true, host: "127.0.0.1" })).toBe("Server ini");
  expect(placeOf({ ...BASE, local: false, host: "db.example.com" })).toBe("db.example.com");
  // A manager gets no address of another space.
  expect(placeOf({ ...BASE, local: false })).toBe("Di luar server");
  expect(keptDatabases([{ name: "toko" }, { name: "blog" }])).toContain(
    "Database toko, blog tidak",
  );
  expect(keptDatabases([])).toBe("");
  expect(keptDatabases(null)).toBe("");
  expect(keptDatabases(null, true)).toBe(
    " Daftar database tidak dapat dibaca; database yang dipakai aplikasi ini tidak ikut dihapus.",
  );
});

it("a connected database is on this server by its address, in both ways to fill it in", () => {
  const local = (part: Parameters<typeof draft>[0]) => readConnection(draft(part))?.local;
  expect(local({ host: "127.0.0.1" })).toBe(true);
  expect(local({ host: " localhost " })).toBe(true);
  expect(local({ host: "db.example.com" })).toBe(false);
  expect(readConnection(byUrl("mysql://a:b@127.0.0.1/toko"))?.local).toBe(true);
  expect(readConnection(byUrl(SECRET_URL))?.local).toBe(false);
});

describe("a database that the server refused to drop", () => {
  const reason = "database masih dipakai pengguna lain";
  it("cannot be used any more, unlike any other", () => {
    expect(isUsable({})).toBe(true);
    expect(isUsable({ removalProblem: reason })).toBe(false);
  });

  it("names the spaces whose databases could not be read", () => {
    const names = new Map([
      ["main", "Utama"],
      ["s3f9k2", "Toko Budi"],
    ]);
    expect(unreadableSpaces(undefined, names)).toBeNull();
    expect(unreadableSpaces([], names)).toBeNull();
    expect(unreadableSpaces(["s3f9k2"], names)).toBe(
      "Database di ruang Toko Budi tidak dapat dibaca.",
    );
    // A space that was made a moment ago is not in the list of names yet.
    expect(unreadableSpaces(["main", "sbaru1"], names)).toBe(
      "Database di ruang Utama, sbaru1 tidak dapat dibaca.",
    );
  });
});

it("the restore of an app says what becomes of its databases, also when they cannot be read", () => {
  expect(untouchedDatabases([{ name: "toko" }, { name: "blog" }], false)).toBe(
    "Isi database toko, blog tidak berubah: database tidak termasuk dalam cadangan aplikasi.",
  );
  expect(untouchedDatabases([], false)).toBeNull();
  expect(untouchedDatabases(null, false)).toBeNull();
  expect(untouchedDatabases(null, true)).toBe(
    "Daftar database aplikasi ini tidak dapat dibaca. Isi database tidak termasuk dalam cadangan aplikasi.",
  );
});

describe("a service that was on the server before Shiplite", () => {
  const ours = service({ engine: "mariadb", product: "mariadb", port: 3306 });
  const existing = { ...ours, state: "existing" as const };

  it("shows the names of its databases to others; the one of Shiplite does so for PostgreSQL only", () => {
    expect(namesVisible("mariadb", [existing])).toBe(true);
    expect(namesVisible("mariadb", [ours])).toBe(false);
    expect(namesVisible("mariadb", [])).toBe(false);
    expect(namesVisible("postgres", [service({}), existing])).toBe(true);
    expect(namesVisible("postgres", [])).toBe(true);
  });

  it("has a number of connections that Shiplite does not know", () => {
    const shared = "Semua database di layanan ini berbagi 40 koneksi.";
    const single = "Paling banyak 40 untuk satu database.";
    const database = { engine: "mariadb" as const, port: 3306 };
    expect(limitHint(database, [service({}), ours])).toBe(shared);
    expect(limitHint(database, [service({}), existing])).toBe(single);
    // MySQL is offered as the service "mariadb".
    expect(limitHint({ ...database, engine: "mysql" }, [ours])).toBe(shared);
    // Another cluster than the one Shiplite installed, or not known yet.
    expect(limitHint({ engine: "postgres", port: 5433 }, [service({})])).toBe(single);
    expect(limitHint(database, null)).toBe(single);
  });
});

describe("backups of a database", () => {
  const last = (ok: boolean) => ({ ok, at: "2026-12-24T20:00:00.000Z" });

  it("a word for every state; without storage nothing else counts", () => {
    const label = (...args: Parameters<typeof backupWords>) => backupWords(...args).label;
    expect(label({ backup: true, lastBackup: last(true) }, false)).toBe("Belum dicadangkan");
    expect(label({ backup: true, lastBackup: null }, true)).toBe("Belum pernah");
    expect(label({ backup: true, lastBackup: last(true) }, true)).toBe("Berhasil");
    expect(label({ backup: true, lastBackup: last(false) }, null)).toBe("Gagal");
    expect(label({ backup: false, lastBackup: null }, true)).toBe("Tidak dicadangkan");
    // One made by hand that failed is still a failure.
    expect(label({ backup: false, lastBackup: last(false) }, true)).toBe("Gagal");
    const noted = { ...last(true), warnings: ["Tampilan a dilewati."] };
    expect(backupWords({ backup: true, lastBackup: noted }, true)).toMatchObject({
      status: "warn",
      label: "Berhasil, ada catatan",
    });
  });

  it("finds the backup closest to the one of the app, before or after it", () => {
    const at = "2026-12-24T20:00:00.000Z";
    const files = [
      "2026-12-25T20:00:00.000Z",
      "2026-12-24T20:12:00.000Z",
      "2026-12-23T19:00:00.000Z",
    ];
    const found = nearestBackup(
      files.map((time) => ({ at: time })),
      at,
    );
    expect(found?.at).toBe(files[1]);
    expect(nearestText({ at: files[1] ?? "" }, at)).toMatch(/, 12 menit sesudah cadangan ini$/);
    expect(nearestText({ at: files[2] ?? "" }, at)).toMatch(/, 25 jam sebelum cadangan ini$/);
    expect(nearestBackup([], at)).toBeNull();
  });

  it("says what a restore does to the data, the apps, the old database and the disk", () => {
    const links = [{ app: "kasir", variables: [] }];
    const made = restoreEffects({ origin: "created", links }, "24 Des").join("\n");
    for (const text of ["database baru", "kasir diarahkan", "dimulai ulang", "7 hari", "dua kali"])
      expect(made).toContain(text);
    const connected = restoreEffects({ origin: "connected", links: [] }, "24 Des").join("\n");
    expect(connected).toContain("database kosong yang Anda sediakan");
    expect(connected).not.toMatch(/dua kali|dimulai ulang/);
    const until = "2026-12-31T20:00:00.000Z";
    const old = { database: "toko", server: "db.example.com:5432", until };
    expect(switchText({ origin: "created", links }, old)).toContain("dimulai ulang");
    expect(switchText({ origin: "created", links }, old)).toContain("tidak ada di toko.");
    expect(switchText({ origin: "connected", links }, old)).toContain(
      "tidak ada di toko (db.example.com:5432).",
    );
    expect(passwordText({ links })).toContain("kasir");
    expect(passwordText({ links: [] })).not.toContain("dimulai ulang");
  });

  it("keeps a previous database as long as the engine does", () => {
    const engine = readFileSync(
      new URL("../../../engine/lib/db-switch.js", import.meta.url),
      "utf8",
    );
    expect(engine).toContain(`KEEP_DAYS = ${KEEP_DAYS};`);
  });

  it("says why a database that is over is still there", () => {
    const until = "2026-12-20T20:00:00.000Z";
    expect(previousText({ until })).toMatch(/^Disimpan sampai /);
    const kept = previousText({ until, keptFor: ["kasir", "blog"] });
    expect(kept).toContain("Masa simpannya sudah berakhir");
    expect(kept).toContain("kasir dan blog");
    // Only an app of another space: no name, and no word about that space.
    const elsewhere = previousText({ until, keptFor: [] });
    expect(elsewhere).toBe(
      "Masa simpannya sudah berakhir. Masih dipakai aplikasi lain di server ini, sehingga belum dihapus.",
    );
  });

  it("names the apps that are not linked and still use it, before it is removed", () => {
    const dialog = (apps: string[] | undefined) =>
      html(
        createElement(RemoveDialog, {
          database: {
            ...BASE,
            ...{ local: true, host: "127.0.0.1", port: 5432, database: "toko", user: "toko" },
            previous: [],
            ...(apps && { unlinkedUsers: apps }),
          },
          onEnded: noop,
          onClose: noop,
        }),
      );
    expect(dialog(["blog", "kasir"])).toContain("blog dan kasir masih memakai database ini");
    for (const none of [undefined, []])
      expect(dialog(none)).not.toContain("masih memakai database ini");
  });

  it("offers no way back to one that is only kept for its apps", () => {
    const until = "2026-12-31T20:00:00.000Z";
    const page = html(
      createElement(SettingsTab, {
        database: {
          ...BASE,
          ...{ local: false, host: "db.example.com", port: 5432, database: "toko", user: "toko" },
          previous: [
            { database: "toko_2", server: "db.example.com:5432", until },
            { database: "toko_1", server: "db.example.com:5432", until, keptFor: ["blog"] },
          ],
        },
        busy: false,
        reload: noop,
      }),
    );
    expect(page).toContain("masih tercantum di variabel blog");
    expect(page.match(/Pakai kembali/g)).toHaveLength(1);
  });

  it("shows the server of previous databases, only when they can be on different ones", () => {
    const page = (origin: "created" | "connected") =>
      html(
        createElement(SettingsTab, {
          database: {
            ...BASE,
            ...{ local: false, host: "db.example.com", port: 5432, database: "toko", user: "toko" },
            origin,
            previous: ["lama.example.com:5432", "baru.example.com:5432"].map((server, i) => ({
              database: "toko",
              server,
              until: `2026-12-3${i}T20:00:00.000Z`,
            })),
          },
          busy: false,
          reload: noop,
        }),
      );
    for (const server of ["lama.example.com:5432", "baru.example.com:5432"]) {
      expect(page("connected")).toContain(server);
      expect(page("created")).not.toContain(server);
    }
  });

  it("removing once more: says of when the backup is, and what is not in it", () => {
    const at = "2026-12-23T20:00:00.000Z";
    const page = html(
      createElement(RemoveDialog, {
        database: {
          ...BASE,
          ...{ local: true, host: "127.0.0.1", port: 5432, database: "toko", user: "toko" },
          previous: [],
          removalProblem: "ditolak",
          lastBackup: {
            ...{ ok: true, at, key: null, bytes: 1, error: null, warnings: [] },
            lastSuccessAt: at,
          },
        },
        onEnded: noop,
        onClose: noop,
      }),
    );
    expect(page).toContain(dateTime(at));
    expect(page).toContain("Perubahan setelah itu tidak ada di dalamnya");
  });

  it("the confirmation of a restore names the target", () => {
    const text = (part: Parameters<typeof draft>[0]) => targetText(draft(part));
    expect(text({ host: " db.example.com ", port: "5433", database: "kosong" })).toBe(
      "kosong di db.example.com:5433",
    );
    const url = "postgres://toko:rahasia-sekali@db.example.com/kosong";
    expect(targetText(byUrl(url))).toBe("kosong di db.example.com");
  });

  it("a failed restore: the text fits what happened to the apps", () => {
    const text = (error: string) =>
      html(createElement("p", null, restoreResult("toko", error).text));
    expect(text("ditolak")).toContain("Database yang dipakai tidak berubah.");
    expect(text("a: x. Nilai lama dikembalikan, tapi kasir tetap tidak sehat: EACCES.")).toContain(
      "tetapi kasir belum sehat",
    );
    const open = text(
      "a: x. Belum selesai: .env aplikasi kasir tidak dapat ditulis (EROFS). Aplikasi itu masih memakai nilai yang baru, jadi database baru tetap disimpan. Dicoba lagi setiap malam.",
    );
    expect(open).toContain("Periksa aplikasi kasir");
    expect(open).not.toMatch(/coba lagi/);
  });

  it("says to empty the target when a failed restore left something in it", () => {
    const text = "Database tujuan mungkin sudah terisi sebagian";
    const engine = readFileSync(
      new URL("../../../engine/lib/db-backup.js", import.meta.url),
      "utf8",
    );
    expect(engine).toContain(text);
    expect(nextStep(`koneksi terputus. ${text}; kosongkan dahulu sebelum mencoba lagi`)).toBe(
      "Kosongkan database tujuan, atasi penyebabnya, lalu coba lagi.",
    );
    expect(nextStep("koneksi terputus")).toBe("Atasi penyebabnya, lalu coba lagi.");
  });

  it("gives commands that the terminal knows, by ID, so that nothing has to be quoted", () => {
    const file = "2026-12-20T20-00-03Z.tar.gz.spb";
    expect(restoreCommands("dtoko0001", file, "main")).toEqual([
      `sudo shiplite db verify dtoko0001 ${file}`,
      `sudo shiplite db restore dtoko0001 ${file}`,
    ]);
    expect(restoreCommands("dhapus001", file, "s3f9k2", "arsip")[1]).toBe(
      `sudo shiplite db restore dhapus001 ${file} --as arsip --space s3f9k2`,
    );
    const engine = readFileSync(new URL("../../../engine/lib/cli-db.js", import.meta.url), "utf8");
    expect(engine).toContain("db verify <nama> [latest|berkas]");
    expect(engine).toContain("db restore <nama> [latest|berkas] --as <nama baru>");
  });

  it("puts what failed first", () => {
    const row = (name: string, planned: boolean, ok: boolean | null) => ({
      name,
      planned,
      last: ok === null ? null : { ok },
    });
    const rows = [row("a", true, true), row("b", false, false), row("c", true, false)];
    expect(failedFirst(rows).map(({ name }) => name)).toEqual(["c", "a", "b"]);
  });
});
