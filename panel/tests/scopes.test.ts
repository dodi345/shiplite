import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AgentRequest } from "../src/agent.js";
import { type Scope, scopesOf } from "../src/http/scopes.js";
import { BLOG, BLOG_WORDS, jobView, makePanel, makeSharedPanel, TOKO } from "./panel.js";

type Shared = ReturnType<typeof makeSharedPanel>;

const FILE_KEY = randomBytes(32).toString("base64url");
const BACKUP = "apps/kedai/2026-12-20T20-00-03Z.tar.gz.spb";
const STORAGE = {
  endpoint: "https://s3.example.com",
  bucket: "cadangan",
  accessKeyId: "AKIDCONTOH00000001",
  secretAccessKey: "SECRETaccessRAHASIA0001",
};

const CONNECTION = {
  engine: "postgres",
  host: "db.example.com",
  port: 5432,
  database: "toko",
  user: "toko",
  password: "sandi-rahasia",
  tls: "verify",
  ca: null,
  options: "",
};
const VARIABLES = [{ name: "DATABASE_URL", part: "url" }];
const DB = "/api/databases/dtoko0001";
const DB_BACKUP = "databases/dtoko0001/2026-12-20T20-00-03Z.tar.gz.spb";

type Row = {
  scope: Scope;
  /** The request, about the space TOKO and its app "kedai". */
  path?: string | ((panel: Shared) => string);
  body?: Record<string, unknown> | ((panel: Shared) => Record<string, unknown>);
  /** Takes a file instead of JSON. */
  file?: true;
  /** Status for whoever may call it, if not 200. */
  ok?: number;
  /** Status for a manager who is not a member, if it differs from the scope. */
  manager?: number;
  /** Status for a manager who is in no space at all and names none, if it differs from the scope. */
  homeless?: number;
};

