import { describe, expect, it, vi } from "vitest";
import { AgentError, type AgentRequest } from "../src/agent.js";
import { SESSION_COOKIE } from "../src/http/context.js";
import { BLOG, databaseView, makePanel, makeSharedPanel, TOKO } from "./panel.js";

const PASSWORD = "S4ndi-Sangat-Rahasia";
const ENCODED = "p%40ss-rahasia-sekali";
const URL_TEXT = `postgres://toko:${ENCODED}@db.example.com:5432/toko`;
const FIELDS = {
  engine: "postgres",
  host: "db.example.com",
  port: 5432,
  database: "toko",
  user: "toko",
  password: PASSWORD,
  tls: "verify",
  ca: null,
  options: "",
};
const VARIABLES = [{ name: "DATABASE_URL", part: "url", scheme: "postgres" }];
const DB = "/api/databases/dtoko0001";
const NOT_FOUND = { status: 404, body: { error: "Database tidak ditemukan." } };

/** Everything the panel keeps on disk, as text. */
const stored = (store: ReturnType<typeof makePanel>["store"]): string => {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  return JSON.stringify(
    tables.map(({ name }) => store.db.prepare(`SELECT * FROM "${name}"`).all()),
  );
};

describe("database routes", () => {
  it("a member cannot install or remove a service, see the overview or change a limit", async () => {
    const panel = makeSharedPanel();
    for (const [method, path, body] of [
      ["GET", "/api/databases/overview"],
      ["POST", "/api/databases/services/postgres/install", { consent: true }],
      ["POST", "/api/databases/services/postgres/uninstall"],
      ["POST", `${DB}/limit`, { limit: 40 }],
    ] as const) {
      const code = panel.code("budi");
      const answer = await panel.send(method, path, { ...body, code }, panel.budi, TOKO);
      expect(answer.status).toBe(403);
    }
    expect(panel.state.calls).toEqual([]);
  });

  it("never passes manager-only numbers to a member, nor addresses to the overview", async () => {
    const panel = makeSharedPanel();
    const view = (panel.state.answers["db-list"] as (r: AgentRequest) => unknown)({
      op: "db-list",
      spaces: [TOKO],
    }) as { databases: Record<string, unknown>[] };
    const planted = { ...view.databases[0], password: "sandi-tanam" };
    panel.state.answers["db-list"] = { databases: [planted] };
    panel.state.answers["db-services"] = {
      services: [
        {
          engine: "postgres",
          state: "absent",
          product: "postgres",
          version: null,
          port: null,
          running: false,
          problem: null,
          memoryMb: 72,
          databases: 3,
          estimate: { availableMb: 500, afterMb: 428, needsConsent: false },
        },
      ],
    };
    const list = await panel.send("GET", "/api/databases", {}, panel.budi);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toMatch(/memoryMb|estimate|availableMb|sandi-tanam/);
    expect((list.body.services as object[])[0]).not.toHaveProperty("databases");

    panel.state.answers["db-overview"] = {
      services: [],
      databases: [{ ...planted, space: TOKO }],
    };
    const overview = await panel.send("GET", "/api/databases/overview");
    expect(overview.status).toBe(200);
    const [shown] = overview.body.databases as Record<string, unknown>[];
    expect(shown).toMatchObject({ name: "toko", space: TOKO });
    for (const key of ["host", "port", "user", "database", "password"])
      expect(shown).not.toHaveProperty(key);
  });

  it("passes on why a database could not be removed, which spaces could not be read, and what stays", async () => {
    const panel = makeSharedPanel();
    const removalProblem = "database masih dipakai oleh pengguna lain";
    const list = panel.state.answers["db-list"] as (r: AgentRequest) => { databases: object[] };
    const [view] = list({ op: "db-list", spaces: [TOKO] }).databases;
    const marked = { ...view, removalProblem };
    panel.state.answers["db-list"] = { databases: [marked, view] };
    panel.state.answers["db-get"] = marked;
    panel.state.answers["db-overview"] = {
      services: [],
      databases: [{ ...marked, space: TOKO }],
      unreadable: [BLOG],
    };
    panel.state.answers["db-forget"] = { ok: true, note: "Database toko tetap ada." };

    const { body } = await panel.send("GET", "/api/databases", {}, panel.budi);
    const [first, second] = body.databases as Record<string, unknown>[];
    expect(first).toMatchObject({ removalProblem });
    expect(second).not.toHaveProperty("removalProblem");
    expect((await panel.send("GET", DB, {}, panel.budi)).body).toMatchObject({ removalProblem });
    expect((await panel.send("GET", "/api/databases/overview")).body).toMatchObject({
      databases: [{ removalProblem }],
      unreadable: [BLOG],
    });
    expect(await panel.send("POST", `${DB}/forget`, {}, panel.budi)).toMatchObject({
      status: 200,
      body: { ok: true, note: "Database toko tetap ada." },
    });
  });

  it("an unknown id and an id of another space give the same 404, without using a 2FA code", async () => {
    const panel = makeSharedPanel();
    panel.store.unlock(panel.budi, "kedai");
    for (const [method, rest, body] of [
      ["GET", ""],
      ["PATCH", "", { name: "lain" }],
      ["POST", "/test"],
      ["POST", "/links", { app: "kedai", variables: VARIABLES }],
      ["DELETE", "/links/kedai", { keepValues: false }],
      ["POST", "/reveal"],
      ["POST", "/forget"],
      ["POST", "/remove", { name: "warta", withoutBackup: true }],
    ] as const)
      for (const id of ["dblog0001", "dtidakada", "..%2Fx", "DTOKO0001"]) {
        const code = panel.code("budi");
        const path = `/api/databases/${id}${rest}`;
        const answer = await panel.send(method, path, { ...body, code }, panel.budi);
        expect({ method, rest, id, answer }).toEqual({ method, rest, id, answer: NOT_FOUND });
      }
  });

  it("an app of another space is refused before the agent is asked to change anything", async () => {
    const panel = makeSharedPanel();
    const app = "warta";
    for (const [method, path, body] of [
      ["POST", "/api/databases", { engine: "postgres", name: "x", app, variables: VARIABLES }],
      ["POST", "/api/databases/connect", { name: "x", connection: FIELDS, backup: false, app }],
      ["POST", `${DB}/links`, { app, variables: VARIABLES }],
      ["DELETE", `${DB}/links/${app}`, { keepValues: true }],
    ] as const) {
      const answer = await panel.send(method, path, body, panel.budi);
      expect(answer).toEqual({ status: 404, body: { error: "Aplikasi tidak ditemukan." } });
    }
    expect(panel.ops().filter((op) => op !== "list")).toEqual([]);
    const forPanel = await panel.send("POST", `${DB}/links`, {
      app: "panel",
      variables: VARIABLES,
    });
    expect(forPanel).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("panel") },
    });
  });

  const WRITES = [
    ["POST", "/api/databases", { engine: "postgres", name: "x", variables: VARIABLES }],
    ["POST", "/api/databases/connect", { name: "x", connection: FIELDS, backup: false }],
    ["POST", `${DB}/links`, { variables: VARIABLES }],
    ["DELETE", `${DB}/links/kedai`, { keepValues: false }],
  ] as const;
  const withApp = (path: string, body: object) =>
    path.endsWith("/kedai") ? body : { ...body, app: "kedai" };

  it("changes the variables of an app only while the app is unlocked", async () => {
    const panel = makeSharedPanel();
    for (const [method, path, body] of WRITES) {
      const answer = await panel.send(method, path, withApp(path, body), panel.budi);
      expect([path, answer.status, answer.body.locked]).toEqual([path, 423, true]);
    }
    expect(panel.ops().filter((op) => op !== "list")).toEqual([]);

    panel.store.unlock(panel.budi, "kedai");
    for (const [method, path, body] of WRITES) {
      const answer = await panel.send(method, path, withApp(path, body), panel.budi);
      expect([path, answer.status]).toEqual([path, 200]);
    }
  });

  it("needs no unlock where no variable of an app is written", async () => {
    const panel = makeSharedPanel();
    for (const [method, path, body] of [
      ...WRITES.slice(0, 2),
      ["DELETE", `${DB}/links/kedai`, { keepValues: true }],
    ] as const) {
      const answer = await panel.send(method, path, body, panel.budi);
      expect([path, answer.status]).toEqual([path, 200]);
    }
  });

  it("checks the body and the app before the lock", async () => {
    const panel = makeSharedPanel();
    const send = (app: string, variables: object) =>
      panel.send("POST", `${DB}/links`, { app, variables }, panel.budi);
    expect((await send("kedai", [])).status).toBe(400);
    expect((await send("warta", VARIABLES)).status).toBe(404);
  });

  it("sends the requests of the contract to the agent", async () => {
    const panel = makeSharedPanel();
    panel.store.unlock(panel.budi, "kedai");
    const sent = async (method: string, path: string, body?: object) => {
      panel.state.calls.length = 0;
      const code = panel.code("budi");
      const answer = await panel.send(method, path, { ...body, code }, panel.budi);
      expect(answer.status).toBe(200);
      const { actor, spaces, ...request } = panel.state.calls.at(-1) as AgentRequest;
      expect(spaces).toEqual([TOKO]);
      return request;
    };
    const create = { engine: "mariadb", name: "baru", app: "kedai", variables: VARIABLES };
    expect(await sent("POST", "/api/databases", { ...create, replace: true })).toEqual({
      op: "db-create",
      ...create,
      replace: true,
    });
    const connect = { name: "lama", connection: { url: URL_TEXT }, backup: true };
    expect(await sent("POST", "/api/databases/connect", connect)).toEqual({
      op: "db-connect",
      ...connect,
    });
    expect(await sent("POST", "/api/databases/test", { connection: FIELDS })).toEqual({
      op: "db-test",
      connection: FIELDS,
    });
    expect(await sent("POST", `${DB}/test`)).toEqual({ op: "db-test", id: "dtoko0001" });
    expect(await sent("POST", `${DB}/links`, { app: "kedai", variables: VARIABLES })).toEqual({
      op: "db-link",
      id: "dtoko0001",
      app: "kedai",
      variables: VARIABLES,
    });
    expect(await sent("DELETE", `${DB}/links/kedai`, { keepValues: true })).toEqual({
      op: "db-unlink",
      id: "dtoko0001",
      app: "kedai",
      keepValues: true,
    });
    expect(await sent("PATCH", DB, { backup: true })).toEqual({
      op: "db-update",
      id: "dtoko0001",
      backup: true,
    });
    expect(await sent("POST", `${DB}/forget`)).toEqual({ op: "db-forget", id: "dtoko0001" });
    expect(await sent("POST", "/api/databases/tools", { tool: "mariadb-client" })).toEqual({
      op: "job-start",
      type: "db-tools",
      args: { tool: "mariadb-client" },
    });
    expect(await sent("POST", `${DB}/remove`, { name: "toko", withoutBackup: true })).toEqual({
      op: "job-start",
      type: "db-remove",
      args: { id: "dtoko0001", name: "toko", withoutBackup: true },
    });
  });

  it("starts the jobs of the server and sets a limit for managers", async () => {
    const panel = makeSharedPanel();
    const last = () => panel.state.calls.at(-1);
    await panel.send("POST", "/api/databases/services/mariadb/install", { consent: true });
    expect(last()).toMatchObject({
      type: "db-install",
      args: { engine: "mariadb", consent: true },
      spaces: "*",
    });
    await panel.send("POST", "/api/databases/services/mariadb/uninstall", { code: panel.code() });
    expect(last()).toMatchObject({ type: "db-uninstall", args: { engine: "mariadb" } });
    const limit = await panel.send("POST", `${DB}/limit`, { limit: 20 });
    expect(last()).toMatchObject({ op: "db-limit", id: "dtoko0001", limit: 20, spaces: "*" });
    expect(limit.body).not.toHaveProperty("host");
  });

  it("needs a 2FA code to reveal, to remove and to remove a service", async () => {
    const panel = makeSharedPanel();
    for (const [path, body, session, user] of [
      [`${DB}/reveal`, {}, panel.budi, "budi"],
      [`${DB}/remove`, { name: "toko", withoutBackup: true }, panel.budi, "budi"],
      ["/api/databases/services/postgres/uninstall", {}, panel.token, "admin"],
    ] as const) {
      for (const code of [undefined, panel.wrongCode(user)]) {
        const answer = await panel.send("POST", path, { ...body, code }, session);
        expect([path, answer.status >= 400]).toEqual([path, true]);
      }
      expect(panel.ops()).not.toContain("db-reveal");
      expect(panel.ops()).not.toContain("job-start");
    }
  });

  it("shows the address once and notes it in the activity of the space", async () => {
    const panel = makeSharedPanel();
    const code = panel.code("budi");
    const answer = await panel.send("POST", `${DB}/reveal`, { code }, panel.budi);
    expect(answer).toMatchObject({ status: 200, body: { password: "sandi-rahasia" } });
    expect(panel.audits("db-reveal")).toMatchObject([
      { target: "toko", ok: true, space: TOKO, detail: null },
    ]);
    expect(stored(panel.store)).not.toContain("sandi-rahasia");
  });

  it("removes only with the typed name and the consent to do it without a backup", async () => {
    const panel = makeSharedPanel();
    for (const body of [
      { name: "salah", withoutBackup: true },
      { name: "toko" },
      { name: "toko", withoutBackup: false },
    ]) {
      const code = panel.code("budi");
      const answer = await panel.send("POST", `${DB}/remove`, { ...body, code }, panel.budi);
      expect(answer.status).toBe(400);
    }
    expect(panel.ops()).not.toContain("job-start");
  });

  it("records a restart that failed, without the password in its reason", async () => {
    const panel = makeSharedPanel();
    panel.store.unlock(panel.budi, "kedai");
    const { state } = panel;
    state.answers["db-create"] = {
      database: (state.answers["db-get"] as (r: AgentRequest) => unknown)({
        op: "db-get",
        id: "dtoko0001",
        spaces: [TOKO],
      }),
      restart: { ok: false, reverted: true, error: "health check gagal" },
    };
    const body = { engine: "postgres", name: "toko", app: "kedai", variables: VARIABLES };
    const answer = await panel.send("POST", "/api/databases", body, panel.budi);
    expect(answer).toMatchObject({ status: 200, body: { restart: { ok: false } } });
    expect(panel.audits("db-create")).toMatchObject([
      { ok: false, detail: expect.stringContaining("health check gagal") },
    ]);
  });

  it("hides a password that the reason of a failed restart repeats", async () => {
    const panel = makeSharedPanel();
    panel.store.unlock(panel.budi, "kedai");
    const { state } = panel;
    const { space: _, ...database } = databaseView("dbaru0001", "lama", "kedai", TOKO);
    state.answers["db-connect"] = {
      database,
      restart: { ok: false, reverted: true, error: `gagal masuk dengan ${PASSWORD}` },
    };
    const body = { name: "lama", connection: FIELDS, backup: false, app: "kedai" };
    const answer = await panel.send("POST", "/api/databases/connect", body, panel.budi);
    expect(answer).toMatchObject({ status: 200, body: { restart: { ok: false } } });
    expect(panel.audits("db-connect")).toMatchObject([{ ok: false }]);
    expect(JSON.stringify(answer.body)).not.toContain(PASSWORD);
    expect(stored(panel.store)).not.toContain(PASSWORD);
  });

  it.each([
    ["options", { ...FIELDS, options: "sslmode=require&sslpassword=kunci%40berkas" }],
    ["address", { url: `${URL_TEXT}?sslpassword=kunci%40berkas` }],
  ])("hides a password option of the %s that an error repeats", async (_name, connection) => {
    const panel = makeSharedPanel();
    for (const secret of ["kunci%40berkas", "kunci@berkas"]) {
      panel.state.failures["db-test"] = `opsi sslpassword=${secret} ditolak`;
      const answer = await panel.send("POST", "/api/databases/test", { connection }, panel.budi);
      expect(answer.status).toBe(424);
      expect(JSON.stringify(answer.body)).not.toContain(secret);
    }
    // Other options are not secret.
    panel.state.failures["db-test"] = "opsi sslmode=require ditolak";
    const other = await panel.send("POST", "/api/databases/test", { connection }, panel.budi);
    expect(other.body.error).toBe("opsi sslmode=require ditolak");
  });

  it("a database may be named panel: the request stays in its one space", async () => {
    const panel = makeSharedPanel();
    const view = (panel.state.answers["db-get"] as (r: AgentRequest) => unknown)({
      op: "db-get",
      id: "dtoko0001",
      spaces: [TOKO],
    });
    panel.state.answers["db-update"] = view;
    for (const [method, path, body] of [
      ["GET", "/api/databases/name?engine=postgres&name=panel"],
      ["POST", "/api/databases", { engine: "postgres", name: "panel" }],
      ["POST", "/api/databases/connect", { name: "panel", connection: FIELDS, backup: false }],
      ["PATCH", DB, { name: "panel" }],
    ] as const) {
      const answer = await panel.send(method, path, body);
      expect([path, answer.status, panel.state.calls.at(-1)?.spaces]).toEqual([
        path,
        200,
        ["main"],
      ]);
    }
  });

  it("tells a missing app from a missing database, as the agent does", async () => {
    const panel = makeSharedPanel();
    panel.store.unlock(panel.budi, "kedai");
    const body = { app: "kedai", variables: VARIABLES };
    for (const [message, shown] of [
      ["app tidak terdaftar", "Aplikasi tidak ditemukan."],
      ["database tidak ditemukan", "Database tidak ditemukan."],
    ] as const) {
      panel.state.answers["db-link"] = () => {
        throw new AgentError(message, "not-found");
      };
      const answer = await panel.send("POST", `${DB}/links`, body, panel.budi);
      expect(answer).toEqual({ status: 404, body: { error: shown } });
    }
  });

  it.each([
    ["fields", FIELDS, [PASSWORD]],
    ["short password", { ...FIELDS, password: "k9!" }, ["k9!"]],
    ["url", { url: URL_TEXT }, [ENCODED, "p@ss-rahasia-sekali", URL_TEXT]],
  ])("keeps a password sent as %s out of activity, logs, errors and storage", async (...row) => {
    const [, connection, secrets] = row;
    const lines: string[] = [];
    const panel = makePanel({ log: (line) => lines.push(line) });
    const answers: unknown[] = [];
    const send = async (path: string, body: object) =>
      answers.push((await panel.send("POST", path, body)).body);
    const connect = { name: "lama", connection, backup: false };
    const echo = `gagal masuk dengan ${secrets.join(" dan ")}`;
    // An agent that repeats what it was given, and one that fails in another way.
    for (const op of ["db-connect", "db-test"]) panel.state.failures[op] = echo;
    await send("/api/databases/connect", connect);
    await send("/api/databases/test", { connection });
    panel.state.failures = {};
    panel.state.answers["db-connect"] = { unreadable: echo };
    await send("/api/databases/connect", connect);
    panel.state.answers["db-connect"] = () => {
      throw new Error("soket putus");
    };
    await send("/api/databases/connect", connect);
    // A body that is refused: the reason names no value.
    await send("/api/databases/connect", { ...connect, backup: "ya" });
    await send("/api/databases/test", { connection: { ...connection, port: "x", url: 1 } });

    expect(panel.audits("db-connect").length).toBeGreaterThan(1);
    const everything = [JSON.stringify(answers), lines.join("\n"), stored(panel.store)].join("\n");
    for (const secret of secrets) expect(everything).not.toContain(secret);
  });

  it("refuses bodies that the contract does not allow", async () => {
    const panel = makeSharedPanel();
    for (const [method, path, body] of [
      ["POST", "/api/databases", { engine: "mysql", name: "x" }],
      ["POST", "/api/databases", { engine: "postgres", name: "" }],
      ["POST", "/api/databases/connect", { name: "x", backup: false }],
      ["POST", "/api/databases/tools", { tool: "postgresql-client-18" }],
      ["PATCH", DB, {}],
      ["POST", `${DB}/links`, { app: "kedai", variables: [] }],
      ["POST", `${DB}/links`, { app: "kedai", variables: [{ name: "__proto__", part: "url" }] }],
      ["POST", `${DB}/links`, { app: "kedai", variables: [{ name: "1X", part: "url" }] }],
      ["DELETE", `${DB}/links/kedai`, {}],
      ["GET", "/api/databases/name?engine=mysql&name=x"],
    ] as const) {
      const answer = await panel.send(method, path, body, panel.budi);
      expect([path, answer.status]).toEqual([path, 400]);
    }
    for (const [path, body] of [
      [`${DB}/limit`, { limit: 41 }],
      [`${DB}/limit`, { limit: 0 }],
      ["/api/databases/services/redis/install", { consent: true }],
      ["/api/databases/services/postgres/install", {}],
    ] as const)
      expect((await panel.send("POST", path, body)).status).toBe(400);
    expect(panel.ops().filter((op) => op !== "list")).toEqual([]);
  });

  it("passes the locked variables of an app on", async () => {
    const panel = makeSharedPanel();
    const locked = { DB_HOST: { id: "dtoko0001", name: "toko" } };
    panel.state.answers["env-keys"] = { keys: [], required: [], missing: [], locked };
    panel.store.unlock(panel.budi, "kedai");
    const answer = await panel.send("GET", "/api/apps/kedai/env", {}, panel.budi);
    expect(answer.body.locked).toEqual(locked);
  });

  it("does not show a database of the space a manager is not in", async () => {
    const panel = makeSharedPanel();
    const answer = await panel.send("GET", DB, {}, panel.token, BLOG);
    expect(answer.status).toBe(404);
  });

  describe("running connection tests", () => {
    const BUSY = {
      status: 429,
      body: { error: "Masih ada tes koneksi yang berjalan. Coba lagi sebentar lagi." },
    };
    const RESULT = { steps: [], server: null, encrypted: null };

    /** A panel whose tests run until `finish` is called. */
    const held = () => {
      const panel = makeSharedPanel();
      panel.addUser("tono", { role: "member", space: TOKO });
      const waiting: (() => void)[] = [];
      panel.state.answers["db-test"] = () =>
        new Promise((resolve) => waiting.push(() => resolve(RESULT)));
      const running = () => panel.ops().filter((op) => op === "db-test").length;
      const start = async (session: string, path = "/api/databases/test", space?: string) => {
        const before = running();
        const answer = panel.send("POST", path, { connection: FIELDS }, session, space);
        await vi.waitFor(() => expect(running()).toBe(before + 1));
        return { answer };
      };
      const finish = () => {
        for (const done of waiting.splice(0)) done();
      };
      return { panel, start, finish };
    };

    it("allows one per user, on both routes, and frees the place when it ends", async () => {
      const { panel, start, finish } = held();
      const first = await start(panel.budi);
      for (const path of ["/api/databases/test", `${DB}/test`])
        expect(await panel.send("POST", path, { connection: FIELDS }, panel.budi)).toEqual(BUSY);
      // A second session of the same user is the same user.
      const again = panel.signIn("budi");
      expect(await panel.send("POST", `${DB}/test`, {}, again)).toEqual(BUSY);
      finish();
      expect((await first.answer).status).toBe(200);
      const next = await start(panel.budi, `${DB}/test`);
      finish();
      expect((await next.answer).status).toBe(200);
    });

    it("allows four in total", async () => {
      const { panel, start, finish } = held();
      const tono = panel.signIn("tono");
      const answers = [
        await start(panel.budi),
        await start(panel.siti),
        await start(panel.rina, `${DB}/test`, TOKO),
        await start(panel.token),
      ];
      expect(await panel.send("POST", "/api/databases/test", { connection: FIELDS }, tono)).toEqual(
        BUSY,
      );
      finish();
      for (const { answer } of answers) expect((await answer).status).toBe(200);
      const next = await start(tono);
      finish();
      expect((await next.answer).status).toBe(200);
    });

    it("frees the place after an error", async () => {
      const panel = makeSharedPanel();
      const test = (path = "/api/databases/test") =>
        panel.send("POST", path, { connection: FIELDS }, panel.budi);
      panel.state.failures["db-test"] = "engine sibuk";
      expect((await test()).status).toBe(424);
      expect((await test(`${DB}/test`)).status).toBe(424);
      panel.state.failures = {};
      expect((await test("/api/databases/dtidakada/test")).status).toBe(404);
      expect((await test()).status).toBe(200);
    });

    it("keeps the place of a closed request only as long as the agent works on it", async () => {
      const { panel, start, finish } = held();
      const closed = new AbortController();
      const request = panel.app.request("/api/databases/test", {
        method: "POST",
        headers: {
          origin: "http://localhost:4600",
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${panel.budi}`,
        },
        body: JSON.stringify({ connection: FIELDS }),
        signal: closed.signal,
      });
      await vi.waitFor(() => expect(panel.ops()).toContain("db-test"));
      closed.abort();
      const test = () =>
        panel.send("POST", "/api/databases/test", { connection: FIELDS }, panel.budi);
      expect(await test()).toEqual(BUSY);
      finish();
      await request;
      const next = await start(panel.budi);
      finish();
      expect((await next.answer).status).toBe(200);
    });
  });
});
