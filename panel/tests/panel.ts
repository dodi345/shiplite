import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Agent, AgentError, type AgentRequest } from "../src/agent.js";
import { codeAt, generateSecret } from "../src/auth/totp.js";
import { parseConfig } from "../src/config.js";
import { CLOSED_DOORS } from "../src/doors.js";
import { createApp } from "../src/http/app.js";
import { type PanelDeps, SESSION_COOKIE } from "../src/http/context.js";
import { createUploads } from "../src/http/uploads.js";
import { createMonitorStore } from "../src/monitor/store.js";
import { type Grant, openStore } from "../src/store.js";

// Panel dengan agent palsu, dipakai tes rute. Permintaan masuk lewat pintu lokal (terowongan SSH).

const ORIGIN = "http://localhost:4600";
export const STARTED_AT = "2026-12-22T00:00:00.000Z";

/** As the engine sends it (releaseRef in engine/lib/registry.js). */
type Release = { release: string; sha: string; at: string; title?: string };
export const RELEASE: Release = {
  release: "versi-1",
  sha: "abcdef1234",
  at: STARTED_AT,
  title: "Versi pertama",
};

export type Answer = { status: number; body: Record<string, unknown> };

export function makePanel(overrides: Partial<PanelDeps> = {}) {
  const state = {
    now: 1_795_600_000_000,
    calls: [] as AgentRequest[],
    /** Jawaban agent per operasi: nilai, atau fungsi dari permintaannya. */
    answers: {} as Record<string, unknown>,
    failures: {} as Record<string, string>,
  };
  // Store yang sama di dua panel = panel yang dimulai ulang.
  const store = overrides.store ?? openStore(":memory:", () => new Date(state.now));
  const secrets: Record<string, string> = {};
  /** Without `grant`: full power, as every account had before there were spaces. */
  const addUser = (username: string, grant?: Grant) => {
    secrets[username] = generateSecret();
    store.upsertUser(username, "hash", secrets[username], grant);
  };
  addUser("admin");

  const agent: Agent = {
    async call<T>(request: AgentRequest): Promise<T> {
      state.calls.push(request);
      const failure = state.failures[request.op];
      if (failure) throw new AgentError(failure);
      const answer = state.answers[request.op];
      return (typeof answer === "function" ? await answer(request) : (answer ?? {})) as T;
    },
  };
  const metrics = overrides.metrics ?? createMonitorStore(store.db);
  const app = createApp({
    config: parseConfig({}),
    store,
    agent,
    doors: () => CLOSED_DOORS,
    tunnel: {
      read: async () => ({ host: null, ready: false }),
      hostFor: async () => null,
      cached: () => null,
    },
    accessVerifier: () => async () => ({ email: "admin@example.com" }),
    resolve4: async () => [],
    readStats: () => {
      throw new Error("tidak dipakai");
    },
    checkHealth: async () => ({ status: 200, ms: 1 }),
    metrics,
    alerts: {
      telegram: "off",
      discord: "off",
      heartbeat: false,
      sendTest: async () => {},
      lastTickAt: () => null,
    },
    uploads: createUploads({
      dir: path.join(tmpdir(), `panel-uploads-${randomUUID()}`),
      now: () => state.now,
    }),
    startedAt: STARTED_AT,
    now: () => state.now,
    webRoot: null,
    log: () => {},
    ...overrides,
  });

  const signIn = (username = "admin") =>
    store.createSession(store.findUser(username)?.id ?? 0, 12).token;
  const token = signIn();

  return {
    app,
    state,
    store,
    metrics,
    token,
    addUser,
    signIn,
    /** Kode 2FA yang belum pernah dipakai (jam maju satu langkah TOTP). */
    code(username = "admin") {
      state.now += 30_000;
      return codeAt(secrets[username] ?? "", Math.floor(state.now / 30_000));
    },
    wrongCode(username = "admin") {
      const near = [-1, 0, 1, 2].map((offset) =>
        codeAt(secrets[username] ?? "", Math.floor(state.now / 30_000) + offset),
      );
      return ["000000", "111111", "222222", "333333", "444444"].find(
        (c) => !near.includes(c),
      ) as string;
    },
    /** `space` = the header X-Space. */
    async send(
      method: string,
      path: string,
      body?: unknown,
      session = token,
      space?: string,
    ): Promise<Answer> {
      const res = await app.request(path, {
        method,
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session}`,
          ...(space === undefined ? {} : { "x-space": space }),
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async sendFile(
      path: string,
      body: string | ReadableStream,
      session = token,
      space?: string,
      headers: Record<string, string> = {},
    ): Promise<Answer> {
      const res = await app.request(path, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/octet-stream",
          cookie: `${SESSION_COOKIE}=${session}`,
          ...(space === undefined ? {} : { "x-space": space }),
          ...headers,
        },
        body,
        duplex: "half",
      } as RequestInit);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    ops: () => state.calls.map((call) => call.op),
    /** Audit terbaru dulu. */
    audits: (action?: string) =>
      store.listAudit(500).filter((entry) => action === undefined || entry.action === action),
  };
}

export type Panel = ReturnType<typeof makePanel>;

/** The shape of the engine's answers is checked against the real ones in engine-contract.test.ts. */
export const jobView = (extra: Record<string, unknown> = {}) => ({
  id: "20261222100000-abc123",
  type: "app-remove",
  target: "tools",
  actor: "admin",
  startedAt: STARTED_AT,
  finishedAt: null,
  status: "running",
  error: null,
  ...extra,
});

/** A database as the engine shows it (DatabaseView in panel/src/http/databases.ts). */
export const databaseView = (id: string, name: string, app: string, space: string) => ({
  id,
  name,
  space,
  origin: "created",
  engine: "postgres",
  host: "127.0.0.1",
  port: 5432,
  database: name,
  user: "u_0123456789ab",
  local: true,
  tls: "off",
  backup: false,
  connectionLimit: 15,
  connections: 0,
  bytes: 1,
  createdAt: STARTED_AT,
  links: [{ app, variables: [{ name: "DATABASE_URL", part: "url", scheme: "postgres" }] }],
  previous: [] as { database: string; server: string; until: string }[],
  lastBackup: null as object | null,
});

const RUN = { id: 7, attempt: 1, url: "https://github.com/contoh/kedai/actions/runs/7" };
export const BUILD = {
  ...RUN,
  status: "failed",
  sha: "abcdef1234",
  title: "Ubah harga",
  startedAt: STARTED_AT,
};
/** A failure as the engine explains it. */
export const FAILURE = {
  id: "f1",
  at: STARTED_AT,
  source: "github",
  sha: "abcdef1234",
  commitTitle: "Ubah harga",
  branch: "main",
  known: true,
  title: "Server menolak kunci deployment",
  text: "Kunci di secret DEPLOY_SSH_KEY tidak dikenal server.",
  fix: "Perbarui sambungan GitHub aplikasi ini, lalu jalankan ulang build-nya.",
  action: { kind: "github-link", value: null, manager: false },
  step: "Kirim ke server",
  run: RUN,
  count: 1,
  evidence: ["Permission denied (publickey)."],
};

// ---- A server with three spaces ---------------------------------------------------------------

export const TOKO = "s1toko";
export const BLOG = "s2blog";
const JOB_IDS = {
  toko: "20261222100000-000001",
  blog: "20261222100000-000002",
  exec: "20261222100000-000003",
  server: "20261222100000-000004",
  freeze: "20261222100000-000005",
};
/** Words of the space "Blog Siti" and its app; none of them may reach anyone else, except names in a manager's list. */
export const BLOG_WORDS = ["warta", "Blog Siti", BLOG];

/**
 * main (admin) with the app "portal", TOKO (budi) with "kedai" and BLOG (siti) with "warta". `rina` is in TOKO and BLOG.
 * The fake agent keeps to the protocol: it answers "not-found" for whatever is outside `spaces`.
 */
export function makeSharedPanel(overrides: Partial<PanelDeps> = {}) {
  const panel = makePanel({
    readStats: () => ({
      hostname: "server-uji",
      uptimeSeconds: 1,
      load: [0, 0, 0],
      cpus: 2,
      memory: { totalBytes: 2e9, availableBytes: 1e9 },
      swap: { totalBytes: 0, freeBytes: 0 },
      disk: { totalBytes: 4e10, availableBytes: 2e10 },
      updatesPending: null,
      rebootRequired: false,
    }),
    ...overrides,
  });
  const { state, store } = panel;
  const spaces = [
    { id: "main", name: "Utama", frozen: false },
    { id: TOKO, name: "Toko Budi", frozen: false },
    { id: BLOG, name: "Blog Siti", frozen: false },
  ];
  const app = (name: string, space: string) => ({
    name,
    space,
    type: "node" as string | null,
    runtime: { lang: "node", version: "24" } as object | null,
    language: "node" as string | null,
    framework: null,
    repo: null,
    domains: [`${name}.example.com`],
    paths: [],
    port: 4300 as number | null,
    health: "/" as string | null,
    memoryLimit: "300M" as string | null,
    workers: [],
    current: RELEASE as Release | null,
    previous: null,
    lastDeploy: { ...RELEASE, result: "ok", doneAt: RELEASE.at } as object | null,
    failure: null as object | null,
    build: null as object | null,
    backup: null,
    unit: {
      active: "active",
      sub: "running",
      restarts: 0,
      memoryBytes: 1,
      cpuNs: 1,
      since: null,
    } as object | null,
  });
  /** Registered, and never deployed. */
  const newApp = (name: string, space: string): ReturnType<typeof app> => ({
    ...app(name, space),
    type: null,
    runtime: null,
    language: null,
    domains: [],
    paths: [],
    port: null,
    health: null,
    memoryLimit: null,
    current: null,
    lastDeploy: null,
    unit: null,
  });
  const deployKey = (request: AgentRequest) => ({
    name: request.name,
    privateKey: "kunci",
    hostKey: "ssh-ed25519 AAAA",
    host: "203.0.113.10",
    port: 4300,
  });
  const doors = {
    ip: "203.0.113.10",
    ipOpen: false,
    domain: null,
    access: null,
    tunnel: false,
    dnsAuto: false,
  };
  const apps = [
    app("panel", "panel"),
    app("portal", "main"),
    app("kedai", TOKO),
    app("warta", BLOG),
  ];
  const jobs = [
    jobView({ id: JOB_IDS.toko, target: "kedai", space: TOKO }),
    jobView({ id: JOB_IDS.blog, target: "warta", space: BLOG }),
    jobView({ id: JOB_IDS.exec, type: "app-exec", target: "warta", space: BLOG }),
    jobView({ id: JOB_IDS.server, type: "runtime-add", target: "node 24", space: null }),
    jobView({ id: JOB_IDS.freeze, type: "space-freeze", target: "Blog Siti", space: null }),
  ];
  const notFound = () => new AgentError("aplikasi tidak ditemukan", "not-found");
  /** What was asked for, whatever it is; "*" opens no app. */
  const within = (request: AgentRequest, space: string | null) =>
    space === null ? request.spaces === "*" : (request.spaces ?? []).includes(space);
  const openApp = (request: AgentRequest) => {
    const found = apps.find(({ name }) => name === request.name);
    if (!found || request.spaces === "*" || !within(request, found.space)) throw notFound();
    return found;
  };
  const openJob = (request: AgentRequest) => {
    const found = jobs.find(({ id }) => id === request.id);
    if (!found || !showsJob(request, found)) throw notFound();
    return found;
  };
  /** With one space the agent shows every job to whoever may ask, also those of the server. */
  const showsJob = (request: AgentRequest, job: object) =>
    spaces.length === 1 || within(request, (job as { space?: string | null }).space ?? null);
  /** Apps whose move was interrupted: name → the space they came from. */
  const unfinished = new Map<string, string>();
  const shown = <T extends { name: string }>(entry: T) => ({
    ...entry,
    movePending: unfinished.has(entry.name),
  });
  /** The rules of the engine for a move (enterScope and checkRoute). */
  const checkMove = (request: AgentRequest, to: unknown) => {
    const found = apps.find(({ name }) => name === request.name);
    if (!found) throw notFound();
    const before = found.space === to ? unfinished.get(found.name) : undefined;
    const from = before ?? found.space;
    if (request.spaces === "*") {
      if (spaces.find(({ id }) => id === from)?.frozen === false)
        throw new AgentError("ruang asalnya tidak dibekukan");
    } else if (!within(request, from) || !within(request, String(to))) throw notFound();
    if (from === to) throw new AgentError("aplikasi sudah berada di ruang itu");
  };
  const oneSpace = (request: AgentRequest) => {
    if (request.spaces?.length !== 1 || request.spaces === "*") throw notFound();
    return request.spaces[0] as string;
  };
  const server = (request: AgentRequest) => {
    if (request.spaces !== "*") throw notFound();
  };
  /** One database per space that has one; the fake keeps to the protocol and hides those of other spaces. */
  const databases = [
    {
      ...databaseView("dtoko0001", "toko", "kedai", TOKO),
      previous: [{ database: "toko_0", server: "127.0.0.1:5432", until: STARTED_AT }],
    },
    // Connected and linked to nothing: what `db-forget` is for.
    { ...databaseView("dtoko0002", "lama", "kedai", TOKO), origin: "connected", links: [] },
    databaseView("dblog0001", "warta", "warta", BLOG),
  ];
  const noDatabase = () => new AgentError("database tidak ditemukan", "not-found");
  const visibleDatabases = (request: AgentRequest) => {
    const space = oneSpace(request);
    return databases.filter((entry) => entry.space === space).map(({ space: _, ...view }) => view);
  };
  const openDatabase = (request: AgentRequest) => {
    const found = visibleDatabases(request).find(({ id }) => id === request.id);
    if (!found) throw noDatabase();
    return found;
  };
  /** Removed with a last backup: no database any more, but its backups are still of its space. */
  const removedDatabases = [{ id: "dtoko0009", space: TOKO }];
  const openBackups = (request: AgentRequest) => {
    const space = oneSpace(request);
    const known = [...databases, ...removedDatabases];
    if (!known.some((entry) => entry.id === request.id && entry.space === space))
      throw noDatabase();
  };
  const changed = (request: AgentRequest) => ({
    database: openDatabase(request),
    restart: { ok: true },
  });
  const added = (request: AgentRequest) => {
    const made = databaseView("dbaru0001", String(request.name), "kedai", oneSpace(request));
    const { space: _, ...database } = made;
    return { database, restart: request.app === undefined ? null : { ok: true } };
  };
  const service = {
    engine: "postgres",
    state: "ours",
    product: "postgres",
    version: "16.4",
    port: 5432,
    running: true,
    problem: null,
  };
  const forApp = (answer: unknown) => (request: AgentRequest) => {
    openApp(request);
    return answer;
  };
  const forSpace = (answer: unknown) => (request: AgentRequest) => {
    oneSpace(request);
    return answer;
  };
  const forServer = (answer: unknown) => (request: AgentRequest) => {
    server(request);
    return answer;
  };
  Object.assign(state.answers, {
    list: (request: AgentRequest) =>
      apps.filter(({ space }) => request.spaces === "*" || within(request, space)).map(shown),
    status: (request: AgentRequest) => ({ ...shown(openApp(request)), history: [], failures: [] }),
    "app-build": forApp({ build: BUILD, failure: FAILURE, refused: false }),
    logs: forApp([{ time: STARTED_AT, priority: 6, message: "baris" }]),
    restart: (request: AgentRequest) => ({ restarted: openApp(request).name }),
    rollback: (request: AgentRequest) => ({ rolledBack: openApp(request).name }),
    "env-keys": forApp({ keys: [], required: [], missing: [], locked: {} }),
    "app-certificates": forApp({
      domains: [{ domain: "kedai.example.com", state: "ready", reason: null }],
    }),
    "db-services": forSpace({ services: [service] }),
    "db-overview": (request: AgentRequest) => {
      server(request);
      return {
        services: [
          { ...service, memoryMb: 72, memoryBytes: 72 * 1024 ** 2, databases: 2, estimate: null },
        ],
        databases: databases.map(({ host, port, user, database, links, previous, ...view }) => ({
          ...view,
          links: links.map(({ app }) => ({ app })),
        })),
        tools: { "17": false, "18": false },
      };
    },
    "db-list": (request: AgentRequest) => ({ databases: visibleDatabases(request) }),
    "db-get": openDatabase,
    "db-name": (request: AgentRequest) => {
      oneSpace(request);
      return { database: String(request.name) };
    },
    "db-create": added,
    "db-connect": added,
    "db-link": changed,
    "db-unlink": changed,
    "db-update": openDatabase,
    "db-limit": (request: AgentRequest) => {
      server(request);
      const found = databases.find(({ id }) => id === request.id);
      if (!found) throw noDatabase();
      const { host, port, user, database, space, links, previous, ...view } = found;
      return { ...view, links: links.map(({ app }) => ({ app })) };
    },
    "db-test": (request: AgentRequest) => {
      if (request.id === undefined) oneSpace(request);
      else openDatabase(request);
      return {
        steps: [{ step: "address", ok: true, ms: 1, problem: null }],
        server: { product: "postgres", version: "16.4" },
        encrypted: false,
      };
    },
    "db-reveal": (request: AgentRequest) => {
      const { engine, host, port, database, user } = openDatabase(request);
      const url = `postgres://${user}:sandi-rahasia@${host}:${port}/${database}`;
      return { engine, host, port, database, user, password: "sandi-rahasia", url };
    },
    "builds-watch": () => [{ space: TOKO, problem: null }],
    "db-health": () => ({ backups: [], services: [], databases: [] }),
    "db-backup-list": (request: AgentRequest) => {
      openBackups(request);
      return [];
    },
    "db-backup-header": (request: AgentRequest) => {
      openBackups(request);
      return { header: "" };
    },
    "db-forget": (request: AgentRequest) => {
      openDatabase(request);
      return { ok: true };
    },
    "env-set-many": forApp({ saved: ["KUNCI"], restart: { ok: true } }),
    "env-unset": forApp({ key: "KUNCI", restart: { ok: true } }),
    "app-rotate-key": (request: AgentRequest) => {
      openApp(request);
      return deployKey(request);
    },
    "app-register": (request: AgentRequest) => {
      const space = oneSpace(request);
      apps.push(newApp(String(request.name), space));
      return deployKey(request);
    },
    "manifest-check": forSpace({ problems: [], port: 4300, runtime: null }),
    "backup-list": forApp([]),
    "backup-header": forApp({ header: "" }),
    "github-runs": forApp({ pull: null, run: null }),
    "job-list": (request: AgentRequest) => jobs.filter((job) => showsJob(request, job)),
    "job-get": (request: AgentRequest) => ({
      job: openJob(request),
      text: "isi-log",
      offset: 7,
      truncated: false,
    }),
    "job-stop": openJob,
    "job-start": (request: AgentRequest) => {
      if (request.type === "app-move") {
        checkMove(request, (request.args as { to?: unknown }).to);
        // Between two spaces, so in neither.
        return jobView({ type: request.type, target: request.name, space: null });
      }
      const own = request.spaces === "*" ? null : (request.spaces?.[0] ?? null);
      const space = request.name === undefined || own === null ? own : openApp(request).space;
      return jobView({ type: request.type, target: request.name ?? null, space });
    },
    "dns-status": forSpace({
      configured: true,
      originIp: "203.0.113.10",
      zoneNames: [],
      zones: [],
      outside: [],
      manual: [],
    }),
    "dns-origin-plan": forSpace({ moves: [], notHere: [], missingCertificates: [] }),
    "dns-setup": forSpace({ zones: [], originIp: "203.0.113.10" }),
    "dns-test": forSpace({ ok: true, problem: null }),
    "dns-disconnect": forSpace({ ok: true, affected: [] }),
    "domain-mode": (request: AgentRequest) => {
      oneSpace(request);
      return { domain: request.domain, mode: request.mode };
    },
    "domain-check": forSpace({ state: "ok", a: [], aaaa: [], expected: null, certificate: "ok" }),
    "backup-status": forSpace({ configured: false }),
    "backup-setup": forSpace({ ok: true }),
    "backup-test": forSpace({ ok: true, problem: null }),
    "backup-disconnect": forSpace({ ok: true }),
    "github-status": forSpace({ state: "none", app: null, repos: 0, problem: null }),
    "github-repos": forSpace([]),
    "github-inspect": forSpace({
      language: "node",
      framework: null,
      reason: "",
      manifest: {},
      warnings: [],
      envNames: [],
      database: { engine: null, name: null, variables: [], evidence: null },
      existing: { deployJson: null, deployJsonProblems: [], workflow: false },
      repo: { id: 42, fullName: "budi/kedai" },
      branch: "main",
      commit: null,
      apps: [],
      more: [],
      servedBy: null,
      files: [],
    }),
    "github-start": forSpace({
      action: "https://github.com/settings/apps/new",
      manifest: {},
      state: "x".repeat(32),
      expiresAt: STARTED_AT,
    }),
    "github-finish": forSpace({ state: "ok", app: null, repos: 0, problem: null }),
    "github-disconnect": forSpace({ settingsUrl: null }),
    "runtime-list": (request: AgentRequest) =>
      server(request) ?? {
        installed: [
          {
            lang: "node",
            version: "24",
            full: "24.1.0",
            latest: null,
            // More than was asked for: the panel must not rely on the agent alone.
            apps: apps.map(({ name }) => name),
          },
        ],
        available: [{ lang: "node", version: "24" }],
      },
    checks: forServer([
      { name: "RAM", status: "warn", label: "RAM hampir habis", fix: "kurangi aplikasi" },
    ]),
    version: forServer({ version: "0.6.0", commit: null, latest: null }),
    "panel-doors": forServer(doors),
    "panel-domain": forServer(doors),
    "panel-access": forServer(doors),
    "panel-ip": forServer(doors),
    "panel-tunnel": forServer(doors),
    "space-list": (request: AgentRequest) => {
      server(request);
      return spaces.map((space) => ({
        ...space,
        createdAt: space.id === "main" ? new Date(0).toISOString() : STARTED_AT,
        limits: null,
        secret: "RAHASIA",
        allowedDomains: [],
        lastBackup: null,
        apps: apps
          .filter((entry) => entry.space === space.id)
          .map(({ name, domains }) => ({
            name,
            domains,
            status: "active",
            memory: 1,
            movePending: unfinished.has(name),
            env: "RAHASIA",
          })),
      }));
    },
    "space-usage": (request: AgentRequest) =>
      spaces
        .filter(({ id }) => within(request, id) || request.spaces === "*")
        .map(({ id }) => ({
          space: id,
          memoryMb: 1,
          cpuUsec: 1,
          diskMb: 1,
          diskAt: null,
          limits: null,
          pendingRestart: [],
        })),
    "space-create": (request: AgentRequest) => {
      server(request);
      const space = { id: "s3baru", name: String(request.name), frozen: false };
      spaces.push(space);
      return { ...space, createdAt: STARTED_AT, limits: request.limits };
    },
    "space-update": (request: AgentRequest) => {
      server(request);
      const space = spaces.find(({ id }) => id === request.space);
      if (!space) throw notFound();
      space.name = String(request.name);
      return { ...space, createdAt: STARTED_AT, limits: null };
    },
    "space-limits": forServer({ ok: true }),
    "space-domain-allow": (request: AgentRequest) => {
      server(request);
      return { domain: request.domain, space: request.space };
    },
    "space-domain-disallow": (request: AgentRequest) => {
      server(request);
      return { domain: request.domain, space: request.space };
    },
    "space-move-plan": (request: AgentRequest) => {
      checkMove(request, request.to);
      return {
        repo: "none",
        repoShared: false,
        domains: [],
        backups: "none",
        diskOk: true,
        deployed: true,
        databases: [],
        notes: [],
      };
    },
  });
  store.syncSpaces(spaces);
  store.syncApps("*", apps);
  panel.addUser("budi", { role: "member", space: TOKO });
  panel.addUser("siti", { role: "member", space: BLOG });
  panel.addUser("rina", { role: "member", space: TOKO });
  store.setMembership(store.findUser("rina")?.id ?? 0, BLOG);
  const budi = panel.signIn("budi");
  const siti = panel.signIn("siti");
  const rina = panel.signIn("rina");
  return { ...panel, spaces, apps, jobs, unfinished, jobIds: JOB_IDS, budi, siti, rina };
}