/** The access matrix: one row for every API route. */
const MATRIX: Record<string, Row> = {
  "GET /api/health": { scope: "public" },
  "GET /api/setup/status": { scope: "public" },
  "POST /api/setup/check": { scope: "public", body: { code: "x" }, ok: 400 },
  "POST /api/setup/finish": { scope: "public", body: { code: "x" }, ok: 400 },
  "POST /api/login": { scope: "public", ok: 401 },
  "POST /api/logout": { scope: "public" },

  "GET /api/session": { scope: "self" },
  "GET /api/runtimes": { scope: "self" },
  // Without a `state` that this session started: refused for everyone.
  "POST /api/github/finish": { scope: "self", body: { code: "a", state: "b" }, ok: 400 },

  "GET /api/overview": { scope: "space" },
  "GET /api/alerts": { scope: "space" },
  // Without any space a manager still follows the jobs of the server.
  "GET /api/jobs": { scope: "space", homeless: 200 },
  "GET /api/audit": { scope: "space" },
  "GET /api/usage": { scope: "space" },
  "GET /api/dns": { scope: "space" },
  "GET /api/dns/origin": { scope: "space" },
  "POST /api/dns/origin": { scope: "space", body: { confirm: "PINDAH", force: false } },
  "POST /api/dns/setup": { scope: "space", body: { token: "token-cloudflare" } },
  "POST /api/dns/sync": { scope: "space", body: { app: "kedai" } },
  "PUT /api/domains/:domain/mode": {
    scope: "space",
    path: "/api/domains/kedai.example.com/mode",
    body: { mode: "manual" },
  },
  "PUT /api/domains/modes": {
    scope: "space",
    body: { modes: [{ domain: "kedai.example.com", mode: "manual" }] },
  },
  "POST /api/domains/:domain/check": {
    scope: "space",
    path: "/api/domains/kedai.example.com/check",
  },
  "GET /api/backup": { scope: "space" },
  "POST /api/backup/now": { scope: "space", body: { app: "kedai" } },
  "PUT /api/backup/storage": {
    scope: "space",
    body: { storage: STORAGE, publicKey: `spb-pub-${"A".repeat(43)}` },
  },
  "POST /api/manifest/check": { scope: "space", body: { manifest: {} } },
  "POST /api/apps": { scope: "space", body: { name: "baru" } },
  "GET /api/notifications/space": { scope: "space" },
  "PUT /api/notifications/space": {
    scope: "space",
    body: { values: { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x" } },
  },
  "POST /api/notifications/space/test": {
    scope: "space",
    body: {
      channel: "discord",
      values: { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x" },
    },
  },
  "GET /api/connections": { scope: "space" },
  "PUT /api/connections/steps": { scope: "space", body: { closed: true } },
  "POST /api/connections/:kind/test": {
    scope: "space",
    path: "/api/connections/cloudflare/test",
  },
  "DELETE /api/connections/:kind": { scope: "space", path: "/api/connections/cloudflare" },
  "POST /api/github/start": { scope: "space" },
  "GET /api/github": { scope: "space" },
  "GET /api/github/repos": { scope: "space" },
  "GET /api/github/repos/:id": { scope: "space", path: "/api/github/repos/42" },

  "POST /api/unlock": { scope: "app", body: { app: "kedai" } },
  "GET /api/apps/:name": { scope: "app" },
  "GET /api/apps/:name/logs": { scope: "app" },
  "GET /api/apps/:name/certificates": { scope: "app" },
  "GET /api/apps/:name/build": { scope: "app" },
  "POST /api/apps/:name/restart": { scope: "app" },
  "POST /api/apps/:name/rollback": { scope: "app", body: { confirm: "kedai" } },
  "POST /api/apps/:name/remove": { scope: "app", body: { confirm: "kedai", purge: false } },
  "POST /api/apps/:name/key": { scope: "app" },
  "POST /api/apps/:name/exec": { scope: "app", body: { command: "ls" } },
  "GET /api/apps/:name/env": { scope: "app" },
  "PUT /api/apps/:name/env": { scope: "app", body: { values: { KUNCI: "nilai" } } },
  "DELETE /api/apps/:name/env/:key": { scope: "app", path: "/api/apps/kedai/env/KUNCI" },
  "GET /api/apps/:name/github": { scope: "app" },
  "POST /api/apps/:name/github": { scope: "app", body: { repo: 42, manifest: {} } },
  // To where it already is: refused by the engine, for whoever gets past the scope. More in spaces.test.ts.
  "POST /api/apps/:name/move": { scope: "app", body: { to: TOKO }, ok: 424, manager: 424 },
  "GET /api/apps/:name/move-plan": {
    scope: "app",
    path: `/api/apps/kedai/move-plan?to=${TOKO}`,
    ok: 424,
    manager: 424,
  },
  "GET /api/metrics/apps/:name": { scope: "app", path: "/api/metrics/apps/kedai?range=24h" },
  "GET /api/backup/:name": { scope: "app" },
  "GET /api/backup/:name/header": {
    scope: "app",
    path: `/api/backup/kedai/header?key=${encodeURIComponent(BACKUP)}`,
  },
  "POST /api/backup/:name/verify": { scope: "app", body: { key: BACKUP, fileKey: FILE_KEY } },
  "POST /api/backup/:name/restore": {
    scope: "app",
    body: { key: BACKUP, fileKey: FILE_KEY, withEnv: false, confirm: "kedai" },
  },
  "GET /api/jobs/:id": { scope: "app", path: ({ jobIds }) => `/api/jobs/${jobIds.toko}` },
  "POST /api/jobs/:id/stop": {
    scope: "app",
    path: ({ jobIds }) => `/api/jobs/${jobIds.toko}/stop`,
  },

  "GET /api/databases": { scope: "space" },
  "GET /api/databases/overview": { scope: "manager" },
  "GET /api/databases/name": {
    scope: "space",
    path: "/api/databases/name?engine=postgres&name=toko",
  },
  "POST /api/databases": {
    scope: "space",
    body: { engine: "postgres", name: "baru", app: "kedai", variables: VARIABLES },
  },
  "POST /api/databases/connect": {
    scope: "space",
    body: { name: "lama", connection: CONNECTION, backup: false },
  },
  "POST /api/databases/test": { scope: "space", body: { connection: CONNECTION } },
  "GET /api/databases/tools": { scope: "space" },
  "POST /api/databases/tools": { scope: "space", body: { tool: "mariadb-client" } },
  "POST /api/databases/tools/newer": { scope: "manager", body: { version: 18 } },
  "POST /api/databases/services/:engine/install": {
    scope: "manager",
    path: "/api/databases/services/postgres/install",
    body: { consent: false },
  },
  "POST /api/databases/services/:engine/uninstall": {
    scope: "manager",
    path: "/api/databases/services/postgres/uninstall",
  },
  "GET /api/databases/:id": { scope: "space", path: DB },
  "PATCH /api/databases/:id": { scope: "space", path: DB, body: { name: "lain" } },
  "POST /api/databases/:id/test": { scope: "space", path: `${DB}/test` },
  "POST /api/databases/:id/links": {
    scope: "space",
    path: `${DB}/links`,
    body: { app: "kedai", variables: VARIABLES },
  },
  "DELETE /api/databases/:id/links/:app": {
    scope: "space",
    path: `${DB}/links/kedai`,
    body: { keepValues: true },
  },
  "POST /api/databases/:id/reveal": { scope: "space", path: `${DB}/reveal` },
  "POST /api/databases/:id/limit": { scope: "manager", path: `${DB}/limit`, body: { limit: 10 } },
  "POST /api/databases/:id/forget": { scope: "space", path: `${DB}/forget` },
  "POST /api/databases/:id/remove": {
    scope: "space",
    path: `${DB}/remove`,
    body: { name: "toko", withoutBackup: true },
  },
  "GET /api/databases/:id/backups": { scope: "space", path: `${DB}/backups` },
  "GET /api/databases/:id/backups/header": {
    scope: "space",
    path: `${DB}/backups/header?key=${encodeURIComponent(DB_BACKUP)}`,
  },
  "POST /api/databases/:id/backups": { scope: "space", path: `${DB}/backups` },
  "POST /api/databases/:id/backups/verify": {
    scope: "space",
    path: `${DB}/backups/verify`,
    body: { key: DB_BACKUP, fileKey: FILE_KEY },
  },
  "POST /api/databases/:id/backups/restore": {
    scope: "space",
    path: `${DB}/backups/restore`,
    body: { key: DB_BACKUP, fileKey: FILE_KEY },
  },
  "POST /api/databases/:id/previous": {
    scope: "space",
    path: `${DB}/previous`,
    body: { database: "toko_0" },
  },
  "POST /api/databases/:id/password": { scope: "space", path: `${DB}/password` },
  "POST /api/databases/:id/import": {
    scope: "space",
    path: `${DB}/import`,
    body: { connection: CONNECTION },
  },
  "POST /api/databases/:id/import/upload": {
    scope: "space",
    path: `${DB}/import/upload`,
    file: true,
  },
  "GET /api/metrics/server": { scope: "manager", path: "/api/metrics/server?range=24h" },
  "POST /api/alerts/test": { scope: "manager", ok: 400 },
  "GET /api/doors": { scope: "manager" },
  "GET /api/doors/check": { scope: "manager", path: "/api/doors/check?domain=panel.example.com" },
  "POST /api/doors/domain": {
    scope: "manager",
    body: { domain: "panel.example.com", confirmSsh: true },
  },
  "POST /api/doors/access": {
    scope: "manager",
    body: { teamDomain: "tim", aud: "a".repeat(64) },
    ok: 409,
  },
  "DELETE /api/doors/access": { scope: "manager" },
  "POST /api/doors/ip": { scope: "manager", body: { open: true } },
  "POST /api/doors/tunnel": { scope: "manager", body: { open: true } },
  "GET /api/checks": { scope: "manager" },
  "GET /api/version": { scope: "manager" },
  "POST /api/runtimes": {
    scope: "manager",
    body: { action: "add", lang: "node", version: "22" },
  },
  "GET /api/users": { scope: "manager" },
  "POST /api/users": {
    scope: "manager",
    body: { username: "tamu", role: "member", space: TOKO },
  },
  "POST /api/users/:id/reset": { scope: "manager", path: "/api/users/2/reset" },
  "DELETE /api/users/:id": { scope: "manager", path: "/api/users/2" },
  "PUT /api/users/:id/role": {
    scope: "manager",
    path: "/api/users/2/role",
    body: { role: "member" },
  },
  "GET /api/notifications": { scope: "manager" },
  "PUT /api/notifications": {
    scope: "manager",
    body: { values: { ALERT_TIMEZONE: "Asia/Jayapura" } },
    ok: 202,
  },
  "POST /api/notifications/test": { scope: "manager", body: { channel: "telegram" }, ok: 400 },
  "GET /api/spaces": { scope: "manager" },
  "POST /api/spaces": { scope: "manager", body: { name: "Baru" } },
  "PATCH /api/spaces/:id": {
    scope: "manager",
    path: `/api/spaces/${TOKO}`,
    body: { name: "Lain" },
  },
  "PUT /api/spaces/limits": {
    scope: "manager",
    body: { limits: { [TOKO]: { memoryMb: 512, diskMb: 2048 } } },
  },
  "POST /api/spaces/:id/members": {
    scope: "manager",
    path: `/api/spaces/${TOKO}/members`,
    body: { username: "siti" },
  },
  "DELETE /api/spaces/:id/members/:userId": {
    scope: "manager",
    path: `/api/spaces/${TOKO}/members/2`,
  },
  "POST /api/spaces/:id/domains": {
    scope: "manager",
    path: `/api/spaces/${TOKO}/domains`,
    body: { domain: "blog.example.com" },
  },
  "DELETE /api/spaces/:id/domains/:domain": {
    scope: "manager",
    path: `/api/spaces/${TOKO}/domains/blog.example.com`,
  },
  "POST /api/spaces/:id/freeze": { scope: "manager", path: `/api/spaces/${TOKO}/freeze` },
  "POST /api/spaces/:id/unfreeze": { scope: "manager", path: `/api/spaces/${TOKO}/unfreeze` },
  "POST /api/spaces/:id/remove": {
    scope: "manager",
    path: `/api/spaces/${TOKO}/remove`,
    body: { confirm: "Toko Budi" },
  },
};

const WHO = ["manager", "member", "outsider", "homeless", "nobody"] as const;
type Who = (typeof WHO)[number];

/** `manager` is not a member of TOKO; `member` is; `outsider` is of BLOG; `homeless` is a manager without any space. */
function expected({ scope, ok = 200, manager, homeless = manager }: Row, who: Who): number {
  if (who === "manager" && manager !== undefined) return manager;
  if (who === "homeless" && homeless !== undefined) return homeless;
  if (scope === "public") return ok;
  if (who === "nobody") return 401;
  if (scope === "self") return ok;
  if (scope === "manager") return who === "manager" || who === "homeless" ? ok : 403;
  return who === "member" ? ok : 404;
}

const USERNAMES = {
  manager: "admin",
  member: "budi",
  outsider: "siti",
  homeless: "wati",
  nobody: "admin",
} as const;

/** A manager who has left every space. */
function addHomeless(panel: Shared): string {
  panel.addUser("wati", { role: "manager", space: BLOG });
  panel.store.removeMembership(panel.store.findUser("wati")?.id ?? 0, BLOG);
  return panel.signIn("wati");
}

/** One request of the matrix, with everything it needs: opened app, 2FA code and X-Space. */
async function call(panel: Shared, id: string, who: Who) {
  const row = MATRIX[id] as Row;
  const [method, route] = id.split(" ") as [string, string];
  const pick = <T>(value: T | ((panel: Shared) => T)) =>
    typeof value === "function" ? (value as (panel: Shared) => T)(panel) : value;
  const path = pick(row.path) ?? route.replace(":name", "kedai");
  const session = {
    manager: panel.token,
    member: panel.budi,
    outsider: panel.siti,
    homeless: who === "homeless" ? addHomeless(panel) : "",
    nobody: "tidak-ada",
  }[who];
  // Unlocked, so that only ownership can refuse.
  if (who !== "nobody") panel.store.unlock(session, "kedai");
  const code = panel.code(USERNAMES[who]);
  panel.state.calls.length = 0;
  const space = row.scope === "space" && who !== "homeless" ? TOKO : undefined;
  if (row.file) return panel.sendFile(path, "isi", session, space);
  return panel.send(method, path, { code, ...pick(row.body) }, session, space);
}

describe("scopes", () => {
  it("every /api route has a scope, and the access matrix has a row for it", () => {
    const { app } = makeSharedPanel();
    const routes = app.routes
      .filter(({ method, path }) => path.startsWith("/api") && method !== "ALL")
      .map(({ method, path }) => `${method} ${path}`);
    expect([...new Set(routes)].sort()).toEqual(Object.keys(MATRIX).sort());
    expect(Object.fromEntries(scopesOf(app))).toEqual(
      Object.fromEntries(Object.entries(MATRIX).map(([id, { scope }]) => [id, scope])),
    );
  });

  describe("matrix: manager, member of the space, member of another space, manager without a space, no session", () => {
    it.each(Object.keys(MATRIX))("%s", async (id) => {
      const row = MATRIX[id] as Row;
      for (const who of WHO) {
        const panel = makeSharedPanel();
        const { status, body } = await call(panel, id, who);
        expect({ who, status, error: body.error }).toMatchObject({
          who,
          status: expected(row, who),
        });
        if (status !== 404 && status !== 403) continue;
        // Refused before anything was asked for or changed, and without saying that it exists.
        expect(JSON.stringify(body)).not.toMatch(/kedai|Toko|s1toko/);
        for (const { op, spaces } of panel.state.calls) {
          expect(["list", "job-get", "job-stop"]).toContain(op);
          // A manager asks as the server only what kind of job it is.
          const asServer =
            (who === "manager" || who === "homeless") && op === "job-get" && spaces === "*";
          expect(asServer || !(spaces === "*" || spaces?.includes(TOKO))).toBe(true);
        }
      }
    });
  });

  it("an app of another space is answered exactly like one that does not exist", async () => {
    const panel = makeSharedPanel();
    for (const [method, path, body] of [
      ["GET", "/api/apps/NAME"],
      ["GET", "/api/apps/NAME/logs"],
      ["GET", "/api/apps/NAME/build"],
      ["GET", "/api/apps/NAME/env"],
      ["GET", "/api/backup/NAME"],
      ["GET", "/api/metrics/apps/NAME?range=24h"],
      ["POST", "/api/unlock", { app: "NAME" }],
      ["POST", "/api/apps/NAME/restart"],
    ] as const) {
      const ask = (name: string) => {
        const text = JSON.stringify(body ?? {}).replace("NAME", name);
        return panel.send(method, path.replace("NAME", name), JSON.parse(text), panel.siti);
      };
      const foreign = await ask("kedai");
      expect(foreign).toEqual({ status: 404, body: { error: "Aplikasi tidak ditemukan." } });
      expect(await ask("tidak-ada")).toEqual(foreign);
    }
  });

  it("a manager who is not a member gets 404 for variables, logs, commands and backups of that space", async () => {
    const panel = makeSharedPanel();
    for (const [method, path, body] of [
      ["GET", "/api/apps/kedai/env"],
      ["PUT", "/api/apps/kedai/env", { values: { A: "b" } }],
      ["GET", "/api/apps/kedai/logs"],
      ["POST", "/api/apps/kedai/exec", { command: "ls" }],
      ["GET", "/api/backup/kedai"],
      ["GET", `/api/jobs/${panel.jobIds.toko}`],
      ["GET", `/api/jobs/${panel.jobIds.exec}`],
    ] as const)
      expect((await panel.send(method, path, body)).status).toBe(404);
    // Also if the agent were wrong and showed a job of a space for "*".
    const honest = panel.state.answers["job-get"];
    panel.state.answers["job-get"] = () => ({ job: panel.jobs[0], text: "isi-log", offset: 7 });
    expect((await panel.send("GET", `/api/jobs/${panel.jobIds.toko}`)).status).toBe(404);
    panel.state.answers["job-get"] = honest;
    panel.state.now += 5_000;
    // Their own apps, and the jobs of the server, also those about a space they are not in.
    expect((await panel.send("GET", "/api/apps/portal/logs")).status).toBe(200);
    expect((await panel.send("GET", `/api/jobs/${panel.jobIds.server}`)).status).toBe(200);
    expect((await panel.send("GET", `/api/jobs/${panel.jobIds.freeze}`)).status).toBe(200);
    expect(
      (await panel.send("GET", `/api/jobs/${panel.jobIds.server}`, {}, panel.budi)).status,
    ).toBe(404);
  });

  it("without any space a manager follows the jobs of the server only; a member gets 404", async () => {
    const panel = makeSharedPanel();
    const { jobIds, state } = panel;
    const wati = addHomeless(panel);
    const list = await panel.send("GET", "/api/jobs", {}, wati);
    const ids = (list.body as unknown as { id: string }[]).map(({ id }) => id);
    expect([list.status, ids.sort()]).toEqual([200, [jobIds.server, jobIds.freeze].sort()]);
    expect((await panel.send("GET", `/api/jobs/${jobIds.server}`, {}, wati)).status).toBe(200);
    for (const id of [jobIds.toko, jobIds.exec])
      expect((await panel.send("GET", `/api/jobs/${id}`, {}, wati)).status).toBe(404);
    expect((await panel.send("POST", `/api/jobs/${jobIds.toko}/stop`, {}, wati)).status).toBe(404);
    expect((await panel.send("POST", `/api/jobs/${jobIds.server}/stop`, {}, wati)).status).toBe(
      200,
    );
    // Asked as the server every time, never for "no space".
    expect(new Set(state.calls.map(({ spaces }) => spaces))).toEqual(new Set(["*"]));
    // Also if the agent were wrong.
    state.now += 5_000;
    state.answers["job-list"] = panel.jobs;
    const wrong = await panel.send("GET", "/api/jobs", {}, wati);
    expect(wrong.body).toHaveLength(2);
    // The name of a space they are not in is refused as before.
    for (const space of [TOKO, "main", "tidak-ada"])
      expect((await panel.send("GET", "/api/jobs", {}, wati, space)).status).toBe(404);

    state.calls.length = 0;
    panel.store.removeMembership(panel.store.findUser("siti")?.id ?? 0, BLOG);
    for (const [method, path] of [
      ["GET", "/api/jobs"],
      ["GET", `/api/jobs/${jobIds.server}`],
      ["GET", `/api/jobs/${jobIds.blog}`],
      ["POST", `/api/jobs/${jobIds.blog}/stop`],
    ] as const)
      expect((await panel.send(method, path, {}, panel.siti)).status).toBe(404);
    expect(state.calls).toEqual([]);
  });

  it("without any space on a server with one space, jobs of that space stay hidden and cannot be stopped", async () => {
    const panel = makePanel();
    const own = jobView({ space: "main" });
    const server = jobView({ id: "20261222100000-000004", type: "runtime-add", space: null });
    // With one space the engine shows and stops every job, whoever asks.
    panel.state.answers["job-list"] = [own, server, jobView({ id: "20261222100000-000009" })];
    panel.state.answers["job-get"] = ({ id }: AgentRequest) => ({
      job: id === server.id ? server : own,
      text: "isi-log",
      offset: 7,
    });
    panel.store.removeMembership(panel.store.findUser("admin")?.id ?? 0, "main");
    const list = await panel.send("GET", "/api/jobs");
    expect(list).toEqual({ status: 200, body: [server] });
    expect((await panel.send("GET", `/api/jobs/${server.id}`)).status).toBe(200);
    expect((await panel.send("GET", `/api/jobs/${own.id}`)).status).toBe(404);
    expect((await panel.send("POST", `/api/jobs/${own.id}/stop`)).status).toBe(404);
    expect(panel.ops()).not.toContain("job-stop");
  });

  it("X-Space of a space the user is not in: 404; missing with one membership: that one; missing with two: 400", async () => {
    const panel = makeSharedPanel();
    const list = (session: string, space?: string) =>
      panel.send("GET", "/api/usage", {}, session, space);
    for (const space of [BLOG, "main", "tidak-ada", ""])
      expect(await list(panel.budi, space)).toEqual({
        status: 404,
        body: { error: "Ruang tidak ditemukan." },
      });
    expect((await list(panel.budi)).body.space).toBe(TOKO);
    expect(await list(panel.rina)).toEqual({
      status: 400,
      body: { error: "Pilih ruang terlebih dahulu." },
    });
    expect((await list(panel.rina, BLOG)).body.space).toBe(BLOG);
    const id = panel.store.findUser("siti")?.id ?? 0;
    panel.store.removeMembership(id, BLOG);
    expect((await list(panel.siti)).status).toBe(404);
  });

  it("two tabs with different spaces: each saves into its own, and shares no answer with the other", async () => {
    const panel = makeSharedPanel();
    panel.state.answers["github-status"] = ({ spaces }: AgentRequest) => ({
      state: "none",
      app: null,
      repos: spaces?.[0] === TOKO ? 1 : 2,
      problem: null,
    });
    for (const space of [TOKO, BLOG]) {
      const body = { token: "token-cloudflare", code: panel.code("rina") };
      expect((await panel.send("POST", "/api/dns/setup", body, panel.rina, space)).status).toBe(
        200,
      );
      expect(panel.state.calls.at(-1)).toMatchObject({ op: "dns-setup", spaces: [space] });
    }
    const [toko, blog] = await Promise.all(
      [TOKO, BLOG].map((space) => panel.send("GET", "/api/github", {}, panel.rina, space)),
    );
    expect([toko?.body.repos, blog?.body.repos]).toEqual([1, 2]);
  });

  it("overview, metrics, certificates, alerts, jobs, audit and domains contain nothing of another space", async () => {
    const panel = makeSharedPanel();
    const { state, store, jobIds } = panel;
    const { metrics } = panel;
    const at = state.now + 1_000;
    state.now = at + 1_000;
    for (const name of ["kedai", "warta"]) {
      metrics.upsertCert({
        domain: `${name}.example.com`,
        validTo: at + 9e9,
        issuer: "Uji",
        error: null,
        checkedAt: at,
      });
      metrics.openAlert(`app:${name}`, "critical", `${name} bermasalah`, null, at);
      metrics.openAlert(`cert:${name}.example.com`, "warning", `Sertifikat ${name}`, null, at);
    }
    metrics.openAlert("disk", "warning", "Disk server hampir penuh", null, at);
    for (const [target, space] of [
      ["kedai", TOKO],
      ["warta", BLOG],
      ["urusan-server", null],
    ] as const)
      store.audit({
        username: "admin",
        cfEmail: null,
        ip: null,
        action: "app-restart",
        target,
        ok: true,
        detail: null,
        space,
      });
    // The agent is wrong here: it also names an app of another space.
    const domains = [
      { domain: "kedai.example.com", app: "kedai" },
      { domain: "warta.example.com", app: "warta" },
    ];
    state.answers["dns-status"] = { zones: [{ name: "example.com", domains }], manual: domains };
    state.answers["dns-origin-plan"] = {
      moves: [{ zone: "example.com", apps: ["kedai", "warta"] }],
      notHere: ["warta"],
      missingCertificates: ["warta.example.com", "kedai.example.com"],
    };
    state.answers["backup-status"] = { apps: [{ name: "kedai" }, { name: "warta" }] };
    state.answers["job-list"] = panel.jobs;

    const pages = [
      "overview",
      "alerts",
      "jobs",
      "audit",
      "dns",
      "dns/origin",
      "backup",
      "runtimes",
    ];
    for (const page of pages) {
      const { status, body } = await panel.send("GET", `/api/${page}`, {}, panel.budi);
      expect(status).toBe(200);
      const text = JSON.stringify(body);
      if (page !== "jobs" || text !== "[]") expect(text).toContain("kedai");
      for (const word of [...BLOG_WORDS, "urusan-server", "Disk server", "portal"])
        expect(`${page}: ${text}`).not.toContain(word);
    }
    const jobs = await panel.send("GET", "/api/jobs", {}, panel.budi);
    expect(jobs.body).toMatchObject([{ id: jobIds.toko }]);
    expect((await panel.send("GET", "/api/overview", {}, panel.budi)).body).toMatchObject({
      server: null,
      cpu: null,
    });
    // Jobs of the server come from a second question, which only managers ask.
    panel.state.answers["job-list"] = ({ spaces }: AgentRequest) =>
      panel.jobs.filter((job) => {
        const { space } = job as { space?: string | null };
        return space === null ? spaces === "*" : spaces !== "*" && spaces?.includes(space ?? "");
      });
    state.now += 2_000;
    const forManager = (await panel.send("GET", "/api/jobs")).body as unknown as { id: string }[];
    expect(forManager.map(({ id }) => id).sort()).toEqual([jobIds.server, jobIds.freeze]);
    state.now += 2_000;
    panel.state.calls.length = 0;
    await panel.send("GET", "/api/jobs", {}, panel.budi);
    expect(panel.state.calls.map(({ spaces }) => spaces)).toEqual([[TOKO]]);
    // The manager, in main: matters of the server, but nothing of the other spaces.
    for (const page of ["overview", "alerts", "audit"]) {
      const text = JSON.stringify((await panel.send("GET", `/api/${page}`)).body);
      for (const word of [...BLOG_WORDS, "kedai", TOKO])
        expect(`${page}: ${text}`).not.toContain(word);
    }
    const server = await panel.send("GET", "/api/audit");
    expect(JSON.stringify(server.body)).toContain("urusan-server");
  });

  it("an app name that moves to another owner takes no history along", async () => {
    const panel = makeSharedPanel();
    const { store, state, metrics } = panel;
    const before = state.now;
    metrics.insertAppSamples([
      {
        ts: before,
        app: "kedai",
        up: true,
        status: 200,
        ms: 1,
        active: "active",
        memory: 1,
        restarts: 0,
      },
    ]);
    metrics.openAlert("app:kedai", "critical", "rahasia lama", null, before);
    store.unlock(panel.budi, "kedai");
    state.now += 60_000;
    store.syncApps("*", [{ name: "kedai", space: BLOG, domains: [] }]);
    const app = panel.apps.find(({ name }) => name === "kedai");
    if (app) app.space = BLOG;

    const alerts = await panel.send("GET", "/api/alerts", {}, panel.siti);
    expect(JSON.stringify(alerts.body)).not.toContain("rahasia lama");
    const series = await panel.send("GET", "/api/metrics/apps/kedai?range=24h", {}, panel.siti);
    expect(series).toMatchObject({ status: 200, body: { points: [] } });
    expect(store.isUnlocked(panel.budi, "kedai")).toBe(false);
    expect((await panel.send("GET", "/api/apps/kedai/env", {}, panel.budi)).status).toBe(404);
  });

  it("a shared server refuses an app whose owner the agent does not tell", async () => {
    const panel = makeSharedPanel();
    const { store } = panel;
    store.unlock(panel.budi, "kedai");
    panel.state.answers.list = [
      { name: "misterius", type: "node", port: 4300 },
      // app.json is damaged: it was of TOKO, but nobody can tell now.
      { name: "kedai", space: null, type: "node", port: 4301 },
    ];
    store.syncApps("*", panel.state.answers.list as never);
    expect(store.ownerOf("kedai")).toBeNull();
    expect((await panel.send("GET", "/api/apps/kedai", {}, panel.budi)).status).toBe(404);
    expect(store.isUnlocked(panel.budi, "kedai")).toBe(false);
    for (const session of [panel.token, panel.budi]) {
      expect((await panel.send("GET", "/api/apps/misterius", {}, session)).status).toBe(404);
      const overview = await panel.send("GET", "/api/overview", {}, session);
      expect(overview.body.apps).toEqual([]);
    }
  });

  it("removing a membership closes unlocks and running command logs at the next request", async () => {
    const panel = makeSharedPanel();
    const { store, jobIds } = panel;
    const id = store.findUser("siti")?.id ?? 0;
    store.unlock(panel.siti, "warta");
    store.rememberExecJob(panel.siti, jobIds.exec, BLOG);
    const read = async () => [
      (await panel.send("DELETE", "/api/apps/warta/env/KUNCI", {}, panel.siti)).status,
      (await panel.send("GET", `/api/jobs/${jobIds.exec}`, {}, panel.siti)).status,
    ];
    expect(await read()).toEqual([200, 200]);
    const answer = await panel.send("DELETE", `/api/spaces/${BLOG}/members/${id}`, {
      code: panel.code(),
    });
    expect(answer.status).toBe(200);
    expect(await read()).toEqual([404, 404]);
    // Added again: what was open stays closed.
    store.setMembership(id, BLOG);
    expect(await read()).toEqual([423, 423]);
  });

  it("a membership removed while a request waits for its body or the agent already counts", async () => {
    const panel = makeSharedPanel();
    const { store, state } = panel;
    const id = store.findUser("budi")?.id ?? 0;
    const known = state.answers.list as (request: AgentRequest) => unknown;
    store.syncApps("*", []);
    state.answers.list = (request: AgentRequest) => {
      const answer = known(request);
      store.removeMembership(id, TOKO);
      return answer;
    };
    const restart = await panel.send("POST", "/api/apps/kedai/restart", {}, panel.budi);
    expect(restart.status).toBe(404);
    expect(panel.ops()).not.toContain("restart");
  });

  it("a member cannot create users, change doors, runtimes, limits or the panel's variables", async () => {
    const panel = makeSharedPanel();
    for (const id of [
      "POST /api/users",
      "POST /api/doors/domain",
      "POST /api/doors/ip",
      "POST /api/doors/tunnel",
      "DELETE /api/doors/access",
      "POST /api/runtimes",
      "PUT /api/spaces/limits",
      "PUT /api/notifications",
    ])
      expect((await call(panel, id, "member")).status).toBe(403);
    // Also a member of the main space does not reach the panel app.
    panel.addUser("tono", { role: "member", space: "main" });
    const tono = panel.signIn("tono");
    expect((await panel.send("GET", "/api/apps/panel", {}, tono)).status).toBe(404);
    expect((await panel.send("GET", "/api/apps/panel/logs", {}, tono)).status).toBe(404);
    const overview = await panel.send("GET", "/api/overview", {}, tono);
    expect(overview.body.apps).toMatchObject([{ name: "portal" }]);
    expect(panel.state.calls.at(-1)).toMatchObject({ op: "list", spaces: ["main"] });
  });

  it("the panel app goes along only for a manager in main, and only where a list is asked for", async () => {
    const panel = makeSharedPanel();
    const asked = async (path: string, session?: string, space?: string) => {
      panel.state.calls.length = 0;
      await panel.send("GET", path, {}, session, space);
      return panel.state.calls.at(-1)?.spaces;
    };
    expect(await asked("/api/overview")).toEqual(["main", "panel"]);
    expect(await asked("/api/backup")).toEqual(["main"]);
    expect(await asked("/api/apps/portal/logs")).toEqual(["main", "panel"]);
    const admin = panel.store.findUser("admin")?.id ?? 0;
    panel.store.setMembership(admin, TOKO);
    expect(await asked("/api/overview", panel.token, TOKO)).toEqual([TOKO]);
    panel.store.removeMembership(admin, "main");
    expect(await asked("/api/apps/kedai/logs")).toEqual([TOKO]);
  });

  it("not-found from the agent becomes 404 without its text; other errors stay 424", async () => {
    const panel = makeSharedPanel();
    panel.apps.splice(0);
    const gone = await panel.send("GET", "/api/apps/kedai", {}, panel.budi);
    expect(gone).toEqual({ status: 404, body: { error: "Aplikasi tidak ditemukan." } });
    panel.state.failures.status = "engine sibuk";
    const failed = await panel.send("GET", "/api/apps/kedai", {}, panel.budi);
    expect(failed).toMatchObject({ status: 424, body: { error: "engine sibuk" } });
  });
});
