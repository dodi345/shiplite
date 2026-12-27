import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentError, type AgentRequest } from "../src/agent.js";
import { CLOSED_DOORS } from "../src/doors.js";
import { type PanelDeps, SESSION_COOKIE } from "../src/http/context.js";
import { createTickets } from "../src/http/github.js";
import {
  BLOG,
  BUILD,
  FAILURE,
  jobView,
  makePanel,
  makeSharedPanel,
  type Panel,
  TOKO,
} from "./panel.js";

const STATE = "state-rahasia-0123456789abcdef";
const CODE = "code-rahasia-0123456789abcdef0123456789";
const GENERAL_CSP = "form-action 'self'";
const STARTED = {
  action: "https://github.com/settings/apps/new",
  manifest: { name: 'Shiplite "vm" <b>', public: false },
  state: STATE,
  expiresAt: "2026-12-22T01:00:00.000Z",
};
const STATUS = {
  state: "not-installed",
  app: { name: "Shiplite vm", url: "https://github.com/apps/shiplite-vm", owner: "budi" },
  repos: 0,
  problem: null,
};
const RETURN_PATH = `/github/callback?code=${CODE}&state=${STATE}`;

let webRoot: string;
beforeEach(() => {
  webRoot = mkdtempSync(join(tmpdir(), "panel-web-"));
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><div id=root></div>");
});
afterEach(() => rmSync(webRoot, { recursive: true, force: true }));

function githubPanel(overrides: Partial<PanelDeps> = {}) {
  const panel = makePanel({ webRoot, ...overrides });
  panel.state.answers["github-start"] = STARTED;
  panel.state.answers["github-finish"] = STATUS;
  return panel;
}

async function start(panel: Panel, session = panel.token, username = "admin"): Promise<string> {
  const body = { code: panel.code(username) };
  const res = await panel.send("POST", "/api/github/start", body, session);
  expect(res.status).toBe(200);
  return res.body.page as string;
}

const open = (panel: Panel, path: string, session: string | null = panel.token) =>
  panel.app.request(path, {
    headers: session === null ? {} : { cookie: `${SESSION_COOKIE}=${session}` },
  });

