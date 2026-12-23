import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentError, type AgentRequest } from "../src/agent.js";
import { setupCodeCommand } from "../src/cli/setup-code.js";
import { createMonitorAgent } from "../src/space-sync.js";
import { openStore } from "../src/store.js";
import { BLOG, jobView, makePanel, makeSharedPanel, TOKO } from "./panel.js";

const idOf = (panel: { store: ReturnType<typeof openStore> }, username: string) =>
  panel.store.findUser(username)?.id ?? 0;

describe("accounts from before spaces", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "shiplite-spaces-"));
    file = path.join(dir, "panel.db");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** The tables of panel 0.5 that got a new column, with one row each. */
  const makeOldDatabase = () => {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL, totp_secret TEXT NOT NULL, totp_last_step INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL);
      CREATE TABLE audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, username TEXT, cf_email TEXT, ip TEXT,
        action TEXT NOT NULL, target TEXT, ok INTEGER NOT NULL, detail TEXT);
    `);
    insertOldUser(db, "ani");
    insertOldUser(db, "budi");
    insertOldAudit(db, "ani");
    db.close();
  };
  // The statements of panel 0.5, as they were.
  const insertOldUser = (db: DatabaseSync, name: string) =>
    db
      .prepare(
        "INSERT INTO users (username, password_hash, totp_secret, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(name, "hash", "rahasia", "2026-12-01T00:00:00.000Z");
  const insertOldAudit = (db: DatabaseSync, name: string) =>
    db
      .prepare(
        "INSERT INTO audit (at, username, cf_email, ip, action, target, ok, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("2026-12-01T00:00:00.000Z", name, null, null, "login", null, 1, null);

  it("existing users become managers and members of main exactly once; a user added later as member stays a member", () => {
    makeOldDatabase();
    let store = openStore(file);
    const id = (name: string) => store.findUser(name)?.id ?? 0;
    expect(store.accessOf(id("ani"))).toEqual({ role: "manager", spaces: ["main"] });
    expect(store.accessOf(id("budi"))).toEqual({ role: "manager", spaces: ["main"] });
    store.syncSpaces([
      { id: "main", name: "Utama", frozen: false },
      { id: TOKO, name: "Toko", frozen: false },
    ]);
    store.upsertUser("citra", "hash", "rahasia", { role: "member", space: TOKO });
    store.removeMembership(id("budi"), "main");
    store.close();
    store = openStore(file);
    expect(store.accessOf(id("citra"))).toEqual({ role: "member", spaces: [TOKO] });
    expect(store.accessOf(id("budi"))).toEqual({ role: "manager", spaces: [] });
    store.close();
  });

  it("panel 0.5 still works on this database; what it adds has no rights on a shared server", () => {
    makeOldDatabase();
    const first = openStore(file);
    first.saveSpace({ id: TOKO, name: "Toko", frozen: false });
    first.close();
    const db = new DatabaseSync(file);
    insertOldUser(db, "dewi");
    insertOldAudit(db, "dewi");
    for (const sql of [
      "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ('h', 1, 'a', 'z')",
      "INSERT OR REPLACE INTO unlocks (session_hash, app, expires_at) SELECT token_hash, 'tools', 'z' FROM sessions WHERE token_hash = 'h'",
      "INSERT OR REPLACE INTO exec_jobs (job_id, session_hash) SELECT 'j', token_hash FROM sessions WHERE token_hash = 'h'",
      "INSERT OR REPLACE INTO github_states (state_hash, session_hash, expires_at) SELECT 's', token_hash, 'z' FROM sessions WHERE token_hash = 'h'",
    ])
      expect(db.prepare(sql).run().changes).toBe(1);
    expect(db.prepare("DELETE FROM users WHERE username = 'budi'").run().changes).toBe(1);
    db.close();
    const store = openStore(file);
    expect(store.accessOf(store.findUser("dewi")?.id ?? 0)).toEqual({ role: "member", spaces: [] });
    expect(store.listAudit(10).map(({ space }) => space)).toEqual([null, null]);
    store.close();
  });

  it("on a server that never had a second space, accounts of panel 0.5 are managers of main, as there", () => {
    makeOldDatabase();
    openStore(file).close();
    const db = new DatabaseSync(file);
    insertOldUser(db, "dewi");
    db.close();
    const store = openStore(file);
    const dewi = store.accessOf(store.findUser("dewi")?.id ?? 0);
    expect(dewi).toEqual({ role: "manager", spaces: ["main"] });
    store.close();
  });

  it("without any manager left after a downgrade, the accounts get their power back", () => {
    makeOldDatabase();
    openStore(file).close();
    const db = new DatabaseSync(file);
    db.exec("INSERT INTO spaces (id, name) VALUES ('s1toko', 'Toko'); DELETE FROM users");
    insertOldUser(db, "eka");
    db.close();
    const store = openStore(file);
    expect(store.accessOf(store.findUser("eka")?.id ?? 0)?.role).toBe("manager");
    store.close();
  });
});

describe("session", () => {
  it("names the own spaces only; `shared` tells that there are others", async () => {
    const panel = makeSharedPanel();
    const session = async (token?: string) =>
      (await panel.send("GET", "/api/session", {}, token)).body;
    expect(await session()).toMatchObject({
      role: "manager",
      spaces: [{ id: "main", name: "Utama", frozen: false }],
      shared: true,
    });
    const budi = await session(panel.budi);
    expect(budi).toMatchObject({
      role: "member",
      spaces: [{ id: TOKO, name: "Toko Budi", frozen: false }],
      shared: true,
    });
    expect(JSON.stringify(budi)).not.toContain("Blog");
    expect((await session(panel.rina)).spaces).toHaveLength(2);
  });
});

describe("spaces", () => {
  it("the list has the members and usage, and only what space-list may tell about apps", async () => {
    const panel = makeSharedPanel();
    panel.store.removeMembership(idOf(panel, "siti"), BLOG);
    const { status, body } = await panel.send("GET", "/api/spaces");
    expect(status).toBe(200);
    expect(body.spaces).toMatchObject([
      // The engine's 1970 for the main space is not a date to show.
      { id: "main", createdAt: null, members: [{ username: "admin", role: "manager" }] },
      {
        id: TOKO,
        members: [{ username: "budi" }, { username: "rina" }],
        usage: { memoryMb: 1 },
        apps: [
          {
            name: "kedai",
            status: "active",
            domains: ["kedai.example.com"],
            memory: 1,
            movePending: false,
          },
        ],
      },
      { id: BLOG, members: [{ username: "rina" }] },
    ]);
    expect(body.withoutSpace).toMatchObject([{ username: "siti", role: "member" }]);
    expect(JSON.stringify(body)).not.toContain("RAHASIA");
    // An interrupted move is told here and on the page of the app, without the space it came from.
    panel.unfinished.set("kedai", BLOG);
    const pending = await panel.send("GET", "/api/spaces");
    expect(pending.body.spaces).toMatchObject([
      {},
      { apps: [{ name: "kedai", movePending: true }] },
      {},
    ]);
    const kedai = await panel.send("GET", "/api/apps/kedai", {}, panel.budi);
    expect(kedai.body).toMatchObject({ name: "kedai", movePending: true });
    expect(JSON.stringify(kedai.body)).not.toContain(BLOG);
    // Without figures the rest is still answered.
    panel.state.failures["space-usage"] = "belum diukur";
    const without = await panel.send("GET", "/api/spaces");
    expect(without.body.spaces).toMatchObject([{ usage: null }, { usage: null }, { usage: null }]);
  });

  it("create, rename and quota: checked, with a 2FA code, and recorded", async () => {
    const panel = makeSharedPanel();
    for (const [method, url, body, status] of [
      ["POST", "/api/spaces", { name: " " }, 400],
      ["POST", "/api/spaces", { name: "a".repeat(41) }, 400],
      ["POST", "/api/spaces", { name: "Baru", limits: { memoryMb: 0, diskMb: 1 } }, 400],
      ["PATCH", "/api/spaces/tidak-ada", { name: "Baru" }, 404],
      ["PUT", "/api/spaces/limits", { limits: {} }, 400],
      ["PUT", "/api/spaces/limits", { limits: { [TOKO]: { memoryMb: 1.5, diskMb: 1 } } }, 400],
      ["PUT", "/api/spaces/limits", { limits: { lain: null } }, 404],
      ["POST", "/api/spaces", { name: "Baru" }, 403],
      ["PATCH", `/api/spaces/${TOKO}`, { name: "Baru" }, 403],
      ["PUT", "/api/spaces/limits", { limits: { [TOKO]: null } }, 403],
    ] as const) {
      const res = await panel.send(method, url, { ...body, code: panel.wrongCode() });
      expect({ url, body, status: res.status }).toEqual({ url, body, status });
    }
    expect(panel.ops().filter((op) => op !== "space-list")).toEqual([]);

    const limits = { memoryMb: 512, diskMb: 2048 };
    await panel.send("POST", "/api/spaces", { name: " Baru ", limits, code: panel.code() });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "space-create",
      name: "Baru",
      limits,
      spaces: "*",
      actor: "admin",
    });
    expect(panel.store.listSpaces().map(({ name }) => name)).toContain("Baru");
    const renamed = { name: "Toko Besar", code: panel.code() };
    expect((await panel.send("PATCH", `/api/spaces/${TOKO}`, renamed)).status).toBe(200);
    const session = await panel.send("GET", "/api/session", {}, panel.budi);
    expect(session.body.spaces).toMatchObject([{ name: "Toko Besar" }]);
    const both = { [TOKO]: limits, [BLOG]: null };
    await panel.send("PUT", "/api/spaces/limits", { limits: both, code: panel.code() });
    expect(panel.state.calls.at(-1)).toMatchObject({ op: "space-limits", limits: both });
    // Members read about their own quota, without the names of the others.
    const own = (await panel.send("GET", "/api/audit", {}, panel.budi)).body;
    expect(own).toMatchObject([
      { action: "space-limits", detail: "RAM 512 MB, disk 2048 MB" },
      { action: "space-update", target: "Toko Besar" },
      { action: "space-update", ok: false },
    ]);
    expect(JSON.stringify(own)).not.toContain("Blog");
  });

  it("the list says what the server has and proposes a quota; unknown figures are null", async () => {
    const panel = makeSharedPanel();
    const list = panel.state.answers["space-list"] as (request: AgentRequest) => object[];
    const server = { memoryMb: 1980, diskMb: 40_000, reservedMemoryMb: 550 };
    const suggested = { memoryMb: 357, diskMb: 8000 };
    const withFigures = (figures: object) => (request: AgentRequest) =>
      list(request).map((space, i) => (i === 0 ? { ...space, ...figures } : space));
    panel.state.answers["space-list"] = withFigures({ server, suggested });
    const { body } = await panel.send("GET", "/api/spaces");
    expect(body).toMatchObject({ server, suggested });
    expect(Object.keys((body.spaces as object[])[0] ?? {})).not.toContain("server");
    panel.state.answers["space-list"] = withFigures({ server: null, suggested: null });
    expect((await panel.send("GET", "/api/spaces")).body).toMatchObject({
      server: null,
      suggested: null,
    });
  });

  it("sharing with an existing account adds it; a refused quota does not undo the new space", async () => {
    const panel = makeSharedPanel();
    panel.state.failures["space-limits"] = "jatah ditolak";
    const { status, body } = await panel.send("POST", "/api/spaces", {
      name: "Baru",
      limitsOf: { main: null },
      member: "budi",
      code: panel.code(),
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      limitsProblem: "jatah ditolak",
      member: { user: { username: "budi", role: "member" }, setup: null },
    });
    expect(panel.store.membershipsOf(idOf(panel, "budi")).sort()).toEqual([TOKO, "s3baru"].sort());
  });

  it("an allowed domain: checked, with a 2FA code, recorded for that space", async () => {
    const panel = makeSharedPanel();
    const allow = (space: string, body: object) =>
      panel.send("POST", `/api/spaces/${space}/domains`, body);
    const domain = "blog.example.com";
    expect((await allow(TOKO, { domain: "bukan domain", code: panel.code() })).status).toBe(400);
    expect((await allow("tidak-ada", { domain, code: panel.code() })).status).toBe(404);
    expect((await allow(TOKO, { domain })).status).toBe(400);
    expect((await allow(TOKO, { domain, code: panel.wrongCode() })).status).toBe(403);
    expect(panel.ops()).not.toContain("space-domain-allow");
    expect(await allow(TOKO, { domain: " Blog.Example.com ", code: panel.code() })).toMatchObject({
      status: 200,
      body: { domain },
    });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "space-domain-allow",
      domain,
      space: TOKO,
      spaces: "*",
      actor: "admin",
    });
    expect(panel.audits("space-domain-allow")[0]).toMatchObject({
      target: domain,
      ok: true,
      space: TOKO,
    });
    panel.state.failures["space-domain-allow"] = "sedang dipakai ruang lain";
    expect((await allow(TOKO, { domain, code: panel.code() })).status).toBe(424);
    expect(panel.audits("space-domain-allow")[0]).toMatchObject({ ok: false });
  });

  it("an allowed domain is withdrawn: with a 2FA code, recorded, and the engine may refuse it", async () => {
    const panel = makeSharedPanel();
    const withdraw = (space: string, domain: string, body: object) =>
      panel.send("DELETE", `/api/spaces/${space}/domains/${encodeURIComponent(domain)}`, body);
    const domain = "blog.example.com";
    expect((await withdraw(TOKO, "bukan domain", { code: panel.code() })).status).toBe(400);
    expect((await withdraw("tidak-ada", domain, { code: panel.code() })).status).toBe(404);
    expect((await withdraw(TOKO, domain, {})).status).toBe(400);
    expect((await withdraw(TOKO, domain, { code: panel.wrongCode() })).status).toBe(403);
    expect(panel.ops()).not.toContain("space-domain-disallow");
    expect(await withdraw(TOKO, domain, { code: panel.code() })).toMatchObject({ status: 200 });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "space-domain-disallow",
      domain,
      space: TOKO,
      spaces: "*",
      actor: "admin",
    });
    expect(panel.audits("space-domain-disallow")[0]).toMatchObject({
      target: domain,
      ok: true,
      space: TOKO,
    });
    panel.state.failures["space-domain-disallow"] = "domain itu sedang dipakai";
    expect((await withdraw(TOKO, domain, { code: panel.code() })).status).toBe(424);
    expect(panel.audits("space-domain-disallow")[0]).toMatchObject({ ok: false });
  });

  it("freeze, unfreeze and remove start jobs; not for main, and removing asks for the name", async () => {
    const panel = makeSharedPanel();
    const send = (url: string, body: Record<string, unknown> = {}) =>
      panel.send("POST", `/api/spaces/${url}`, { ...body, code: panel.code() });
    for (const action of ["freeze", "unfreeze", "remove"])
      expect((await send(`main/${action}`, { confirm: "Utama" })).status).toBe(409);
    expect((await send("tidak-ada/freeze")).status).toBe(404);
    expect((await send(`${TOKO}/remove`, { confirm: "Toko" })).status).toBe(400);
    expect(panel.ops()).not.toContain("job-start");
    for (const [url, body, type, withoutBackup] of [
      ["freeze", {}, "space-freeze", false],
      ["unfreeze", {}, "space-unfreeze", false],
      ["remove", { confirm: "Toko Budi", withoutBackup: true }, "space-remove", true],
    ] as const) {
      expect((await send(`${TOKO}/${url}`, body)).status).toBe(200);
      expect(panel.state.calls.at(-1)).toEqual({
        op: "job-start",
        type,
        args: { space: TOKO, withoutBackup },
        spaces: "*",
        actor: "admin",
      });
      expect(panel.audits()[0]).toMatchObject({ action: type, target: "Toko Budi", space: TOKO });
    }
  });

  it("a removed space no longer counts as a membership, and the server stays strict", async () => {
    const panel = makeSharedPanel();
    panel.store.syncSpaces([{ id: "main", name: "Utama", frozen: false }]);
    expect(panel.store.membershipsOf(idOf(panel, "budi"))).toEqual([]);
    expect((await panel.send("GET", "/api/overview", {}, panel.budi)).status).toBe(404);
    expect(panel.store.ownerOf("tidak-dikenal")).toBeNull();
  });
});

describe("members and roles", () => {
  it("an existing account gets access at once; a new name gets a setup code with its role and space", async () => {
    const panel = makeSharedPanel();
    const add = (body: Record<string, unknown>) =>
      panel.send("POST", `/api/spaces/${TOKO}/members`, { ...body, code: panel.code() });
    expect((await add({ username: "siti" })).body).toMatchObject({
      user: { username: "siti", role: "member" },
      setup: null,
    });
    expect(panel.store.membershipsOf(idOf(panel, "siti")).sort()).toEqual([TOKO, BLOG].sort());
    const invited = await add({ username: "tamu" });
    expect(invited.body.user).toBeNull();
    const { code } = invited.body.setup as { code: string };
    expect(panel.audits("user-add")).toMatchObject([{ target: "tamu", space: TOKO }]);

    // Whatever the request says, the stored role and space count.
    const setup = await finishSetup(panel, code, { role: "manager", space: "main" });
    expect(setup.status).toBe(200);
    expect(panel.store.accessOf(idOf(panel, "tamu"))).toEqual({ role: "member", spaces: [TOKO] });
  });

  /** The setup page: asks for the 2FA secret, then finishes with a code made from it. */
  async function finishSetup(
    panel: ReturnType<typeof makePanel>,
    setupCode: string,
    extra: Record<string, unknown> = {},
  ) {
    const { codeAt } = await import("../src/auth/totp.js");
    const check = await panel.send("POST", "/api/setup/check", { code: setupCode });
    const secret = String(check.body.secret ?? "");
    return panel.send("POST", "/api/setup/finish", {
      code: setupCode,
      secret,
      password: "kata-sandi-yang-panjang",
      totp: codeAt(secret, Math.floor(panel.state.now / 30_000)),
      ...extra,
    });
  }

  it("the last member leaves and the space is frozen with one code; a refused freeze keeps the member", async () => {
    const panel = makeSharedPanel();
    const id = idOf(panel, "siti");
    panel.store.removeMembership(idOf(panel, "rina"), BLOG);
    const leave = (space = BLOG) =>
      panel.send("DELETE", `/api/spaces/${space}/members/${id}`, {
        freeze: true,
        code: panel.code(),
      });
    panel.state.failures["job-start"] = "Pekerjaan lain sedang berjalan: backup-now";
    expect((await leave()).status).toBe(424);
    expect(panel.store.membershipsOf(id)).toEqual([BLOG]);
    delete panel.state.failures["job-start"];
    const { status, body } = await leave();
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, job: { type: "space-freeze" } });
    expect(panel.state.calls.at(-1)).toMatchObject({
      op: "job-start",
      type: "space-freeze",
      args: { space: BLOG, withoutBackup: false },
      spaces: "*",
    });
    expect(panel.store.membershipsOf(id)).toEqual([]);
    // Main cannot be frozen, so nobody leaves it this way.
    const admin = idOf(panel, "admin");
    const main = await panel.send("DELETE", `/api/spaces/main/members/${admin}`, {
      freeze: true,
      code: panel.code(),
    });
    expect(main.status).toBe(409);
    expect(panel.store.membershipsOf(admin)).toEqual(["main"]);
  });

  it("leaving with a freeze is refused while others remain, also with two requests at the same time", async () => {
    const panel = makeSharedPanel();
    const leave = (username: string, code = panel.code()) =>
      panel.send("DELETE", `/api/spaces/${BLOG}/members/${idOf(panel, username)}`, {
        freeze: true,
        code,
      });
    const { status, body } = await leave("siti");
    expect(status).toBe(409);
    expect(body.error).toBe("Ruang ini masih memiliki anggota lain, jadi tidak dibekukan.");
    expect(panel.ops()).not.toContain("job-start");
    expect(panel.store.membersOf(BLOG).map(({ username }) => username)).toEqual(["siti", "rina"]);
    // The code was not used up by the refusal.
    const both = await Promise.all([leave("siti"), leave("rina")]);
    expect(both.map((answer) => answer.status)).toEqual([409, 409]);
  });

  it("the last member of the main space stays", async () => {
    const panel = makeSharedPanel();
    const url = `/api/spaces/main/members/${idOf(panel, "admin")}`;
    const { status, body } = await panel.send("DELETE", url, { code: panel.code() });
    expect(status).toBe(409);
    expect(body.error).toBe("Anggota terakhir ruang utama tidak dapat dikeluarkan.");
    panel.addUser("kedua", { role: "manager", space: "main" });
    expect((await panel.send("DELETE", url, { code: panel.code() })).status).toBe(200);
    expect(panel.store.membersOf("main").map(({ username }) => username)).toEqual(["kedua"]);
  });

  it("an account that is the last member of spaces is not deleted; every one of them is named", async () => {
    const panel = makeSharedPanel();
    const remove = (username: string) =>
      panel.send("DELETE", `/api/users/${idOf(panel, username)}`, { code: panel.code() });
    panel.store.removeMembership(idOf(panel, "budi"), TOKO);
    panel.store.removeMembership(idOf(panel, "siti"), BLOG);
    const { status, body } = await remove("rina");
    expect(status).toBe(409);
    expect(body.error).toBe(
      "rina adalah anggota terakhir ruang Blog Siti dan Toko Budi. Keluarkan rina dari halaman ruangnya lebih dahulu.",
    );
    panel.store.setMembership(idOf(panel, "siti"), BLOG);
    const one = await remove("rina");
    expect(one).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("terakhir ruang Toko Budi. ") },
    });
    expect(panel.store.findUser("rina")).not.toBeNull();
    // Main has no freeze or removal to choose from; with others left there is nothing to decide.
    panel.store.setMembership(idOf(panel, "budi"), TOKO);
    panel.store.setMembership(idOf(panel, "rina"), "main");
    panel.store.removeMembership(idOf(panel, "admin"), "main");
    expect((await remove("rina")).status).toBe(200);
  });

  it("the role of an account in no space can be changed; the last manager stays one", async () => {
    const panel = makeSharedPanel();
    const id = idOf(panel, "budi");
    panel.store.removeMembership(id, TOKO);
    const change = (user: number | string, role: unknown) =>
      panel.send("PUT", `/api/users/${user}/role`, { role, code: panel.code() });
    expect((await change(id, "manager")).status).toBe(200);
    expect(panel.store.accessOf(id)).toEqual({ role: "manager", spaces: [] });
    expect(panel.audits("user-role")).toMatchObject([
      { target: "budi", detail: "pengelola server", space: null },
    ]);
    expect((await change(id, "member")).status).toBe(200);
    expect((await change(idOf(panel, "admin"), "member")).status).toBe(409);
    expect((await change(id, "owner")).status).toBe(400);
    expect((await change(999, "member")).status).toBe(404);
  });

  it("sharing takes one code: the new space, the quota of the others, and its first member", async () => {
    const panel = makeSharedPanel();
    const limits = { memoryMb: 400, diskMb: 8000 };
    const share = (extra: object) =>
      panel.send("POST", "/api/spaces", { name: "Baru", limits, ...extra, code: panel.code() });
    for (const [extra, status] of [
      [{ limitsOf: { "tidak-ada": limits } }, 404],
      [{ limitsOf: { main: { memoryMb: 0, diskMb: 1 } } }, 400],
      [{ member: "x" }, 400],
    ] as const)
      expect((await share(extra)).status).toBe(status);
    expect(panel.ops().filter((op) => op !== "space-list")).toEqual([]);

    const { status, body } = await share({
      limitsOf: { main: limits, [TOKO]: null },
      member: "tamu",
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      id: "s3baru",
      limitsProblem: null,
      member: { user: null, setup: { code: expect.any(String) } },
    });
    const changes = panel.state.calls.filter(({ op }) => op !== "space-list");
    expect(changes).toMatchObject([
      { op: "space-create", limits, spaces: "*" },
      { op: "space-limits", limits: { main: limits, [TOKO]: null }, spaces: "*" },
    ]);
    const { code } = (body.member as { setup: { code: string } }).setup;
    expect((await finishSetup(panel, code, { role: "manager" })).status).toBe(200);
    expect(panel.store.accessOf(idOf(panel, "tamu"))).toEqual({
      role: "member",
      spaces: ["s3baru"],
    });
    // Each space reads of its own quota only.
    const own = panel.audits("space-limits").filter(({ space }) => space === TOKO);
    expect(own).toMatchObject([{ target: "Toko Budi", detail: "tanpa batas" }]);
    expect(panel.audits("user-add")[0]).toMatchObject({ target: "tamu", space: "s3baru" });
  });

  it("a setup code grants the role and space stored with it, not what the request says", async () => {
    const panel = makeSharedPanel();
    const add = (body: Record<string, unknown>) =>
      panel.send("POST", "/api/users", { username: "tamu", ...body, code: panel.code() });
    // On a shared server the role and space must be named.
    expect((await add({})).status).toBe(400);
    expect((await add({ role: "member", space: "tidak-ada" })).status).toBe(404);
    const made = await add({ role: "member", space: BLOG });
    const setup = await finishSetup(panel, String(made.body.code), { role: "manager" });
    expect(setup.status).toBe(200);
    expect(panel.store.accessOf(idOf(panel, "tamu"))).toEqual({ role: "member", spaces: [BLOG] });

    // A code without a stored role (panel 0.5, terminal) gives nothing on a shared server.
    const old = panel.store.createSetupCode("add", "lama", "terminal");
    expect((await panel.send("POST", "/api/setup/check", { code: old.code })).status).toBe(400);
    expect(panel.store.findUser("lama")).toBeNull();
  });

  it("with one space a new account is a manager, as before", async () => {
    const panel = makePanel();
    const made = await panel.send("POST", "/api/users", { username: "tamu", code: panel.code() });
    expect((await finishSetup(panel, String(made.body.code))).status).toBe(200);
    expect(panel.store.accessOf(idOf(panel, "tamu"))).toEqual({
      role: "manager",
      spaces: ["main"],
    });
  });

  it("a reset changes neither role nor spaces", async () => {
    const panel = makeSharedPanel();
    const { code } = panel.store.createSetupCode("reset", "budi", "terminal");
    expect((await finishSetup(panel, code, { role: "manager" })).status).toBe(200);
    expect(panel.store.accessOf(idOf(panel, "budi"))).toEqual({ role: "member", spaces: [TOKO] });
  });

  it("the last manager cannot be removed or demoted, also with two requests at the same time", async () => {
    const panel = makeSharedPanel();
    const { store } = panel;
    const demote = (username: string, by: string) =>
      panel.send(
        "POST",
        "/api/spaces/main/members",
        { username, role: "member", code: panel.code(by) },
        by === "admin" ? panel.token : panel.signIn(by),
      );
    expect((await demote("admin", "admin")).status).toBe(409);
    expect(store.setRole(idOf(panel, "admin"), "member")).toBe(false);
    expect(store.countManagers()).toBe(1);
    panel.addUser("kedua", { role: "manager", space: "main" });
    const code = panel.store.createSetupCode("add", "titipan", "panel", {
      role: "manager",
      space: "main",
    });
    // Each demotes the other at the same time: exactly one succeeds.
    const statuses = (await Promise.all([demote("kedua", "admin"), demote("admin", "kedua")])).map(
      ({ status }) => status,
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(store.countManagers()).toBe(1);
    // Whoever was demoted may have kept a code for a new manager.
    expect(store.findSetupCode(code.code)).toBeNull();
  });

  it("two managers who remove each other at the same time leave one", async () => {
    const panel = makeSharedPanel();
    panel.addUser("kedua", { role: "manager", space: "main" });
    const second = panel.signIn("kedua");
    const remove = (target: string, by: string, session: string) =>
      panel.send("DELETE", `/api/users/${idOf(panel, target)}`, { code: panel.code(by) }, session);
    await Promise.all([remove("kedua", "admin", panel.token), remove("admin", "kedua", second)]);
    expect(panel.store.countManagers()).toBe(1);
  });

  it("resetting someone else's account is audited in each of their spaces", async () => {
    const panel = makeSharedPanel();
    const url = `/api/users/${idOf(panel, "rina")}/reset`;
    expect((await panel.send("POST", url, { code: panel.code() })).status).toBe(200);
    expect(
      panel
        .audits("user-reset")
        .map(({ space }) => space)
        .sort(),
    ).toEqual([TOKO, BLOG].sort());
    for (const session of [panel.budi, panel.siti])
      expect((await panel.send("GET", "/api/audit", {}, session)).body).toMatchObject([
        { action: "user-reset", target: "rina", username: "admin" },
      ]);
  });

  it("old audit rows without a space are visible to managers only", async () => {
    const panel = makeSharedPanel();
    panel.addUser("tono", { role: "member", space: "main" });
    panel.store.audit({
      username: "admin",
      cfEmail: null,
      ip: null,
      action: "lama",
      target: null,
      ok: true,
      detail: null,
      space: null,
    });
    const read = async (session?: string) =>
      (await panel.send("GET", "/api/audit", {}, session)).body as unknown as { action: string }[];
    expect((await read()).map(({ action }) => action)).toContain("lama");
    expect(await read(panel.signIn("tono"))).toEqual([]);
    expect(await read(panel.budi)).toEqual([]);
  });
});

describe("setup code in the terminal", () => {
  const grantOf = (store: ReturnType<typeof openStore>, stdout: string) =>
    store.grantOf(store.findSetupCode(JSON.parse(stdout).code)?.id ?? 0);

  it("one space: `add` makes a manager; a shared server asks for the role and an existing space", () => {
    const alone = openStore(":memory:");
    const plain = setupCodeCommand(["add", "tamu"], alone);
    expect(grantOf(alone, plain.stdout)).toEqual({ role: "manager", space: "main" });
    alone.close();

    const { store } = makeSharedPanel();
    const refused = setupCodeCommand(["add", "tamu"], store);
    expect(refused).toMatchObject({ status: 1, stderr: expect.stringContaining("panel") });
    expect(refused.stderr).toContain("sudo shiplite panel-user add tamu manager | member <ruang>");
    expect(setupCodeCommand(["add", "tamu", "member", "tidak-ada"], store).status).toBe(1);
    expect(setupCodeCommand(["add", "tamu", "member"], store).status).toBe(2);
    expect(setupCodeCommand(["add", "tamu", "manager", TOKO], store).status).toBe(2);
    const member = setupCodeCommand(["add", "tamu", "member", TOKO], store);
    expect(grantOf(store, member.stdout)).toEqual({ role: "member", space: TOKO });
    const manager = setupCodeCommand(["add", "wakil", "manager"], store);
    expect(grantOf(store, manager.stdout)).toEqual({ role: "manager", space: "main" });
  });
});

describe("moving an app", () => {
  const move = (
    panel: ReturnType<typeof makeSharedPanel>,
    session: string,
    by: string,
    to: string,
  ) => panel.send("POST", "/api/apps/kedai/move", { to, code: panel.code(by) }, session);

  it("someone in both spaces moves it; each space reads of its own part only", async () => {
    const panel = makeSharedPanel();
    expect((await move(panel, panel.rina, "rina", BLOG)).status).toBe(200);
    expect(panel.state.calls.at(-1)).toMatchObject({
      op: "job-start",
      type: "app-move",
      name: "kedai",
      args: { to: BLOG },
    });
    expect([...(panel.state.calls.at(-1)?.spaces ?? [])].sort()).toEqual([TOKO, BLOG].sort());
    for (const session of [panel.budi, panel.siti]) {
      const { body } = await panel.send("GET", "/api/audit", {}, session);
      expect(body).toMatchObject([{ action: "app-move", target: "kedai" }]);
    }
    const toko = JSON.stringify((await panel.send("GET", "/api/audit", {}, panel.budi)).body);
    expect(toko).not.toContain(BLOG);
  });

  it("a target outside the own spaces is refused like one that does not exist", async () => {
    const panel = makeSharedPanel();
    const foreign = await move(panel, panel.budi, "budi", BLOG);
    expect(foreign).toEqual({ status: 404, body: { error: "Ruang tidak ditemukan." } });
    expect(await move(panel, panel.budi, "budi", "tidak-ada")).toEqual(foreign);
    expect(panel.ops()).not.toContain("job-start");
  });

  const plan = (panel: ReturnType<typeof makeSharedPanel>, session: string, to: string) =>
    panel.send("GET", `/api/apps/kedai/move-plan?to=${to}`, {}, session);

  it("the plan is for whoever may move the app, without a code or audit", async () => {
    const panel = makeSharedPanel();
    const answer = {
      repo: "unlinked",
      domains: [{ domain: "kedai.example.com", mode: "manual" }],
      backups: "kept-at-old",
      diskOk: true,
      deployed: true,
      notes: ["Catatan"],
    };
    const rules = panel.state.answers["space-move-plan"] as (request: AgentRequest) => unknown;
    panel.state.answers["space-move-plan"] = (request: AgentRequest) => {
      rules(request);
      return { ...answer, from: TOKO };
    };
    expect(await plan(panel, panel.rina, BLOG)).toEqual({ status: 200, body: answer });
    const asked = panel.state.calls.at(-1);
    expect(asked).toMatchObject({ op: "space-move-plan", name: "kedai", to: BLOG, actor: "rina" });
    expect([...(asked?.spaces ?? [])].sort()).toEqual([TOKO, BLOG].sort());
    expect(panel.audits()).toEqual([]);

    panel.state.calls.length = 0;
    const noSpace = { status: 404, body: { error: "Ruang tidak ditemukan." } };
    for (const to of [BLOG, "tidak-ada"])
      expect(await plan(panel, panel.budi, to)).toEqual(noSpace);
    expect((await panel.send("GET", "/api/apps/kedai/move-plan", {}, panel.rina)).status).toBe(400);
    // Not even that the app exists.
    expect((await plan(panel, panel.siti, BLOG)).body).toEqual({
      error: "Aplikasi tidak ditemukan.",
    });
    expect((await plan(panel, panel.token, "main")).status).toBe(409);
    expect(panel.ops()).not.toContain("space-move-plan");
    const toko = panel.spaces.find(({ id }) => id === TOKO);
    if (toko) toko.frozen = true;
    expect(await plan(panel, panel.token, "main")).toEqual({ status: 200, body: answer });
    expect(panel.state.calls.at(-1)).toMatchObject({ op: "space-move-plan", spaces: "*" });
  });

  it("an interrupted move is finished by asking for it again; otherwise the engine says that the app is there", async () => {
    const panel = makeSharedPanel();
    const there = { status: 424, body: { error: "aplikasi sudah berada di ruang itu" } };
    expect(await move(panel, panel.rina, "rina", TOKO)).toEqual(there);
    expect(await plan(panel, panel.rina, TOKO)).toEqual(there);

    // From BLOG to TOKO, interrupted: the app is in TOKO already.
    panel.unfinished.set("kedai", BLOG);
    expect((await plan(panel, panel.rina, TOKO)).status).toBe(200);
    expect((await move(panel, panel.rina, "rina", TOKO)).status).toBe(200);
    // One entry: both sides are the same space here.
    expect(panel.audits("app-move").filter(({ ok }) => ok)).toMatchObject([{ space: TOKO }]);
    // Who is in one of the two spaces only does not learn where it came from.
    const { status, body } = await move(panel, panel.budi, "budi", TOKO);
    expect([status, JSON.stringify(body).includes(BLOG)]).toEqual([404, false]);

    // A manager finishes what they began while emptying a frozen space, also as a member of the target.
    for (const member of [false, true]) {
      if (member) panel.store.setMembership(idOf(panel, "admin"), TOKO);
      const blog = panel.spaces.find(({ id }) => id === BLOG);
      if (blog) blog.frozen = false;
      expect((await move(panel, panel.token, "admin", TOKO)).status).toBe(424);
      if (blog) blog.frozen = true;
      expect((await plan(panel, panel.token, TOKO)).status).toBe(200);
      expect((await move(panel, panel.token, "admin", TOKO)).status).toBe(200);
      expect(panel.state.calls.at(-1)).toMatchObject({ type: "app-move", spaces: "*" });
    }
  });

  it("someone in both spaces follows their own move; others do not see it", async () => {
    const panel = makeSharedPanel();
    const { state, jobs } = panel;
    const id = "20261222100000-00000a";
    const job = jobView({ id, type: "app-move", target: "kedai", space: null });
    jobs.push(job);
    // As the engine: a move is shown to who is in both spaces, and to the server.
    const isMove = ({ spaces }: AgentRequest) =>
      spaces === "*" || [TOKO, BLOG].every((space) => spaces?.includes(space));
    const known = { ...state.answers } as Record<string, (request: AgentRequest) => unknown>;
    state.answers["job-list"] = (request: AgentRequest) => [
      ...((known["job-list"]?.(request) ?? []) as object[]).filter((entry) => entry !== job),
      ...(isMove(request) ? [job] : []),
    ];
    for (const op of ["job-get", "job-stop"])
      state.answers[op] = (request: AgentRequest) => {
        if (request.id !== id || !isMove(request)) return known[op]?.(request);
        return op === "job-get" ? { job, text: "isi-log", offset: 7, truncated: false } : job;
      };
    const listed = async (session: string, space: string) => {
      const { body } = await panel.send("GET", "/api/jobs", {}, session, space);
      return (body as unknown as { id: string }[]).filter((entry) => entry.id === id).length;
    };
    const follow = async (session: string) =>
      (await panel.send("GET", `/api/jobs/${id}`, {}, session)).status;

    expect([await listed(panel.rina, TOKO), await listed(panel.rina, BLOG)]).toEqual([1, 1]);
    expect(await follow(panel.rina)).toBe(200);
    expect([await listed(panel.budi, TOKO), await listed(panel.siti, BLOG)]).toEqual([0, 0]);
    expect([await follow(panel.budi), await follow(panel.siti)]).toEqual([404, 404]);
    // The other jobs of the list are still those of the active space only.
    const { body } = await panel.send("GET", "/api/jobs", {}, panel.rina, TOKO);
    expect(JSON.stringify(body)).not.toContain(BLOG);
    // A manager in both spaces reads it in both answers of the agent, and sees it once.
    for (const space of [TOKO, BLOG]) panel.store.setMembership(idOf(panel, "admin"), space);
    state.now += 5_000;
    expect(await listed(panel.token, TOKO)).toBe(1);
    // Stopping it is an activity of the space the app is in.
    expect((await panel.send("POST", `/api/jobs/${id}/stop`, {}, panel.rina)).status).toBe(200);
    expect(panel.audits("job-stop")[0]).toMatchObject({ ok: true, space: TOKO });
    // An agent that is wrong: a move of an app elsewhere, or another job of the server.
    state.now += 5_000;
    state.answers["job-list"] = [
      { ...job, target: "portal" },
      { ...job, type: "space-freeze", target: "kedai" },
    ];
    expect(await listed(panel.rina, TOKO)).toBe(0);
  });

  it("a manager from outside may only empty a frozen space", async () => {
    const panel = makeSharedPanel();
    expect((await move(panel, panel.token, "admin", "main")).status).toBe(409);
    expect(panel.ops()).not.toContain("job-start");
    const toko = panel.spaces.find(({ id }) => id === TOKO);
    if (toko) toko.frozen = true;
    expect((await move(panel, panel.token, "admin", "main")).status).toBe(200);
    expect(panel.state.calls.at(-1)).toMatchObject({ type: "app-move", spaces: "*" });
  });
});

describe("what the panel learns from the monitor", () => {
  it("asks for every space, and remembers apps and spaces; a bad answer changes nothing", async () => {
    const store = openStore(":memory:");
    const answers: Record<string, unknown> = {
      list: [{ name: "kedai", space: TOKO, domains: ["kedai.example.com"] }],
      "space-list": [
        { id: "main", name: "Utama", createdAt: "a", frozen: false, limits: null, apps: [] },
        { id: TOKO, name: "Toko Budi", createdAt: "a", frozen: true, limits: null, apps: [] },
      ],
    };
    const calls: AgentRequest[] = [];
    const agent = createMonitorAgent(
      {
        async call<T>(request: AgentRequest): Promise<T> {
          calls.push(request);
          if (answers[request.op] instanceof Error) throw answers[request.op];
          return answers[request.op] as T;
        },
      },
      store,
    );
    expect(await agent.call({ op: "list", actor: "monitor" })).toBe(answers.list);
    expect(calls[0]).toEqual({ op: "list", actor: "monitor", spaces: "*" });
    expect(store.ownerOf("kedai")).toBe(TOKO);
    expect(store.holdersOf("kedai.example.com")).toMatchObject([{ space: TOKO }]);
    await vi.waitFor(() =>
      expect(store.listSpaces()).toContainEqual({ id: TOKO, name: "Toko Budi", frozen: true }),
    );
    answers["space-list"] = new AgentError("operasi tidak dikenal");
    answers.list = "rusak";
    expect(await agent.call({ op: "list" })).toBe("rusak");
    expect(store.ownerOf("kedai")).toBe(TOKO);
    store.close();
  });
});
