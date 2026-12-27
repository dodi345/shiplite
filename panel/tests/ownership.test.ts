import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentError, type AgentRequest } from "../src/agent.js";
import { codeAt } from "../src/auth/totp.js";
import { CLOSED_DOORS, type Doors } from "../src/doors.js";
import { SESSION_COOKIE } from "../src/http/context.js";
import { openStore } from "../src/store.js";
import { BLOG, jobView, makePanel, makeSharedPanel, RELEASE, TOKO } from "./panel.js";

// Who owns an app or a domain, since when, and one test for each check that hides something of another space.

type Shared = ReturnType<typeof makeSharedPanel>;
const FILE_KEY = randomBytes(32).toString("base64url");
const idOf = (panel: Shared, username: string) => panel.store.findUser(username)?.id ?? 0;

/** Sends a request whose body arrives only after `during` has run, so after the scope was checked. */
async function sendLate(
  panel: Shared,
  path: string,
  body: Record<string, unknown>,
  session: string,
  during: () => void,
) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const stream = new ReadableStream({
    async start(controller) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      during();
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const res = await panel.app.request(path, {
    method: "POST",
    headers: {
      origin: "http://localhost:4600",
      "content-type": "application/json",
      // Without it the body limit reads the whole body before the scope is checked.
      "content-length": String(bytes.length),
      cookie: `${SESSION_COOKIE}=${session}`,
    },
    body: stream,
    duplex: "half",
  } as RequestInit);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Moves the app, and its domains with it, as the monitor finds out. */
function moveApp(panel: Shared, name: string, space: string) {
  const app = panel.apps.find((entry) => entry.name === name);
  if (app) app.space = space;
  panel.store.syncApps("*", panel.apps);
}

const register = (panel: Shared, session: string, by: string, body: Record<string, unknown>) =>
  panel.send("POST", "/api/apps", { ...body, code: panel.code(by) }, session);
const setMode = (panel: Shared, session: string, by: string, domain: string) =>
  panel.send(
    "PUT",
    `/api/domains/${domain}/mode`,
    { mode: "manual", code: panel.code(by) },
    session,
  );

describe("foreign app or domain in the body, with the own X-Space", () => {
  const BACKUP = "apps/warta/2026-12-20T20-00-03Z.tar.gz.spb";
  const mode = { domain: "warta.example.com", mode: "manual" };
  it.each<[string, string, Record<string, unknown>, number]>([
    ["POST", "/api/dns/sync", { app: "warta" }, 404],
    ["POST", "/api/backup/now", { app: "warta" }, 404],
    ["PUT", "/api/domains/warta.example.com/mode", { mode: "manual" }, 404],
    ["PUT", "/api/domains/modes", { modes: [mode] }, 404],
    [
      "PUT",
      "/api/domains/modes",
      { modes: [{ domain: "kedai.example.com", mode: "manual" }, mode] },
      404,
    ],
    ["PUT", "/api/domains/modes", { app: "kedai", modes: [mode] }, 404],
    [
      "PUT",
      "/api/domains/modes",
      { app: "warta", modes: [{ domain: "baru.example.com", mode: "manual" }] },
      404,
    ],
    ["POST", "/api/domains/warta.example.com/check", {}, 404],
    ["POST", "/api/apps", { name: "baru", dns: mode }, 404],
    ["POST", "/api/apps", { name: "baru", dns: [mode] }, 404],
    ["POST", "/api/unlock", { app: "warta" }, 404],
    ["POST", "/api/apps/kedai/move", { to: BLOG }, 404],
    ["GET", `/api/backup/kedai/header?key=${encodeURIComponent(BACKUP)}`, {}, 400],
    ["POST", "/api/backup/kedai/verify", { key: BACKUP, fileKey: FILE_KEY }, 400],
    [
      "POST",
      "/api/backup/kedai/restore",
      { key: BACKUP, fileKey: FILE_KEY, withEnv: false, confirm: "kedai" },
      400,
    ],
  ])("%s %s %j", async (method, path, body, status) => {
    const panel = makeSharedPanel();
    const code = panel.code("budi");
    const res = await panel.send(method, path, { ...body, code }, panel.budi, TOKO);
    expect(res.status).toBe(status);
    // At most the question which apps there are.
    expect(panel.ops().filter((op) => op !== "list")).toEqual([]);
    // rina is in both spaces, but this request is about one of them.
    if (path.startsWith("/api/unlock") || path.includes("/apps/")) return;
    const both = await panel.send(
      method,
      path,
      { ...body, code: panel.code("rina") },
      panel.rina,
      TOKO,
    );
    expect(both.status).toBe(status);
  });
});

describe("domains", () => {
  it("alerts about a certificate stay with the space that had the domain at that time", async () => {
    const panel = makeSharedPanel();
    const { metrics, state } = panel;
    state.now += 1_000;
    metrics.openAlert("cert:kedai.example.com", "warning", "lama", null, state.now);
    metrics.resolveAlert("cert:kedai.example.com", state.now);
    state.now += 1_000;
    metrics.openAlert("cert:kedai.example.com", "warning", "masih terbuka", null, state.now);
    const read = async (session: string) => {
      const alerts = await panel.send("GET", "/api/alerts", {}, session);
      const overview = await panel.send("GET", "/api/overview", {}, session);
      return JSON.stringify([alerts.body, overview.body.openAlerts]);
    };
    expect(await read(panel.budi)).toContain("lama");
    state.now += 60_000;
    moveApp(panel, "kedai", BLOG);
    const siti = await read(panel.siti);
    expect(siti).not.toContain("lama");
    expect(siti).not.toContain("masih terbuka");

    // Also if only the domain changes hands, between apps that stay where they are.
    metrics.openAlert("cert:portal.example.com", "warning", "milik utama", null, state.now);
    state.now += 60_000;
    for (const app of panel.apps) {
      if (app.name === "portal") app.domains = [];
      if (app.name === "warta") app.domains = ["warta.example.com", "portal.example.com"];
    }
    panel.store.syncApps("*", panel.apps);
    expect(await read(panel.siti)).not.toContain("milik utama");
    metrics.resolveAlert("cert:portal.example.com", state.now);
    state.now += 1_000;
    metrics.openAlert("cert:portal.example.com", "warning", "sesudah pindah", null, state.now);
    expect(await read(panel.siti)).toContain("sesudah pindah");
  });

  it("a domain sent at registration is of that space at once, and stays so until the app is deployed", async () => {
    const panel = makeSharedPanel();
    const dns = { domain: "baru.example.com", mode: "auto" };
    expect((await register(panel, panel.budi, "budi", { name: "baru", dns })).status).toBe(200);
    const refused = { status: 404, body: { error: "Domain tidak ditemukan." } };
    expect(await setMode(panel, panel.siti, "siti", "baru.example.com")).toEqual(refused);
    const again = await register(panel, panel.siti, "siti", { name: "lain", dns });
    expect(again).toEqual(refused);

    // The agent does not list the domain yet.
    panel.store.syncApps("*", panel.apps);
    await panel.send("GET", "/api/overview", {}, panel.budi);
    expect((await setMode(panel, panel.budi, "budi", "baru.example.com")).status).toBe(200);
    expect(await setMode(panel, panel.siti, "siti", "baru.example.com")).toEqual(refused);

    // Deployed without it: nobody has it any more.
    const app = panel.apps.find(({ name }) => name === "baru");
    if (app) app.current = RELEASE;
    panel.store.syncApps("*", panel.apps);
    expect(panel.store.holdersOf("baru.example.com")).toEqual([]);
  });

  it("a domain nobody has is refused for changes; one just deployed is asked for first", async () => {
    const panel = makeSharedPanel();
    const unknown = await setMode(panel, panel.budi, "budi", "bebas.example.com");
    expect(unknown).toEqual({ status: 404, body: { error: "Domain tidak ditemukan." } });
    expect(panel.ops()).toEqual(["list"]);
    panel.state.now += 5_000;
    const kedai = panel.apps.find(({ name }) => name === "kedai");
    kedai?.domains.push("bebas.example.com");
    expect((await setMode(panel, panel.budi, "budi", "bebas.example.com")).status).toBe(200);
    // Looking is allowed for a domain that is not in use.
    const check = await panel.send("POST", "/api/domains/kosong.example.com/check", {}, panel.budi);
    expect(check.status).toBe(200);
  });

  it("with `app`, domains for the next deployment of an own app can be stored", async () => {
    const panel = makeSharedPanel();
    await register(panel, panel.budi, "budi", { name: "baru" });
    const modes = [{ domain: "ganti.example.com", mode: "manual" }];
    const send = (body: Record<string, unknown>) =>
      panel.send("PUT", "/api/domains/modes", { ...body, code: panel.code("budi") }, panel.budi);
    expect((await send({ modes })).status).toBe(404);
    expect((await send({ modes, app: "../x" })).status).toBe(400);
    expect((await send({ modes, app: "baru" })).status).toBe(200);
    expect(panel.store.holdersOf("ganti.example.com")).toMatchObject([{ space: TOKO }]);
  });

  it("with `app`, only domains whose mode the agent accepted are held", async () => {
    const panel = makeSharedPanel();
    await register(panel, panel.budi, "budi", { name: "baru" });
    const honest = panel.state.answers["domain-mode"] as (request: AgentRequest) => unknown;
    panel.state.answers["domain-mode"] = (request: AgentRequest) => {
      if (request.domain === "ditolak.example.com") throw new AgentError("domain sudah dipakai");
      return honest(request);
    };
    const modes = ["diterima", "ditolak", "sesudahnya"].map((name) => ({
      domain: `${name}.example.com`,
      mode: "manual",
    }));
    const body = { app: "baru", modes, code: panel.code("budi") };
    const res = await panel.send("PUT", "/api/domains/modes", body, panel.budi);
    expect(res.status).toBe(424);
    expect(modes.map(({ domain }) => panel.store.holdersOf(domain).length)).toEqual([1, 0, 0]);
    // So the refused one is still free for another space.
    const dns = { domain: "ditolak.example.com", mode: "manual" };
    panel.state.answers["domain-mode"] = honest;
    expect((await register(panel, panel.siti, "siti", { name: "lain", dns })).status).toBe(200);
  });

  it("what the agent lists goes before what was only named", async () => {
    const panel = makeSharedPanel();
    const dns = { domain: "rebutan.example.com", mode: "auto" };
    await register(panel, panel.budi, "budi", { name: "baru", dns });
    const warta = panel.apps.find(({ name }) => name === "warta");
    warta?.domains.push("rebutan.example.com");
    panel.store.syncApps("*", panel.apps);
    expect(panel.store.holdersOf("rebutan.example.com")).toMatchObject([{ space: BLOG }]);
  });

  it("two registrations at the same time: the domain is of the first", () => {
    const { store } = makeSharedPanel();
    store.claimApp("satu", TOKO, ["rebutan.example.com"]);
    store.claimApp("dua", BLOG, ["rebutan.example.com"]);
    expect(store.holdersOf("rebutan.example.com")).toMatchObject([{ space: TOKO }]);
  });

  it("with one space, any domain can be set without a question first, as before", async () => {
    const panel = makePanel();
    const body = { mode: "manual", code: panel.code() };
    panel.state.answers["domain-mode"] = { domain: "bebas.example.com", mode: "manual" };
    const res = await panel.send("PUT", "/api/domains/bebas.example.com/mode", body);
    expect(res.status).toBe(200);
    expect(panel.ops()).toEqual(["domain-mode"]);
  });

  it("the origin plan leaves out certificates of domains that are not known to be the own", async () => {
    const panel = makeSharedPanel();
    const missingCertificates = ["kedai.example.com", "warta.example.com", "bebas.example.com"];
    panel.state.answers["dns-origin-plan"] = { moves: [], notHere: [], missingCertificates };
    const plan = await panel.send("GET", "/api/dns/origin", {}, panel.budi);
    expect(plan.body.missingCertificates).toEqual(["kedai.example.com"]);
  });
});

describe("answers that arrive late", () => {
  /** The next `op` is answered with what was true when it was asked; `finish` lets the answer go. */
  function holdBack(panel: Pick<Shared, "state">, op: string) {
    const honest = panel.state.answers[op];
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    panel.state.answers[op] = async (request: AgentRequest) => {
      panel.state.answers[op] = honest;
      const answer = structuredClone(
        typeof honest === "function" ? honest(request) : (honest ?? {}),
      );
      await waiting;
      return answer;
    };
    return finish;
  }

  it("a list asked before a registration does not undo it", async () => {
    const panel = makeSharedPanel();
    const finish = holdBack(panel, "list");
    const early = panel.send("GET", "/api/overview", {}, panel.budi);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const dns = { domain: "baru.example.com", mode: "auto" };
    expect((await register(panel, panel.budi, "budi", { name: "baru", dns })).status).toBe(200);
    finish();
    await early;
    expect(panel.store.ownerOf("baru")).toBe(TOKO);
    expect(panel.store.isUnlocked(panel.budi, "baru")).toBe(true);
    expect(panel.store.holdersOf("baru.example.com")).toHaveLength(1);
  });

  it("the same with one space", async () => {
    const panel = makePanel();
    panel.state.answers.list = [];
    panel.state.answers["app-register"] = { name: "baru", privateKey: "kunci" };
    const finish = holdBack(panel, "list");
    const early = panel.send("GET", "/api/overview");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await panel.send("POST", "/api/apps", { name: "baru", code: panel.code() });
    finish();
    await early;
    expect(panel.store.isUnlocked(panel.token, "baru")).toBe(true);
  });

  it("an older list does not give an app back to its former space, nor bring a removed one back", () => {
    const store = openStore(":memory:");
    const old = store.ask();
    store.syncApps("*", [{ name: "kedai", space: BLOG }]);
    store.syncApps("*", [{ name: "kedai", space: BLOG }]);
    const owners = store.syncApps([TOKO], [{ name: "kedai", space: TOKO }], old);
    expect([store.ownerOf("kedai"), owners.get("kedai")]).toEqual([BLOG, BLOG]);
    const before = store.ask();
    store.syncApps("*", []);
    store.syncApps("*", [{ name: "kedai", space: BLOG }], before);
    expect(store.ownerOf("kedai")).toBeNull();
    store.close();
  });

  it("a space-list asked before a space was made does not remove it", async () => {
    const panel = makeSharedPanel();
    const finish = holdBack(panel, "space-list");
    const early = panel.send("GET", "/api/spaces");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await panel.send("POST", "/api/spaces", { name: "Baru", code: panel.code() });
    finish();
    await early;
    expect(panel.store.listSpaces().map(({ name }) => name)).toContain("Baru");
    // A later one counts again.
    panel.store.syncSpaces([{ id: "main", name: "Utama", frozen: false }]);
    expect(panel.store.listSpaces()).toHaveLength(1);
  });
});

describe("access lost while a request waits for its body", () => {
  it("a manager who is demoted meanwhile makes no account", async () => {
    const panel = makeSharedPanel();
    panel.addUser("kedua", { role: "manager", space: "main" });
    const session = panel.signIn("kedua");
    const body = {
      username: "tamu",
      role: "manager",
      space: "main",
      code: panel.code("kedua"),
    };
    const res = await sendLate(panel, "/api/users", body, session, () => {
      panel.store.setRole(idOf(panel, "kedua"), "member");
    });
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain("code");
    expect(panel.audits("user-add")).toEqual([]);
  });

  it("a member who is removed meanwhile gets no deploy key", async () => {
    const panel = makeSharedPanel();
    const res = await sendLate(
      panel,
      "/api/apps/kedai/key",
      { code: panel.code("budi") },
      panel.budi,
      () => panel.store.removeMembership(idOf(panel, "budi"), TOKO),
    );
    expect(res).toMatchObject({ status: 404, body: { error: "Aplikasi tidak ditemukan." } });
    expect(panel.ops()).toEqual([]);
  });

  it("a member who is removed from the target space meanwhile does not move an app into it", async () => {
    const panel = makeSharedPanel();
    const body = { to: BLOG, code: panel.code("rina") };
    const res = await sendLate(panel, "/api/apps/kedai/move", body, panel.rina, () => {
      panel.store.removeMembership(idOf(panel, "rina"), BLOG);
    });
    expect(res).toEqual({ status: 404, body: { error: "Ruang tidak ditemukan." } });
    expect(panel.ops()).not.toContain("job-start");
  });

  it("a manager in the frozen space only, demoted meanwhile, does not empty it", async () => {
    const panel = makeSharedPanel();
    panel.addUser("kedua", { role: "manager", space: TOKO });
    const id = idOf(panel, "kedua");
    const toko = panel.spaces.find((space) => space.id === TOKO);
    if (toko) toko.frozen = true;
    const spaceList = panel.state.answers["space-list"] as (request: AgentRequest) => unknown;
    panel.state.answers["space-list"] = (request: AgentRequest) => {
      panel.store.setRole(id, "member");
      return spaceList(request);
    };
    const body = { to: "main", code: panel.code("kedua") };
    const res = await panel.send("POST", "/api/apps/kedai/move", body, panel.signIn("kedua"));
    expect(res.status).toBe(403);
    expect(panel.ops()).not.toContain("job-start");
  });

  it("an account removed while its reset hashes the password is not made again", async () => {
    const panel = makeSharedPanel();
    const { code } = panel.store.createSetupCode("reset", "budi", "terminal");
    const check = await panel.send("POST", "/api/setup/check", { code });
    const secret = String(check.body.secret);
    const totp = codeAt(secret, Math.floor(panel.state.now / 30_000));
    const finish = panel.send("POST", "/api/setup/finish", {
      code,
      password: "kata-sandi-yang-panjang",
      totp,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Only the account, as if its codes were still there.
    panel.store.db.prepare("DELETE FROM users WHERE username = 'budi'").run();
    expect((await finish).status).toBe(400);
    expect(panel.store.findUser("budi")).toBeNull();
  });
});

describe("history of an app that changed hands", () => {
  it("uptime and last check in the overview start with the present owner", async () => {
    const panel = makeSharedPanel();
    const { metrics, state } = panel;
    const sample = (up: boolean) => ({
      ts: state.now,
      app: "kedai",
      up,
      status: up ? 200 : 500,
      ms: 1,
      active: "active",
      memory: 1,
      restarts: 0,
    });
    metrics.insertAppSamples([sample(false)]);
    const kedai = async (session: string) => {
      const { body } = await panel.send("GET", "/api/overview", {}, session);
      return (body.apps as { name: string }[]).find(({ name }) => name === "kedai");
    };
    state.now += 60_000;
    moveApp(panel, "kedai", BLOG);
    expect(await kedai(panel.siti)).toMatchObject({ uptime24h: null, lastCheck: null });
    state.now += 60_000;
    metrics.insertAppSamples([sample(true)]);
    expect(await kedai(panel.siti)).toMatchObject({ uptime24h: 1, lastCheck: { up: true } });
  });

  it("many newer alerts of other spaces do not push out the own", async () => {
    const panel = makeSharedPanel();
    const { metrics, state } = panel;
    state.now += 1_000;
    metrics.openAlert("app:kedai", "critical", "kedai bermasalah", null, state.now);
    metrics.resolveAlert("app:kedai", state.now);
    for (let i = 0; i < 600; i++) {
      state.now += 1;
      metrics.openAlert("app:warta", "critical", `warta ${i}`, null, state.now);
      metrics.resolveAlert("app:warta", state.now);
    }
    const recent = async (session: string) =>
      (await panel.send("GET", "/api/alerts", {}, session)).body.recent as unknown[];
    expect(await recent(panel.budi)).toHaveLength(1);
    expect(await recent(panel.siti)).toHaveLength(100);
  });
});

describe("what is of the server", () => {
  const WARN_DOORS: Doors = {
    ...CLOSED_DOORS,
    ipOpen: true,
    domain: "panel.example.com",
    access: { teamDomain: "tim.cloudflareaccess.com", aud: "a".repeat(64) },
  };
  const alerts = {
    telegram: "on",
    discord: "on",
    heartbeat: true,
    sendTest: async () => {},
    lastTickAt: () => null,
  } as const;

  it("the warning about the doors, the heartbeat and unsent messages are for managers", async () => {
    const panel = makeSharedPanel({ doors: () => WARN_DOORS, alerts });
    panel.metrics.setValue("heartbeat-ok-at", String(panel.state.now));
    panel.metrics.setValue("heartbeat-error", "alamat-heartbeat");
    panel.metrics.enqueue("telegram", "pesan", panel.state.now);
    const read = async (path: string, session?: string) =>
      (await panel.send("GET", path, {}, session)).body;
    expect((await read("/api/session")).doorWarning).toEqual(expect.any(String));
    expect((await read("/api/session", panel.budi)).doorWarning).toBeNull();
    expect(await read("/api/alerts")).toMatchObject({
      unsent: 1,
      heartbeat: { configured: true, error: "alamat-heartbeat" },
    });
    expect(await read("/api/alerts", panel.budi)).toMatchObject({
      unsent: 0,
      heartbeat: { configured: false, okAt: null, error: null },
    });
  });

  it("the message about the temporary address is for managers", async () => {
    const doors = { ...CLOSED_DOORS, tunnel: true };
    const panel = makeSharedPanel({ doors: () => doors });
    expect((await panel.send("GET", "/api/session")).body.notice).toEqual(expect.any(String));
    expect((await panel.send("GET", "/api/session", {}, panel.budi)).body.notice).toBeNull();
  });

  it("Telegram and Discord of the server show in main only, Healthchecks.io and Access to managers there", async () => {
    const panel = makeSharedPanel({ doors: () => WARN_DOORS, alerts });
    panel.addUser("tono", { role: "member", space: "main" });
    panel.store.setMembership(idOf(panel, "admin"), TOKO);
    const states = async (session: string, space: string) => {
      const page = (await panel.send("GET", "/api/alerts", {}, session, space)).body;
      const { body } = await panel.send("GET", "/api/connections", {}, session, space);
      const list = body as Record<string, { state: string }>;
      const connections = ["telegram", "discord", "healthchecks", "access"].map(
        (name) => list[name]?.state,
      );
      return [page.telegram, page.discord, ...connections];
    };
    expect(await states(panel.token, "main")).toEqual(["on", "on", "ok", "ok", "ok", "ok"]);
    const none = ["off", "off", "none", "none", "none", "none"];
    expect(await states(panel.budi, TOKO)).toEqual(none);
    expect(await states(panel.token, TOKO)).toEqual(none);
    const tono = await states(panel.signIn("tono"), "main");
    expect(tono).toEqual(["on", "on", "ok", "ok", "none", "none"]);
  });

  it("the result of a connection test and the first steps are kept per space", async () => {
    const panel = makeSharedPanel();
    panel.state.answers["dns-status"] = { state: "ok", problem: null, zones: [] };
    const page = async (session: string) =>
      (await panel.send("GET", "/api/connections", {}, session)).body as {
        cloudflare: { lastTest: unknown };
        steps: { closed: boolean };
      };
    const test = await panel.send("POST", "/api/connections/cloudflare/test", {}, panel.budi);
    expect(test.status).toBe(200);
    await panel.send("PUT", "/api/connections/steps", { closed: true }, panel.budi);
    expect(await page(panel.budi)).toMatchObject({
      cloudflare: { lastTest: { ok: true } },
      steps: { closed: true },
    });
    for (const session of [panel.siti, panel.token])
      expect(await page(session)).toMatchObject({
        cloudflare: { lastTest: null },
        steps: { closed: false },
      });
  });
});

describe("GitHub", () => {
  const start = async (panel: Shared) => {
    const state = randomBytes(24).toString("base64url");
    panel.state.answers["github-start"] = {
      action: "https://github.com/settings/apps/new",
      manifest: {},
      state,
    };
    const body = { code: panel.code("budi") };
    const res = await panel.send("POST", "/api/github/start", body, panel.budi);
    return { state, page: String(res.body.page) };
  };
  const open = async (panel: Shared, page: string) =>
    (await panel.app.request(page, { headers: { cookie: `${SESSION_COOKIE}=${panel.budi}` } }))
      .status;
  const finish = async (panel: Shared, state: string) =>
    (await panel.send("POST", "/api/github/finish", { code: "c".repeat(20), state }, panel.budi))
      .status;

  it("the form page is refused once its user has left the space", async () => {
    const panel = makeSharedPanel();
    expect(await open(panel, (await start(panel)).page)).toBe(200);
    const { page } = await start(panel);
    panel.store.removeMembership(idOf(panel, "budi"), TOKO);
    expect(await open(panel, page)).toBe(410);
  });

  it("removing a member withdraws the open form page, also if they are added again", async () => {
    const panel = makeSharedPanel();
    const { page } = await start(panel);
    const id = idOf(panel, "budi");
    const url = `/api/spaces/${TOKO}/members/${id}`;
    expect((await panel.send("DELETE", url, { code: panel.code() })).status).toBe(200);
    panel.store.setMembership(id, TOKO);
    expect(await open(panel, page)).toBe(410);
  });

  it("a connection started before leaving cannot be finished after being added again", async () => {
    const panel = makeSharedPanel();
    const first = await start(panel);
    expect(await finish(panel, first.state)).toBe(200);
    const { state } = await start(panel);
    const id = idOf(panel, "budi");
    panel.store.removeMembership(id, TOKO);
    panel.store.setMembership(id, TOKO);
    expect(await finish(panel, state)).toBe(403);
  });

  it("nor in a space that no longer exists", async () => {
    const panel = makeSharedPanel();
    const { state } = await start(panel);
    panel.store.syncSpaces([{ id: "main", name: "Utama", frozen: false }]);
    expect(await finish(panel, state)).toBe(403);
    expect(panel.ops()).not.toContain("github-finish");
  });

  it("a repository used by an app of another space does not name that app", async () => {
    const panel = makeSharedPanel();
    const repo = (id: number, apps: string[]) => ({
      id,
      fullName: `budi/repo-${id}`,
      private: false,
      defaultBranch: "main",
      language: null,
      pushedAt: null,
      apps,
    });
    panel.state.answers["github-repos"] = [
      repo(1, ["kedai", "warta"]),
      repo(2, ["warta"]),
      repo(3, []),
    ];
    const { status, body } = await panel.send("GET", "/api/github/repos", {}, panel.budi);
    expect(status).toBe(200);
    expect((body as unknown as { apps: string[] }[]).map(({ apps }) => apps)).toEqual([
      ["kedai"],
      [],
      [],
    ]);
  });
});

describe("usage and jobs", () => {
  it("usage is the entry of the active space, whatever else the agent answers", async () => {
    const panel = makeSharedPanel();
    const usage = (space: string, memoryMb: number) => ({ space, memoryMb });
    panel.state.answers["space-usage"] = [usage(BLOG, 1), usage(TOKO, 2)];
    const read = (session: string) => panel.send("GET", "/api/usage", {}, session);
    expect((await read(panel.budi)).body).toMatchObject({ space: TOKO, memoryMb: 2 });
    panel.state.answers["space-usage"] = [usage(BLOG, 1)];
    expect((await read(panel.budi)).status).toBe(404);
  });

  it("a refused stop is in the activity of the space of the job", async () => {
    const panel = makeSharedPanel();
    panel.state.failures["job-stop"] = "pekerjaan sudah selesai";
    const url = `/api/jobs/${panel.jobIds.toko}/stop`;
    expect((await panel.send("POST", url, {}, panel.budi)).status).toBe(424);
    expect(panel.audits("job-stop")).toMatchObject([{ ok: false, space: TOKO }]);
    // Not readable either: for managers only.
    panel.state.failures["job-get"] = "engine sibuk";
    panel.state.now += 5_000;
    await panel.send("POST", url, {}, panel.budi);
    expect(panel.audits("job-stop")[0]).toMatchObject({ ok: false, space: null });
  });

  it("with one space one call answers all jobs; members do not see those of the server", async () => {
    const panel = makePanel();
    panel.addUser("tono", { role: "member", space: "main" });
    const own = jobView({ id: "20261222100000-000001", space: "main" });
    const server = jobView({ id: "20261222100000-000002", type: "runtime-add", space: null });
    panel.state.answers["job-list"] = [server, own];
    panel.state.answers["job-get"] = { job: server, text: "", offset: 0 };
    expect((await panel.send("GET", "/api/jobs")).body).toEqual([server, own]);
    expect(panel.state.calls).toMatchObject([{ op: "job-list", spaces: ["main", "panel"] }]);
    expect((await panel.send("GET", `/api/jobs/${server.id}`)).status).toBe(200);
    expect(panel.state.calls).toHaveLength(2);
    const tono = panel.signIn("tono");
    expect((await panel.send("GET", "/api/jobs", {}, tono)).body).toEqual([own]);
    expect((await panel.send("GET", `/api/jobs/${server.id}`, {}, tono)).status).toBe(404);
  });

  it("the jobs of the last space stay in the list after the others were removed", async () => {
    const panel = makeSharedPanel();
    expect(panel.store.everShared()).toBe(true);
    const own = jobView({ id: "20261222100000-000001", space: "main" });
    const server = jobView({ id: "20261222100000-000002", type: "runtime-add", space: null });
    // With a single space the engine answers every question with all jobs, also "*".
    panel.state.answers["job-list"] = [server, own];
    const { body } = await panel.send("GET", "/api/jobs");
    expect((body as unknown as { id: string }[]).map(({ id }) => id).sort()).toEqual([
      own.id,
      server.id,
    ]);
  });

  it("errors other than not-found reach the browser as before", async () => {
    const panel = makeSharedPanel();
    panel.state.answers["job-get"] = () => {
      throw new AgentError("engine sibuk");
    };
    const res = await panel.send("GET", `/api/jobs/${panel.jobIds.toko}`);
    expect(res).toEqual({ status: 424, body: { error: "engine sibuk" } });
  });
});