describe("GitHub form page", () => {
  it("the form page has its own CSP with form-action https://github.com; every other page keeps 'self'", async () => {
    const panel = githubPanel();
    const page = await start(panel);
    expect(page).toMatch(/^\/github\/start\/[\w-]{43}$/);
    const res = await open(panel, page);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=UTF-8");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    // GitHub gets the real Origin; with "no-referrer" the browser would send Origin: null.
    expect(res.headers.get("referrer-policy")).toBe("strict-origin");
    for (const path of [
      "/",
      "/github/start",
      page,
      "/github/start/x",
      RETURN_PATH,
      "/api/health",
    ]) {
      const { headers } = await open(panel, path);
      expect(headers.get("content-security-policy")).toContain(GENERAL_CSP);
      expect(headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  it("the manifest is escaped, there is no script, and the button is visible", async () => {
    const panel = githubPanel();
    const html = await (await open(panel, await start(panel))).text();
    expect(html).toContain(
      'value="{&quot;name&quot;:&quot;Shiplite \\&quot;vm\\&quot; &lt;b&gt;&quot;,&quot;public&quot;:false}"',
    );
    expect(html).toContain(`action="https://github.com/settings/apps/new?state=${STATE}"`);
    expect(html).toContain('<button type="submit">Lanjutkan ke GitHub</button>');
    expect(html).not.toMatch(/<script|<b>|style=/);
  });

  it("a ticket for the form page works once, and only for the session that made it", async () => {
    const panel = githubPanel();
    const page = await start(panel);
    for (const session of [null, "", "palsu", panel.signIn()]) {
      const refused = await open(panel, page, session);
      expect(refused.status).toBe(410);
      expect(await refused.text()).not.toContain(STATE);
    }
    expect((await open(panel, page)).status).toBe(200);
    expect((await open(panel, page)).status).toBe(410);
  });

  it("a ticket ends after 5 minutes, after signing out, and when a new one is made", async () => {
    const panel = githubPanel();
    const expired = await start(panel);
    panel.state.now += 5 * 60_000;
    expect((await open(panel, expired)).status).toBe(410);

    const replaced = await start(panel);
    const latest = await start(panel);
    expect((await open(panel, replaced)).status).toBe(410);
    await panel.send("POST", "/api/logout");
    expect((await open(panel, latest)).status).toBe(410);
  });

  it("signing out discards the ticket, even if the same session somehow exists again", async () => {
    const panel = githubPanel();
    const page = await start(panel);
    const row = panel.store.db.prepare("SELECT * FROM sessions").get() as Record<string, string>;
    await panel.send("POST", "/api/logout");
    panel.store.db
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(...["token_hash", "user_id", "created_at", "expires_at"].map((k) => row[k] as string));
    expect((await panel.send("GET", "/api/session")).status).toBe(200);
    expect((await open(panel, page)).status).toBe(410);
  });

  it("expired tickets leave the memory when any ticket is opened", () => {
    let now = 0;
    const tickets = createTickets(() => now);
    tickets.create("a", "https://github.com/", "{}");
    now = 60_000;
    const later = tickets.create("b", "https://github.com/", "{}");
    expect(tickets.size()).toBe(2);
    now = 5 * 60_000;
    expect(tickets.take("tidak-ada", "a")).toBeNull();
    expect(tickets.size()).toBe(1);
    expect(tickets.take(later, "b")).not.toBeNull();
    expect(tickets.size()).toBe(0);
  });

  it.each([
    "http://github.com/settings/apps/new",
    "https://github.com.example.com/settings/apps/new",
    "https://github.com@example.com/",
    "https://budi:x@github.com/settings/apps/new",
    "https://github.com:8443/settings/apps/new",
    "//github.com/settings/apps/new",
    "javascript:alert(1)",
  ])("form address %s is refused", async (action) => {
    const panel = githubPanel();
    panel.state.answers["github-start"] = { ...STARTED, action };
    const res = await panel.send("POST", "/api/github/start", { code: panel.code() });
    expect(res).toEqual({ status: 424, body: { error: "jawaban agent tidak dapat dibaca" } });
  });
});

describe("starting the connection", () => {
  it("returnUrl comes from the door in use (tunnel, IP, domain, local); a forged Host header has no effect", async () => {
    const doors = {
      ...CLOSED_DOORS,
      ip: "203.0.113.10",
      ipOpen: true,
      domain: "panel.example.com",
      tunnel: true,
    };
    const tunnelHost = "abc.trycloudflare.com";
    const panel = githubPanel({
      doors: () => doors,
      tunnel: {
        read: async () => ({ host: tunnelHost, ready: true }),
        hostFor: async () => tunnelHost,
        cached: () => tunnelHost,
      },
    });
    const post = (entry: string | null, origin: string) =>
      panel.app.request("/api/github/start", {
        method: "POST",
        headers: {
          ...(entry === null ? {} : { "x-shiplite-entry": entry }),
          host: "jahat.example.com",
          "x-forwarded-host": "jahat.example.com",
          origin,
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${panel.token}`,
        },
        body: JSON.stringify({ code: panel.code() }),
      });
    for (const [entry, origin] of [
      ["tunnel", `https://${tunnelHost}`],
      ["ip", "https://203.0.113.10"],
      ["domain", "https://panel.example.com"],
      [null, "http://localhost:4600"],
      [null, "http://127.0.0.1:4600"],
    ] as const) {
      expect((await post(entry, origin)).status).toBe(200);
      expect(panel.state.calls.at(-1)).toEqual({
        op: "github-start",
        owner: null,
        returnUrl: `${origin}/github/callback`,
        spaces: ["main"],
        actor: "admin",
      });
    }
    const before = panel.state.calls.length;
    for (const [entry, origin] of [
      ["tunnel", "https://jahat.example.com"],
      ["ip", "https://panel.example.com"],
      ["domain", `https://${tunnelHost}`],
      [null, "https://panel.example.com"],
    ] as const)
      expect((await post(entry, origin)).status).toBe(403);
    expect(panel.state.calls).toHaveLength(before);
  });

  it("the organization is passed on and audited; an invalid one is refused without using up the code", async () => {
    const panel = githubPanel();
    const code = panel.code();
    for (const owner of ["", "-budi", "budi/repo", "a".repeat(40), "../x", 5])
      expect((await panel.send("POST", "/api/github/start", { owner, code })).status).toBe(400);
    expect(panel.state.calls).toEqual([]);
    const ok = await panel.send("POST", "/api/github/start", { owner: "toko-budi", code });
    // Only the address of the page is answered: state and manifest never pass through JavaScript in the browser.
    expect(Object.keys(ok.body)).toEqual(["page"]);
    expect(panel.state.calls).toMatchObject([{ op: "github-start", owner: "toko-budi" }]);
    expect(panel.audits()).toMatchObject([
      { action: "github-start", target: "toko-budi", ok: true },
    ]);
  });
});

describe("return from GitHub", () => {
  it("GET /github/callback without a cookie still loads the SPA; the code reaches neither log nor audit", async () => {
    const logs: string[] = [];
    const panel = githubPanel({ log: (message) => logs.push(message) });
    await start(panel);
    const res = await open(panel, RETURN_PATH, null);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<div id=root>");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(panel.ops()).toEqual(["github-start"]);

    // Also when the agent repeats the whole request, and when the panel itself fails.
    panel.state.answers["github-finish"] = (request: AgentRequest) => {
      throw new AgentError(`ditolak: ${JSON.stringify(request)}`);
    };
    const finish = { code: CODE, state: STATE };
    const refused = await panel.send("POST", "/api/github/finish", finish);
    expect(refused.status).toBe(424);
    await start(panel);
    panel.state.answers["github-finish"] = () => {
      throw new Error("rusak");
    };
    const broken = await panel.send("POST", "/api/github/finish", finish);
    expect(broken.status).toBe(500);
    expect(logs).toEqual(["error: rusak"]);
    const tables = ["audit", "kv", "github_states"].map((table) =>
      panel.store.db.prepare(`SELECT * FROM ${table}`).all(),
    );
    const seen = JSON.stringify([refused, broken, logs, tables]);
    expect(seen).toContain("ditolak: ");
    for (const secret of [CODE, STATE]) expect(seen).not.toContain(secret);
  });

  it("finish from another session is refused", async () => {
    const panel = githubPanel();
    await start(panel);
    panel.addUser("wati");
    const finish = { code: CODE, state: STATE };
    for (const session of [panel.signIn(), panel.signIn("wati")]) {
      const res = await panel.send("POST", "/api/github/finish", finish, session);
      expect(res.status).toBe(403);
    }
    const other = { ...finish, state: `${STATE}x` };
    expect((await panel.send("POST", "/api/github/finish", other)).status).toBe(403);
    expect((await panel.send("POST", "/api/github/finish", finish, "palsu")).status).toBe(401);
    expect(panel.ops()).toEqual(["github-start"]);
    expect(panel.audits("github-finish")).toMatchObject([
      { ok: false },
      { ok: false },
      { ok: false },
    ]);

    expect(await panel.send("POST", "/api/github/finish", finish)).toEqual({
      status: 200,
      body: STATUS,
    });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "github-finish",
      ...finish,
      spaces: ["main"],
      actor: "admin",
    });
    expect(panel.audits("github-finish")[0]).toMatchObject({ ok: true });
  });

  it("a state works once, also for two requests at the same time", async () => {
    const panel = githubPanel();
    await start(panel);
    const finish = () => panel.send("POST", "/api/github/finish", { code: CODE, state: STATE });
    const answers = await Promise.all([finish(), finish()]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 403]);
    expect((await finish()).status).toBe(403);
    expect(panel.ops()).toEqual(["github-start", "github-finish"]);
  });

  it("a state survives a restart of the panel, and ends after one hour", async () => {
    const panel = githubPanel();
    // A new test panel makes "admin" and its session again; the session of wati stays.
    panel.addUser("wati");
    const session = panel.signIn("wati");
    const page = await start(panel, session, "wati");
    const restarted = githubPanel({ store: panel.store });
    const finish = { code: CODE, state: STATE };
    const send = (target: Panel) => target.send("POST", "/api/github/finish", finish, session);
    // The ticket holds the real state, so it exists in memory only.
    expect((await open(restarted, page, session)).status).toBe(410);
    expect((await send(restarted)).status).toBe(200);
    await start(panel, session, "wati");
    panel.state.now += 3_600_000;
    expect((await send(panel)).status).toBe(403);
  });

  it("after connecting, the result of the old connection test is forgotten", async () => {
    const panel = githubPanel();
    panel.state.answers["github-status"] = { ...STATUS, state: "ok" };
    await panel.send("POST", "/api/connections/github/test");
    const lastTest = async () => {
      const { body } = await panel.send("GET", "/api/connections");
      return (body.github as { lastTest: unknown }).lastTest;
    };
    panel.state.answers["dns-status"] = { configured: false };
    panel.state.answers["backup-status"] = { configured: false };
    expect(await lastTest()).toMatchObject({ ok: true });
    await start(panel);
    await panel.send("POST", "/api/github/finish", { code: CODE, state: STATE });
    expect(await lastTest()).toBeNull();
  });

  it("repeated refusals do not flood the audit, and do not block a valid state", async () => {
    const panel = githubPanel();
    await start(panel);
    const wrong = { code: CODE, state: `${STATE}x` };
    const refuse = (session = panel.token) =>
      panel.send("POST", "/api/github/finish", wrong, session);
    const answers = await Promise.all(Array.from({ length: 8 }, () => refuse()));
    expect(answers.map((answer) => answer.status)).toEqual([
      403, 403, 403, 403, 403, 429, 429, 429,
    ]);
    // Another session of the same user shares the allowance.
    expect((await refuse(panel.signIn())).status).toBe(429);
    expect(panel.audits("github-finish")).toHaveLength(5);
    const finish = { code: CODE, state: STATE };
    expect((await panel.send("POST", "/api/github/finish", finish)).status).toBe(200);
    panel.state.now += 60_000;
    expect((await refuse()).status).toBe(403);
  });

  it("an invalid body → 400 and another origin → 403, without using up the state", async () => {
    const panel = githubPanel();
    await start(panel);
    for (const body of [
      {},
      { code: CODE },
      { code: CODE, state: 5 },
      { code: "pendek", state: STATE },
      { code: "a".repeat(257), state: STATE },
      { code: `${CODE}\n`, state: STATE },
    ])
      expect((await panel.send("POST", "/api/github/finish", body)).status).toBe(400);
    const foreign = await panel.app.request("/api/github/finish", {
      method: "POST",
      headers: {
        origin: "https://jahat.example.com",
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${panel.token}`,
      },
      body: JSON.stringify({ code: CODE, state: STATE }),
    });
    expect(foreign.status).toBe(403);
    const finish = { code: CODE, state: STATE };
    expect((await panel.send("POST", "/api/github/finish", finish)).status).toBe(200);
  });
});

describe("repositories", () => {
  const REPO = { id: 42, fullName: "budi/toko" };
  const PROPOSAL = {
    language: "node",
    framework: "express",
    reason: "Express, dari package.json",
    manifest: { type: "node", start: "node server.js" },
    warnings: [{ code: "no-lockfile", text: "Tidak ada berkas kunci." }],
    envNames: [{ name: "DATABASE_URL", buildTime: false }],
    existing: { deployJson: null, deployJsonProblems: [], workflow: false },
  };
  /** As engines before 0.9 send it. */
  const OLD_INSPECTION = { ...PROPOSAL, repo: REPO, branch: "main", commit: "a".repeat(40) };
  const INSPECTION = {
    ...OLD_INSPECTION,
    apps: [
      {
        ...PROPOSAL,
        directory: "apps/api",
        name: "toko-api",
        role: "backend",
        paths: ["/api"],
        watch: ["packages/ui"],
      },
    ],
    more: ["apps/lain"],
    servedBy: "web",
    files: [{ name: "toko-web", manifest: { name: "toko-web" }, problems: [], workflow: true }],
  };
  const PROGRESS = {
    pull: {
      url: "https://github.com/budi/toko/pull/1",
      state: "merged",
      mergedAt: "2026-12-22T00:00:00.000Z",
    },
    run: {
      url: "https://github.com/budi/toko/actions/runs/1",
      status: "failed",
      step: "Build",
      commit: "b".repeat(40),
      cancelled: false,
    },
  };
  const LISTED = {
    ...REPO,
    private: true,
    pushedAt: "2026-12-22T00:00:00Z",
    apps: ["toko-api", "toko-web"],
  };

  it.each([
    ["/api/github", { op: "github-status", spaces: ["main"] }, STATUS],
    ["/api/github/repos", { op: "github-repos", spaces: ["main"] }, [LISTED]],
    ["/api/github/repos/42", { op: "github-inspect", repo: 42, spaces: ["main"] }, INSPECTION],
  ])("GET %s", async (path, request, answer) => {
    const panel = githubPanel();
    panel.state.answers[request.op] = answer;
    expect(await panel.send("GET", path)).toEqual({ status: 200, body: answer });
    expect(panel.state.calls).toEqual([{ ...request, actor: "admin" }]);
    expect(panel.audits()).toEqual([]);
    expect((await panel.send("GET", path, undefined, "palsu")).status).toBe(401);
  });

  it("an engine from before several apps per repository still answers", async () => {
    const panel = githubPanel();
    const { apps: _, ...repo } = LISTED;
    panel.state.answers["github-repos"] = [
      { ...repo, app: null },
      { ...repo, app: "toko" },
    ];
    expect((await panel.send("GET", "/api/github/repos")).body).toEqual([
      { ...repo, apps: [] },
      { ...repo, apps: ["toko"] },
    ]);
    panel.state.answers["github-inspect"] = OLD_INSPECTION;
    expect((await panel.send("GET", "/api/github/repos/42")).body).toEqual({
      ...OLD_INSPECTION,
      apps: [],
      more: [],
      servedBy: null,
      files: [],
    });
  });

  describe("progress of the setup", () => {
    const PATH = "/api/apps/toko/github";
    const RUNS = { op: "github-runs", name: "toko", spaces: ["main", "panel"], actor: "admin" };
    const LIMITED = "batas permintaan ke GitHub tercapai; coba lagi dalam 30 menit";

    it("is answered with the time of this server, to measure the wait after the merge", async () => {
      for (const answer of [PROGRESS, { pull: null, run: null }]) {
        const panel = githubPanel();
        panel.state.answers["github-runs"] = answer;
        const now = new Date(panel.state.now).toISOString();
        expect(await panel.send("GET", PATH)).toEqual({ status: 200, body: { ...answer, now } });
        expect(panel.state.calls).toEqual([RUNS]);
        expect((await panel.send("GET", PATH, undefined, "palsu")).status).toBe(401);
      }
    });

    it("an older engine does not tell whether the run was cancelled, or when it was merged", async () => {
      const panel = githubPanel();
      const { mergedAt: _, ...pull } = PROGRESS.pull;
      const { cancelled: _cancelled, ...run } = PROGRESS.run;
      panel.state.answers["github-runs"] = { pull, run };
      expect((await panel.send("GET", PATH)).body).toMatchObject({
        pull: { mergedAt: null },
        run: { cancelled: false },
      });
    });

    it("is asked once for all tabs, per app; `fresh` asks again", async () => {
      const panel = githubPanel();
      panel.state.answers["github-runs"] = PROGRESS;
      panel.addUser("wati");
      await Promise.all([
        panel.send("GET", PATH),
        panel.send("GET", PATH, undefined, panel.signIn("wati")),
      ]);
      await panel.send("GET", PATH);
      expect(panel.state.calls).toHaveLength(1);
      await panel.send("GET", "/api/apps/kasir/github");
      expect(panel.state.calls).toHaveLength(2);
      await panel.send("GET", `${PATH}?fresh=1`);
      expect(panel.state.calls).toHaveLength(3);
      // The fresh answer is the one shared from now on.
      await panel.send("GET", PATH);
      expect(panel.state.calls).toHaveLength(3);
      // The page asks every 5 seconds and gets a new answer every time.
      panel.state.now += 5_000;
      await panel.send("GET", PATH);
      expect(panel.state.calls).toHaveLength(4);
    });

    it("a new setup makes the shared answer old", async () => {
      const panel = githubPanel();
      panel.state.answers["github-runs"] = PROGRESS;
      panel.state.answers["job-start"] = jobView({ type: "github-setup", target: "toko" });
      await panel.send("GET", PATH);
      const body = { repo: 42, manifest: { name: "toko" }, code: panel.code() };
      expect((await panel.send("POST", PATH, body)).status).toBe(200);
      await panel.send("GET", PATH);
      expect(panel.ops()).toEqual(["github-runs", "job-start", "github-runs"]);
    });

    it("after a rate limit GitHub is left alone for a minute; other failures are tried again", async () => {
      const panel = githubPanel();
      let problem = LIMITED;
      panel.state.answers["github-runs"] = () => {
        throw new AgentError(problem);
      };
      const ask = (path = PATH) => panel.send("GET", path);
      expect(await ask()).toEqual({ status: 424, body: { error: LIMITED } });
      panel.state.now += 55_000;
      expect(await ask()).toEqual({ status: 424, body: { error: LIMITED } });
      expect((await ask(`${PATH}?fresh=1`)).status).toBe(424);
      expect(panel.state.calls).toHaveLength(1);
      panel.state.now += 5_000;
      problem = "GitHub tidak menjawab dalam 15 detik";
      await ask();
      await ask();
      expect(panel.state.calls).toHaveLength(3);
    });
  });

  describe("the last build of an app", () => {
    const PATH = "/api/apps/toko/build";
    const ASKED = { op: "app-build", name: "toko", spaces: ["main", "panel"], actor: "admin" };
    const ANSWER = { build: BUILD, failure: FAILURE };
    const ASK = { ...ANSWER, refused: false };

    it("is what the engine knows, also when that is nothing", async () => {
      for (const answer of [ANSWER, { build: null, failure: null }]) {
        const panel = githubPanel();
        panel.state.answers["app-build"] = { ...answer, refused: false };
        expect(await panel.send("GET", PATH)).toEqual({ status: 200, body: answer });
        expect(panel.state.calls).toEqual([ASKED]);
        expect(panel.audits()).toEqual([]);
        expect((await panel.send("GET", PATH, undefined, "palsu")).status).toBe(401);
      }
    });

    it("after GitHub refused, only what is stored is asked for 60 seconds, for that app", async () => {
      const panel = githubPanel();
      panel.addUser("wati");
      const other = panel.signIn("wati");
      const asks = () => panel.state.calls.splice(0).map(({ name, ask }) => [name, ask ?? true]);
      panel.state.answers["app-build"] = { ...ASK, refused: true };
      expect((await panel.send("GET", PATH)).body).toEqual(ANSWER);
      expect(asks()).toEqual([["toko", true]]);

      // The page still gets what the server itself stored meanwhile.
      const stored = { build: null, failure: FAILURE };
      panel.state.answers["app-build"] = { ...stored, refused: false };
      for (const [wait, session] of [[10_000], [20_000, other], [29_999]] as const) {
        panel.state.now += wait;
        expect((await panel.send("GET", PATH, undefined, session)).body).toEqual(stored);
      }
      const quiet = ["toko", false];
      expect(asks()).toEqual([quiet, quiet, quiet]);
      await panel.send("GET", "/api/apps/kasir/build");
      expect(asks()).toEqual([["kasir", true]]);

      panel.state.now += 10_000;
      await panel.send("GET", PATH);
      expect(asks()).toEqual([["toko", true]]);
    });

    it("an answer is not shared with somebody who reaches other spaces", async () => {
      const panel = makeSharedPanel();
      const path = "/api/apps/kedai/build";
      for (const session of [panel.budi, panel.rina, panel.budi, panel.rina])
        expect((await panel.send("GET", path, {}, session)).status).toBe(200);
      const asked = panel.state.calls.filter(({ op }) => op === "app-build");
      expect(asked.map(({ spaces }) => [...(spaces as string[])].sort())).toEqual([
        [TOKO],
        [BLOG, TOKO].sort(),
      ]);
    });

    it("is asked again when the connection with GitHub changed, also after a refusal", async () => {
      for (const refused of [false, true]) {
        const panel = githubPanel();
        panel.state.answers["app-build"] = { ...ASK, refused };
        await panel.send("GET", PATH);
        await panel.send("POST", "/api/connections/github/test");
        await panel.send("GET", PATH);
        const asked = panel.state.calls.filter(({ op }) => op === "app-build");
        expect(asked).toEqual([ASKED, ASKED]);
      }
    });

    it("is asked once in 10 seconds for all tabs, per app", async () => {
      const panel = githubPanel();
      panel.state.answers["app-build"] = ASK;
      panel.addUser("wati");
      const other = panel.signIn("wati");
      await Promise.all([panel.send("GET", PATH), panel.send("GET", PATH, undefined, other)]);
      panel.state.now += 9_000;
      await panel.send("GET", PATH);
      expect(panel.state.calls).toHaveLength(1);
      await panel.send("GET", "/api/apps/kasir/build");
      expect(panel.state.calls).toHaveLength(2);
      panel.state.now += 1_000;
      await panel.send("GET", PATH);
      expect(panel.state.calls).toHaveLength(3);
    });

    it("a failure is not shared: the next question is asked again", async () => {
      const panel = githubPanel();
      panel.state.answers["app-build"] = () => {
        throw new AgentError("operasi tidak dikenal");
      };
      expect((await panel.send("GET", PATH)).status).toBe(424);
      panel.state.answers["app-build"] = ASK;
      expect((await panel.send("GET", PATH)).status).toBe(200);
    });

    it("passes on no other columns, and no address outside GitHub; an unknown action is no action", async () => {
      const panel = githubPanel();
      const ask = async (answer: unknown) => {
        panel.state.now += 10_000;
        panel.state.answers["app-build"] = answer;
        return panel.send("GET", PATH);
      };
      const more = {
        build: { ...BUILD, token: "x" },
        failure: { ...FAILURE, values: {} },
        refused: false,
        log: "x",
      };
      expect((await ask(more)).body).toEqual(ANSWER);
      const action = { kind: "run-command", value: "rm", manager: false };
      expect((await ask({ ...ASK, failure: { ...FAILURE, action } })).body).toMatchObject({
        failure: { action: null },
      });
      for (const url of ["javascript:alert(1)", "https://github.com.example.com/x"]) {
        const run = { ...FAILURE.run, url };
        expect((await ask({ ...ASK, failure: { ...FAILURE, run } })).status).toBe(424);
        expect((await ask({ ...ASK, build: { ...BUILD, url } })).status).toBe(424);
      }
      expect((await panel.send("GET", "/api/apps/Bukan/build")).status).toBe(400);
    });
  });

  it("unknown fields of the agent are not passed on", async () => {
    const panel = githubPanel();
    const secret = "RAHASIA-pem-atau-token";
    const taint = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(taint);
      if (typeof value !== "object" || value === null) return value;
      const entries = Object.entries(value).map(([key, inner]) => [
        key,
        key === "manifest" ? inner : taint(inner),
      ]);
      return { ...Object.fromEntries(entries), pem: secret, token: secret, value: secret };
    };
    for (const [path, op, answer] of [
      ["/api/github", "github-status", STATUS],
      ["/api/github/repos", "github-repos", [LISTED]],
      ["/api/github/repos/42", "github-inspect", INSPECTION],
      ["/api/apps/toko/github", "github-runs", PROGRESS],
    ] as const) {
      panel.state.answers[op] = taint(answer);
      const { status, body } = await panel.send("GET", path);
      const { now: _, ...rest } = body;
      expect({ status, body: Array.isArray(body) ? body : rest }).toEqual({
        status: 200,
        body: answer,
      });
    }
  });

  it("an invalid id or name → 400; a link outside https://github.com → 424", async () => {
    const panel = githubPanel();
    for (const path of [
      "/api/github/repos/0",
      "/api/github/repos/1.5",
      "/api/github/repos/1e3",
      "/api/github/repos/99999999999999999999",
      "/api/github/repos/budi",
      "/api/apps/Bukan/github",
    ])
      expect((await panel.send("GET", path)).status).toBe(400);
    expect(panel.state.calls).toEqual([]);
    for (const url of [
      "javascript:alert(1)",
      "http://github.com/x",
      "https://github.com.example.com/x",
      "https://github.com@example.com/x",
      "https://api.github.com/x",
    ]) {
      panel.state.answers["github-status"] = { ...STATUS, app: { ...STATUS.app, url } };
      panel.state.answers["github-disconnect"] = { settingsUrl: url };
      expect((await panel.send("GET", "/api/github")).status).toBe(424);
      for (const part of ["pull", "run"] as const) {
        panel.state.answers["github-runs"] = {
          ...PROGRESS,
          [part]: { ...PROGRESS[part], url },
        };
        expect((await panel.send("GET", "/api/apps/toko/github")).status).toBe(424);
      }
      const code = panel.code();
      expect((await panel.send("DELETE", "/api/connections/github", { code })).status).toBe(424);
    }
  });

  it("github-setup starts as a job with the manifest as it is", async () => {
    const panel = githubPanel();
    const job = jobView({ type: "github-setup", target: "toko" });
    panel.state.answers["job-start"] = job;
    const manifest = { name: "toko", type: "node", aneh: 1 };
    const code = panel.code();
    for (const bad of [
      { repo: "42", manifest },
      { repo: 0, manifest },
      { repo: 42, manifest: [] },
      { repo: 42 },
      { repo: 42, manifest, separate: "ya" },
      { repo: 42, manifest, separate: true, watch: "apps/api" },
      { repo: 42, manifest, separate: true, watch: Array(51).fill("a") },
    ])
      expect((await panel.send("POST", "/api/apps/toko/github", { ...bad, code })).status).toBe(
        400,
      );
    const body = { repo: 42, manifest, code };
    expect((await panel.send("POST", "/api/apps/panel/github", body)).status).toBe(400);
    expect(panel.state.calls).toEqual([]);
    expect(await panel.send("POST", "/api/apps/toko/github", body)).toEqual({
      status: 200,
      body: { job },
    });
    expect(panel.state.calls).toEqual([
      {
        op: "job-start",
        type: "github-setup",
        name: "toko",
        args: { repo: 42, manifest },
        spaces: ["main", "panel"],
        actor: "admin",
      },
    ]);
    expect(panel.audits()).toMatchObject([
      { action: "github-setup", target: "toko", ok: true, detail: "ID repositori 42" },
    ]);
  });

  it("an app beside others: what deploys it goes with the job", async () => {
    const panel = githubPanel();
    panel.state.answers["job-start"] = jobView({ type: "github-setup", target: "toko-api" });
    const own = { separate: true, watch: ["apps/api", "packages/ui"] };
    const body = { repo: 42, manifest: { name: "toko-api" }, ...own, code: panel.code() };
    expect((await panel.send("POST", "/api/apps/toko-api/github", body)).status).toBe(200);
    expect(panel.state.calls).toMatchObject([
      { op: "job-start", args: { repo: 42, manifest: { name: "toko-api" }, ...own } },
    ]);
  });

  it("registering through GitHub: without a key, with the origin of the app", async () => {
    const panel = githubPanel();
    const answer = { name: "toko", port: 4500 };
    panel.state.answers["app-register"] = { ...answer, privateKey: "-----BEGIN rahasia" };
    const origin = { language: "node", framework: "express", repo: { ...REPO, separate: true } };
    const code = panel.code();
    for (const bad of [
      { language: 5 },
      { language: "Node JS" },
      { language: "node", repo: { id: 0, fullName: "budi/toko" } },
      { language: "node", repo: { id: 42, fullName: "budi" } },
      { language: "node", repo: { ...REPO, separate: 1 } },
    ])
      expect(
        (await panel.send("POST", "/api/apps", { name: "toko", key: false, origin: bad, code }))
          .status,
      ).toBe(400);
    expect(panel.state.calls).toEqual([]);
    const body = { name: "toko", port: 4500, key: false, origin, code };
    expect(await panel.send("POST", "/api/apps", body)).toEqual({ status: 200, body: answer });
    expect(panel.state.calls).toEqual([
      {
        op: "app-register",
        name: "toko",
        port: 4500,
        key: false,
        origin,
        spaces: ["main"],
        actor: "admin",
      },
    ]);
    expect(panel.store.isUnlocked(panel.token, "toko")).toBe(true);
  });

  it("app-rotate-key of a bound app is answered without a key", async () => {
    const panel = githubPanel();
    panel.state.answers["app-rotate-key"] = { name: "toko", port: 4500 };
    const res = await panel.send("POST", "/api/apps/toko/key", { code: panel.code() });
    expect(res).toEqual({ status: 200, body: { name: "toko", port: 4500 } });
  });

  it("removing an app together with the secrets in its repository", async () => {
    const panel = githubPanel();
    panel.state.answers["job-start"] = jobView();
    const body = { confirm: "toko", purge: false, removeSecrets: true, code: panel.code() };
    expect((await panel.send("POST", "/api/apps/toko/remove", body)).status).toBe(200);
    expect(panel.state.calls).toMatchObject([
      { type: "app-remove", args: { purge: false, removeSecrets: true } },
    ]);
    expect(panel.audits("app-remove")[0]?.detail).toBe(
      "data disimpan, secret di repositori dihapus",
    );
  });
});
