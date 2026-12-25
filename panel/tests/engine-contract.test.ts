import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Agent,
  AgentError,
  type AgentRequest,
  agentAppListSchema,
  appBuildSchema,
  appCertificatesSchema,
  backupDisconnectSchema,
  buildSchema,
  buildsWatchSchema,
  connectionTestSchema,
  databaseHealthSchema,
  dnsDisconnectSchema,
  domainCheckSchema,
  domainModeSchema,
  failureSchema,
  githubDisconnectSchema,
  githubInspectionSchema,
  githubProgressSchema,
  githubReposSchema,
  githubStartSchema,
  githubStatusSchema,
  listedAppsSchema,
  movePlanSchema,
  panelDoorsSchema,
  savedSpaceSchema,
  spaceListSchema,
  spaceUsageSchema,
} from "../src/agent.js";
import { deployKeySchema } from "../src/http/apps.js";
import { configuredSchema } from "../src/http/connections.js";
import { envChangeSchema, type Job, jobSchema } from "../src/http/context.js";
import {
  databaseBackupFilesSchema,
  databaseChangeSchema,
  databaseListSchema,
  databaseNameSchema,
  databaseTestSchema,
  databaseViewSchema,
  forgottenSchema,
  managedDatabaseSchema,
  overviewSchema,
  revealSchema,
  servicesSchema,
} from "../src/http/databases.js";
import { runtimesSchema } from "../src/http/infra.js";
import { chunkSchema } from "../src/http/jobs.js";
import { makePanel, makeSharedPanel, TOKO } from "./panel.js";

// The panel against the real engine. The other tests use the fake agent of panel.ts, which hides a wrong idea of what the
// engine answers. Here the engine's own handlers work on a temporary root, with the fake system of the engine's tests:
//   1. each answer is read with the schema that the panel uses for it;
//   2. each answer of the fake agent has the shape of the real one;
//   3. every operation and every kind of job that the panel asks for is in the tables below;
//   4. the pages open with the real engine behind them.
// The engine may always send more than the panel knows.

/** The engine is plain JavaScript outside this project, so its modules have no types here. */
// biome-ignore lint/suspicious/noExplicitAny: see above
const engine = (file: string): Promise<any> =>
  import(new URL(`../../engine/${file}`, import.meta.url).href);
const { handleRequest, OPERATION_SCOPES } = await engine("lib/agent.js");
const { deploy } = await engine("lib/deploy.js");
const { jobScope, runJob } = await engine("lib/jobs.js");
const { appPaths, createAppAccount } = await engine("lib/registry.js");
const { createSpace, spacePaths } = await engine("lib/spaces.js");
const { updateDatabases } = await engine("lib/databases.js");
const { generateBackupKeys } = await engine("lib/backup-crypto.js");
const helpers = await engine("test/helpers.js");
const { fakeGithub, fakeInstallation, fakeRepo } = await engine("test/fixtures/github.js");

const IP = "203.0.113.10";
const CALLBACK = "https://panel.example.com/api/github/callback";
const REPO = 42;
const KEY = "apps/kedai/2026-12-21T20-00-03Z.tar.gz.spb";
const FILE_KEY = randomBytes(32).toString("base64url");
const STORAGE = {
  endpoint: "https://s3.example.com",
  bucket: "example-backup",
  accessKeyId: "AKIA0123456789ABCDEF",
  secretAccessKey: "contohkuncirahasiauji",
};
const TITLE = "Perbaiki harga";
const COMMAND = { type: "app-exec", name: "kedai", args: { command: "node cli.js" } };
/** Stored before the table runs: one database made here, and one connected. */
const CREATED_DB = "dtoko0001";
const CONNECTED_DB = "dtoko0002";
const DB_KEY = `databases/${CREATED_DB}/2026-12-21T20-00-03Z.tar.gz.spb`;
const CONNECTION = {
  engine: "postgres",
  host: "db.example.com",
  port: 5432,
  database: "toko",
  user: "toko",
  password: "contoh-sandi-uji",
  tls: "verify",
  ca: null,
  options: "",
};
/** What the engine makes itself: on this server, with a user of its own. */
const MADE = { ...CONNECTION, host: "127.0.0.1", user: "u_aaaabbbbcccc", tls: "off" };
const VARIABLES = [{ name: "DATABASE_URL", part: "url", scheme: "postgres" }];

/** What differs between the real server and the fake one. */
type Names = {
  toko: string;
  /** A finished and a running job of that space. */
  done: string;
  running: string;
  /** For `github-finish`: from GitHub, and from the last answer of `github-start`. */
  code: string;
  state: string;
};

/**
 * main with "portal" and the panel, and "Toko Budi" with "kedai": deployed twice, bound to a repository, and with every
 * connection. "baru" is registered by the table.
 */
async function openEngine() {
  const env = helpers.createTestEnv();
  const line = { MESSAGE: "baris", PRIORITY: "6", __REALTIME_TIMESTAMP: "1795514401000000" };
  const fake = helpers.fakeSystem({
    runHook: (cmd: string, [question]: string[]) => {
      const answer = (stdout: string) => ({ status: 0, stdout, stderr: "" });
      // PostgreSQL is installed and runs.
      if (cmd === "dpkg-query") return answer("postgresql-16 installed 16.14-0ubuntu1\n");
      if (cmd === "pg_lsclusters") return answer("16 main 5432 online postgres x x\n");
      if (cmd === "journalctl")
        return { status: 0, stdout: `${JSON.stringify(line)}\n`, stderr: "" };
      if (question === "is-enabled") return { status: 0, stdout: "enabled\n", stderr: "" };
      return undefined;
    },
    // The unit of `db-test`: the address does not exist.
    pipe: async () => ({ stdout: '{"part":"address","ms":3,"error":"ENOTFOUND"}\n' }),
  });
  const clients = path.join(env.root, "usr/lib/postgresql/16/bin");
  fs.mkdirSync(clients, { recursive: true });
  for (const program of ["psql", "pg_dump", "pg_restore"])
    fs.writeFileSync(path.join(clients, program), "");
  const repos = [fakeRepo(REPO, "contoh/kedai"), fakeRepo(REPO + 1, "contoh/lain")];
  const installations = [fakeInstallation(repos)];
  const github = fakeGithub({ now: () => fake.sys.now(), installations });
  const objects = new Map<string, Buffer>();
  const s3 = {
    putObject: async (key: string, data: Buffer) => void objects.set(key, data),
    getObject: async (key: string) => objects.get(key),
    getRange: async (key: string, start: number, end: number) =>
      objects.get(key)?.subarray(start, end + 1),
    deleteObject: async (key: string) => void objects.delete(key),
    listObjects: async (prefix: string) =>
      [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, { length }]) => ({ key, size: length, lastModified: "" })),
  };
  const context = {
    paths: env.paths,
    sys: fake.sys,
    admin: true,
    healthTimeoutMs: 5_000,
    stableMs: 0,
    fetch: github.fetch,
    detectIp: async () => IP,
    cloudflare: helpers.fakeCloudflare().factory,
    s3: () => s3,
    resolveDns: async () => [],
    networkInterfaces: () => ({}),
    // Nothing listens there: the certificate is still awaited.
    caddyTls: { port: 1, timeoutMs: 200 },
  };
  const call = async (request: AgentRequest): Promise<unknown> => {
    const response = await handleRequest({ actor: "budi", ...request }, context);
    if (!response.ok) throw new AgentError(response.error, response.code ?? null);
    // As it comes through the socket.
    return JSON.parse(JSON.stringify(response.data ?? null));
  };

  const toko: string = (await createSpace(context, { name: "Toko Budi", limits: null })).id;
  const own = { spaces: [toko] };
  const stored = (id: string, name: string, origin: "created" | "connected") => ({
    id,
    name,
    origin,
    connection: { ...(origin === "created" ? MADE : CONNECTION), database: name },
    backup: false,
    connectionLimit: origin === "created" ? 15 : null,
    createdAt: "2026-12-22T00:00:00.000Z",
    links: [],
    previous: [],
    pending: null,
  });
  const previous = {
    connection: { ...MADE, database: "toko_0" },
    until: "2027-12-22T00:00:00.000Z",
  };
  await updateDatabases({ paths: spacePaths(env.paths, toko), sys: fake.sys }, () => [
    { ...stored(CREATED_DB, "toko", "created"), previous: [previous] },
    stored(CONNECTED_DB, "lama", "connected"),
  ]);
  // Every space but main has its own folder in the bucket.
  objects.set(`spaces/${toko}/${KEY}`, Buffer.alloc(200, 1));
  objects.set(`spaces/${toko}/${DB_KEY}`, Buffer.alloc(200, 1));
  const manifestOf = (name: string, port: number) =>
    helpers.nodeManifest(name, { port, required_env: name === "kedai" ? ["A"] : [] });
  const ship = (name: string, port: number, sha: string, title?: string) => {
    // The workflow puts the title of the commit in this file.
    const files = { ...helpers.NODE_FILES, ...(title && { ".shiplite-commit": title }) };
    const archive = helpers.makeArchive(env.root, manifestOf(name, port), files);
    return deploy({ ...context, name, sha, archive, dns: false });
  };
  createAppAccount(context, "panel");
  createAppAccount(context, "portal");
  await ship("portal", 4301, "abcdef1");
  createAppAccount(context, "kedai", { space: toko });
  await call({ op: "env-set-many", name: "kedai", values: { A: "satu" }, ...own });
  await ship("kedai", 4302, "abcdef2");
  await ship("kedai", 4302, "abcdef3", TITLE);
  fs.mkdirSync(path.join(env.root, "proc"), { recursive: true });
  fs.writeFileSync(path.join(env.root, "proc", "meminfo"), "MemTotal:        4096000 kB\n");
  // As the installer leaves it.
  fs.mkdirSync(path.join(env.paths.runtimes, "node"), { recursive: true });
  fs.symlinkSync("24.11.1", path.join(env.paths.runtimes, "node", "24"));
  fs.mkdirSync(path.dirname(env.paths.versionFile), { recursive: true });
  fs.writeFileSync(env.paths.versionFile, "0.6.0\n");
  fs.mkdirSync(path.dirname(env.paths.panelConfig), { recursive: true });
  const doors = { version: 3, ip: IP, ipOpen: true, domain: null, access: null, tunnel: false };
  fs.writeFileSync(env.paths.panelConfig, JSON.stringify({ ...doors, ipTls: "acme" }));

  await call({ op: "dns-setup", token: "token-cloudflare", ...own });
  const { publicKey } = generateBackupKeys();
  await call({ op: "backup-setup", storage: STORAGE, publicKey, ...own });
  const start = { op: "github-start", owner: null, returnUrl: CALLBACK, ...own };
  const { state } = (await call(start)) as { state: string };
  await call({ op: "github-finish", code: github.newCode(), state, ...own });
  const repo = github.contents(REPO);
  const dependencies = { express: "5.0.0" };
  repo.push({
    "package.json": JSON.stringify({ dependencies, scripts: { start: "node index.js" } }),
    "index.js": "console.log(process.env.KUNCI);\n",
    ".env.example": "KUNCI=\n",
  });
  // The real job makes the pull request; then it is merged, and its run fails.
  const setup = { repo: REPO, manifest: manifestOf("kedai", 4302) };
  const job = { op: "job-start", type: "github-setup", name: "kedai", args: setup, ...own };
  const { id: done } = (await call(job)) as { id: string };
  const result = await runJob(context, done);
  if (result.status !== "ok") throw new Error(`github-setup: ${result.error}`);
  repo.runs.push({
    id: 1,
    html_url: "https://github.com/contoh/kedai/actions/runs/1",
    status: "completed",
    conclusion: "failure",
    event: "push",
    head_branch: "main",
    head_sha: repo.merge(repo.pulls[0], "2026-11-24T12:00:00Z"),
    head_repository: { id: REPO },
    run_started_at: "2026-11-24T12:01:00Z",
  });
  const steps = [{ name: "Build", conclusion: "failure" }];
  repo.jobs[1] = [{ id: 10, name: "deploy", conclusion: "failure", steps }];
  repo.logs.set(10, Buffer.from("npm error code E404\nProcess completed with exit code 1.\n"));

  const { id: running } = (await call({ op: "job-start", ...COMMAND, ...own })) as { id: string };
  const names: Names = { toko, done, running, code: github.newCode(), state };
  return {
    names,
    call,
    /** So that the next one can start. */
    forgetJobs: () => fs.rmSync(env.paths.jobs, { recursive: true, force: true }),
    /** For the job that unfreezes: the engine starts it for a frozen space only. */
    freeze: async () => {
      const args = { space: toko, withoutBackup: false };
      const freeze = { op: "job-start", type: "space-freeze", args, spaces: "*" as const };
      const frozen = await runJob(context, ((await call(freeze)) as { id: string }).id);
      if (frozen.status !== "ok") throw new Error(`space-freeze: ${frozen.error}`);
    },
    /** A space is only removed without databases. */
    clearDatabases: async () => {
      await updateDatabases({ paths: spacePaths(env.paths, toko), sys: fake.sys }, () => []);
    },
    /** As if a move of "kedai" from main had stopped after the app got its new space. */
    interruptMove: () => {
      const file = appPaths(env.paths, "kedai").registration;
      const registration = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify({ ...registration, moving_from: "main" }));
    },
    close: () => env.cleanup(),
  };
}

// ---- What the browser reads --------------------------------------------------------------------
// The panel passes these answers on without reading them; the types are in panel/web/src/api.ts.

const text = z.string();
const orNull = text.nullable();
const release = z.object({ release: text, sha: text, at: text, title: text.optional() });
const deployment = release.extend({ result: text, error: text.optional() });
const browserApp = z.object({
  name: text,
  space: text,
  type: orNull,
  language: orNull,
  framework: orNull,
  repo: z.object({ id: z.number(), fullName: text }).nullable(),
  runtime: z.object({ lang: text, version: orNull }).nullable(),
  workers: z.array(text),
  domains: z.array(text),
  port: z.number().nullable(),
  health: orNull,
  memoryLimit: orNull,
  current: release.nullable(),
  previous: release.nullable(),
  lastDeploy: deployment.nullable(),
  failure: failureSchema.omit({ evidence: true }).nullable(),
  build: buildSchema.nullable(),
  movePending: z.boolean(),
  unit: z
    .object({
      active: text,
      sub: text,
      restarts: z.number(),
      memoryBytes: z.number().nullable(),
      cpuNs: z.number().nullable(),
      since: orNull,
    })
    .nullable(),
});
const browserDetail = browserApp.extend({
  history: z.array(deployment),
  failures: z.array(failureSchema),
});
const logLines = z.array(z.object({ time: text, priority: z.number(), message: text }));
const envKeys = z.object({
  keys: z.array(text),
  required: z.array(text),
  missing: z.array(text),
  locked: z.record(text, z.object({ id: text, name: text })),
});
const manifestCheck = z.object({
  problems: z.array(text),
  port: z.number().nullable(),
  runtime: z.object({ lang: text, version: orNull, installed: z.boolean() }).nullable(),
});
const appDomain = z.object({ domain: text, app: text });
const dnsStatus = z.object({
  configured: z.literal(true),
  originIp: text,
  zones: z.array(
    z.object({
      name: text,
      status: text,
      ssl: orNull,
      origin: z.object({ kind: z.enum(["missing", "foreign", "here", "elsewhere"]), ip: orNull }),
      domains: z.array(
        appDomain.extend({
          state: z.enum(["ok", "create", "fix", "adopt", "conflict"]),
          reason: orNull,
        }),
      ),
    }),
  ),
  outside: z.array(appDomain),
  manual: z.array(appDomain),
  zoneNames: z.array(text).nullable(),
});
const originPlan = z.object({
  moves: z.array(
    z.object({
      zoneId: text,
      zone: text,
      recordId: text,
      from: text,
      to: text,
      apps: z.array(text),
    }),
  ),
  notHere: z.array(text),
  missingCertificates: z.array(text),
});
const dnsSetup = z.object({
  zones: z.array(z.object({ name: text, status: text })),
  originIp: text,
});
const backupStatus = z.object({
  configured: z.literal(true),
  endpointHost: text,
  bucket: text,
  region: text,
  publicKey: text,
  includeEnv: z.boolean(),
  retention: z.object({ daily: z.number(), weekly: z.number(), monthly: z.number() }),
  nextRunAt: orNull,
  lastRun: z.object({ at: text, ok: z.boolean() }).nullable(),
  apps: z.array(
    z.object({
      name: text,
      planned: z.boolean(),
      reason: orNull,
      last: z.object({ at: text, ok: z.boolean() }).nullable(),
      unlisted: z.array(text),
    }),
  ),
});
const backupFiles = z.array(z.object({ key: text, file: text, at: text, bytes: z.number() }));
const checks = z.array(
  z.object({
    name: text,
    status: z.enum(["ok", "warn", "fail", "skip"]),
    label: text,
    fix: text.optional(),
  }),
);
const version = z.object({ version: orNull, commit: orNull, latest: orNull });
const okTrue = z.object({ ok: z.literal(true) });
/** Neither the panel nor the browser looks at the answer. */
const unread = z.unknown();

// ---- The tables ---------------------------------------------------------------------------------

type Row = {
  op: string;
  schemas: z.ZodType[];
  args: (names: Names) => Record<string, unknown>;
  /** Tells rows of one operation apart. */
  about: string;
  /** As a manager's request about the whole server, for operations that do both. */
  server: boolean;
  /** For the main space, which has no connections here. */
  main: boolean;
};
const row = (
  op: string,
  schemas: z.ZodType | z.ZodType[],
  args: Row["args"] | Record<string, unknown> = {},
  { about = "", server = false, main = false } = {},
): Row => ({
  op,
  schemas: [schemas].flat(),
  args: typeof args === "function" ? args : () => args,
  about,
  server,
  main,
});
const about = (what: string) => ({ about: what });
const WHOLE = { about: "whole server", server: true };
const kedai = { name: "kedai" };
const baru = { name: "baru" };
const LIST = [listedAppsSchema, agentAppListSchema, z.array(browserApp)];

/** In this order, because later ones change what earlier ones read. */
const ROWS: Row[] = [
  row("app-register", deployKeySchema, { ...baru, port: 4500 }),
  row("list", LIST),
  row("list", LIST, {}, WHOLE),
  row("status", browserDetail, kedai),
  row("status", browserDetail, baru, about("not deployed")),
  row("builds-watch", buildsWatchSchema),
  row("app-build", appBuildSchema, kedai),
  row("list", LIST, {}, about("with a failed build")),
  row("status", browserDetail, kedai, about("with a failed build")),
  row("app-certificates", appCertificatesSchema, kedai),
  row("logs", logLines, { ...kedai, lines: 200 }),
  row("env-keys", envKeys, kedai),
  row("env-set-many", envChangeSchema, { ...kedai, values: { B: "dua" } }),
  row("env-set-many", envChangeSchema, { ...baru, values: { B: "dua" } }, about("not deployed")),
  row("env-unset", envChangeSchema, { ...kedai, key: "B", restart: true }),
  row("manifest-check", manifestCheck, {
    manifest: helpers.nodeManifest("baru", { port: 4500, domains: ["baru.example.com"] }),
  }),
  row("restart", unread, kedai),
  row("rollback", unread, kedai),
  row("space-list", spaceListSchema),
  row("space-usage", spaceUsageSchema),
  row("space-usage", spaceUsageSchema, {}, WHOLE),
  row("job-list", z.array(jobSchema)),
  row("job-get", chunkSchema, ({ done }) => ({ id: done, offset: 0 })),
  row("job-stop", jobSchema, ({ running }) => ({ id: running })),
  row("dns-status", [configuredSchema, dnsStatus]),
  row("dns-test", connectionTestSchema),
  row("dns-setup", dnsSetup, { token: "token-cloudflare", originIp: IP }),
  row("dns-origin-plan", originPlan),
  row("domain-check", domainCheckSchema, { domain: "kedai.example.com" }),
  row("domain-mode", domainModeSchema, { domain: "kedai.example.com", mode: "manual" }),
  row("dns-status", [configuredSchema, dnsStatus], {}, about("with a manual domain")),
  row("backup-status", [configuredSchema, backupStatus]),
  row("backup-status", configuredSchema, {}, { about: "never connected", main: true }),
  row("backup-list", backupFiles, kedai),
  row("backup-header", z.object({ header: text }), { ...kedai, key: KEY }),
  row("backup-test", connectionTestSchema),
  row("backup-setup", okTrue, { storage: STORAGE, publicKey: null }),
  row("github-status", githubStatusSchema),
  row("github-repos", githubReposSchema),
  row("github-inspect", githubInspectionSchema, { repo: REPO }),
  row("github-runs", githubProgressSchema, kedai),
  row("app-rotate-key", deployKeySchema, baru),
  row("app-rotate-key", deployKeySchema, kedai, about("bound to a repository")),
  row("runtime-list", runtimesSchema),
  row("checks", checks),
  row("version", version),
  row("panel-doors", panelDoorsSchema),
  row("panel-domain", panelDoorsSchema, { domain: "panel.example.com" }),
  row("panel-ip", panelDoorsSchema, { open: false }),
  row("panel-access", panelDoorsSchema, { teamDomain: "tim", aud: "a".repeat(64) }),
  row("panel-tunnel", panelDoorsSchema, { open: false }),
  row("space-move-plan", movePlanSchema, { ...kedai, to: "main" }),
  row("space-domain-allow", unread, ({ toko }) => ({ domain: "a.example.org", space: toko })),
  row("space-domain-disallow", unread, ({ toko }) => ({ domain: "a.example.org", space: toko })),
  row("space-create", savedSpaceSchema, { name: "Ruang Baru", limits: null }),
  row("space-update", savedSpaceSchema, ({ toko }) => ({ space: toko, name: "Toko Lama" })),
  row("space-limits", unread, ({ toko }) => ({
    limits: { [toko]: { memoryMb: 256, diskMb: 1024 } },
  })),
  row("space-list", spaceListSchema, {}, about("with limits")),
  row("db-services", servicesSchema),
  row("db-list", databaseListSchema),
  row("db-get", databaseViewSchema, { id: CREATED_DB }),
  row("db-name", databaseNameSchema, { engine: "postgres", name: "toko" }),
  row("db-update", databaseViewSchema, { id: CREATED_DB, name: "toko lama" }),
  row("db-test", databaseTestSchema, { id: CREATED_DB }),
  row("db-test", databaseTestSchema, { connection: CONNECTION }, about("not yet connected")),
  row("db-link", databaseChangeSchema, { id: CREATED_DB, app: "kedai", variables: VARIABLES }),
  row("env-keys", envKeys, kedai, about("with a database")),
  row("db-overview", overviewSchema, {}, WHOLE),
  row("db-reveal", revealSchema, { id: CREATED_DB }),
  row("db-unlink", databaseChangeSchema, { id: CREATED_DB, app: "kedai", keepValues: false }),
  row("db-limit", managedDatabaseSchema, { id: CREATED_DB, limit: 10 }, { server: true }),
  row("db-create", databaseChangeSchema, { engine: "postgres", name: "baru" }),
  row("db-connect", databaseChangeSchema, {
    name: "arsip",
    connection: CONNECTION,
    backup: false,
  }),
  row("db-health", databaseHealthSchema, {}, WHOLE),
  row("db-backup-list", databaseBackupFilesSchema, { id: CREATED_DB }),
  row("db-backup-header", z.object({ header: text }), { id: CREATED_DB, key: DB_KEY }),
  row("db-forget", forgottenSchema, { id: CONNECTED_DB }),
  row("github-disconnect", githubDisconnectSchema),
  row("github-status", githubStatusSchema, {}, about("disconnected")),
  row("github-start", githubStartSchema, { owner: null, returnUrl: CALLBACK }),
  row("github-finish", githubStatusSchema, ({ code, state }) => ({ code, state })),
  row("dns-disconnect", dnsDisconnectSchema),
  row("dns-status", configuredSchema, {}, about("disconnected")),
  row("backup-disconnect", backupDisconnectSchema),
  row("backup-status", configuredSchema, {}, about("disconnected")),
];

type JobRow = {
  type: string;
  name?: string;
  args?: (names: Names) => Record<string, unknown>;
  fileKey?: string;
  server?: boolean;
  prepare?: (world: World) => Promise<void>;
};
const spaceArgs = ({ toko }: Names) => ({ space: toko, withoutBackup: false });
const JOBS: JobRow[] = [
  { type: "db-install", args: () => ({ engine: "postgres", consent: true }), server: true },
  { type: "db-uninstall", args: () => ({ engine: "postgres" }), server: true },
  { type: "db-tools", args: () => ({ tool: "mariadb-client" }) },
  { type: "db-tools", args: () => ({ version: 18 }), server: true },
  { type: "db-remove", args: () => ({ id: CREATED_DB, name: "toko lama", withoutBackup: true }) },
  { type: "db-backup", args: () => ({ id: CREATED_DB }) },
  { type: "db-verify", args: () => ({ id: CREATED_DB, key: DB_KEY }), fileKey: FILE_KEY },
  { type: "db-restore", args: () => ({ id: CREATED_DB, key: DB_KEY }), fileKey: FILE_KEY },
  { type: "db-import", args: () => ({ id: CREATED_DB, upload: "0".repeat(32) }) },
  { type: "db-switch", args: () => ({ id: CREATED_DB, database: "toko_0" }) },
  { type: "db-password", args: () => ({ id: CREATED_DB }) },
  { type: "app-exec", name: "kedai", args: () => COMMAND.args },
  { type: "app-remove", name: "kedai", args: () => ({ purge: false, removeSecrets: false }) },
  { type: "github-setup", name: "kedai", args: () => ({ repo: REPO, manifest: {} }) },
  { type: "dns-sync" },
  { type: "dns-sync", name: "kedai" },
  { type: "dns-origin", args: () => ({ force: false }) },
  { type: "backup-now" },
  { type: "backup-now", name: "kedai" },
  { type: "backup-verify", name: "kedai", args: () => ({ key: KEY }), fileKey: FILE_KEY },
  {
    type: "backup-restore",
    name: "kedai",
    args: () => ({ key: KEY, withEnv: false }),
    fileKey: FILE_KEY,
  },
  { type: "runtime-add", args: () => ({ lang: "node", version: "22" }), server: true },
  { type: "runtime-update", args: () => ({ lang: "node", version: "24" }), server: true },
  { type: "runtime-remove", args: () => ({ lang: "node", version: "22" }), server: true },
  // By a member of both spaces. A manager who empties a frozen space asks as the server.
  { type: "app-move", name: "kedai", args: () => ({ to: "main" }) },
  { type: "space-freeze", args: spaceArgs, server: true },
  { type: "space-unfreeze", args: spaceArgs, server: true, prepare: ({ freeze }) => freeze() },
  {
    type: "space-remove",
    args: spaceArgs,
    server: true,
    prepare: ({ clearDatabases }) => clearDatabases(),
  },
];

const isKnownJob = (type: string): boolean => {
  try {
    jobScope(type, null);
    return true;
  } catch {
    return false;
  }
};

// ---- Comparing shapes ---------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const kindOf = (value: unknown) => (Array.isArray(value) ? "array" : typeof value);

/** Free contents, not columns: a deploy.json, or a GitHub App manifest. */
const FREE = /(^|\.)(manifest|deployJson)$/;

/**
 * What is different in the shape of the fake answer: columns the engine does not send, columns it always sends that are
 * missing, and values of another kind. null and an empty list fit everything.
 */
function differences(fake: unknown, real: unknown[], at = ""): string[] {
  const seen = real.filter((value) => value !== null && value !== undefined);
  if (fake === null || seen.length === 0 || FREE.test(at)) return [];
  const kinds = [...new Set(seen.map(kindOf))];
  if (!kinds.includes(kindOf(fake))) return [`${at || "answer"}: ${kindOf(fake)}, not ${kinds}`];
  if (Array.isArray(fake)) return fake.flatMap((item) => differences(item, seen.flat(), `${at}[]`));
  if (!isObject(fake)) return [];
  const objects = seen.filter(isObject);
  const names = [...new Set([...Object.keys(fake), ...objects.flatMap(Object.keys)])];
  return names.flatMap((name) => {
    const place = at === "" ? name : `${at}.${name}`;
    const have = objects.filter((object) => name in object);
    if (!(name in fake))
      return have.length === objects.length ? [`${place}: missing in the fake`] : [];
    if (have.length === 0) return [`${place}: not sent by the engine`];
    return differences(
      fake[name],
      have.map((object) => object[name]),
      place,
    );
  });
}

/** Columns the fake agent sends on purpose although the engine does not: they must stop at the panel. */
const PLANTED = new Set(["[].secret", "[].apps[].env"]);

/**
 * Columns that a schema names but the engine did not send, or whose value it replaced: a default or a catch hides both.
 * `z.optional` without a default is a column that may be absent.
 */
function hidden(schema: z.ZodType, value: unknown, at = "answer"): string[] {
  const { def } = schema as unknown as {
    def: { type: string; innerType?: z.ZodType; element?: z.ZodType; shape?: object };
  };
  const inner = def.innerType as z.ZodType;
  switch (def.type) {
    case "default":
      return value === undefined ? [`${at}: not sent`] : hidden(inner, value, at);
    case "catch":
      return inner.safeParse(value).success ? hidden(inner, value, at) : [`${at}: replaced`];
    case "optional":
    case "nullable":
      return value === undefined || value === null ? [] : hidden(inner, value, at);
    case "array":
      return (value as unknown[]).flatMap((item) =>
        hidden(def.element as z.ZodType, item, `${at}[]`),
      );
    case "object":
      return Object.entries(def.shape ?? {}).flatMap(([name, column]) =>
        hidden(column, (value as Record<string, unknown>)[name], `${at}.${name}`),
      );
    default:
      return [];
  }
}

/** Kept for engines before 0.6, or sent only sometimes. */
const MAY_BE_HIDDEN: string[] = [];

type World = Awaited<ReturnType<typeof openEngine>>;
const spacesOf = (op: string, server: boolean, { toko }: Names) => {
  if (server || OPERATION_SCOPES[op] === "server") return "*";
  // Whoever moves an app is in both spaces.
  return OPERATION_SCOPES[op] === "move" ? ["main", toko] : [toko];
};

const requestOf = ({ op, args, server, main }: Row, names: Names): AgentRequest => ({
  op,
  ...args(names),
  spaces: main ? ["main"] : spacesOf(op, server, names),
});

describe("answers of the real engine", () => {
  let world: World;
  /** By row; an Error is an answer too. */
  const answers = new Map<Row, unknown>();
  beforeAll(async () => {
    world = await openEngine();
    for (const each of ROWS) {
      const answer = await world.call(requestOf(each, world.names)).catch((error) => error);
      answers.set(each, answer);
      if (each.op === "github-start") world.names.state = (answer as { state: string }).state;
    }
  }, 60_000);
  afterAll(() => world?.close());

  const titled = <T>(rows: T[], title: (row: T) => string) =>
    rows.map((each) => [title(each), each] as const);
  const operations = titled(ROWS, ({ op, about }) => (about === "" ? op : `${op}, ${about}`));

  it.each(operations)("%s: the panel can read it", (_title, each) => {
    const answer = answers.get(each);
    if (answer instanceof Error) throw answer;
    for (const schema of each.schemas) {
      expect(schema.safeParse(answer).error?.issues ?? []).toEqual([]);
      expect(hidden(schema, answer).filter((column) => !MAY_BE_HIDDEN.includes(column))).toEqual(
        [],
      );
    }
  });

  it("the answers have something in them to compare", () => {
    const first = (op: string) => answers.get(ROWS.find((each) => each.op === op) as Row);
    const list = first("list") as { name: string; current: unknown; previous: unknown }[];
    expect(list).toMatchObject([
      { name: "baru", space: world.names.toko, current: null },
      { name: "kedai", current: { sha: "abcdef3" }, previous: { sha: "abcdef2" } },
    ]);
    // Optional columns: the schemas accept an answer without them, so a new name for one would not be noticed.
    expect(list).toMatchObject([{}, { current: { title: TITLE }, lastDeploy: { title: TITLE } }]);
    expect(first("status")).toMatchObject({ history: [{}, { title: TITLE }] });
    expect(first("checks")).toContainEqual(expect.objectContaining({ fix: expect.any(String) }));
    for (const op of ["logs", "job-list", "backup-list", "checks", "github-repos", "space-usage"])
      expect([op, (first(op) as unknown[]).length > 0]).toEqual([op, true]);
    expect(first("dns-status")).toMatchObject({ zones: [{ domains: [{ app: "kedai" }] }] });
    expect(first("github-inspect")).toMatchObject({ database: { variables: [] } });
    expect(first("db-list")).toMatchObject({ databases: [{ name: "toko" }, { name: "lama" }] });
    expect(first("github-runs")).toMatchObject({
      pull: { state: "merged" },
      run: { step: "Build" },
    });
    expect(first("builds-watch")).toEqual([{ space: world.names.toko, problem: null }]);
    expect(first("app-build")).toMatchObject({
      build: { id: 1, status: "failed" },
      failure: {
        step: "Build",
        run: { id: 1 },
        evidence: ["npm error code E404", "Process completed with exit code 1."],
      },
    });
    expect(first("space-list")).toMatchObject([
      { id: "main", server: { memoryMb: 4000 }, suggested: {} },
      { apps: [{ name: "baru" }, { name: "kedai" }] },
    ]);
    expect(first("runtime-list")).toMatchObject({
      installed: [{ lang: "node", version: "24", apps: ["kedai", "portal"] }],
      available: expect.arrayContaining([{ lang: "node", version: "24" }]),
    });
  });

  it("the fake agent of the other tests answers in the same shape", async () => {
    const { state, jobIds } = makeSharedPanel();
    const names = { toko: TOKO, done: jobIds.toko, running: jobIds.toko, code: "x", state: "x" };
    const found: string[] = [];
    for (const each of ROWS) {
      const title = `${each.op}${each.about && ` (${each.about})`}`;
      const fake = state.answers[each.op] as ((request: AgentRequest) => unknown) | undefined;
      if (fake === undefined) {
        found.push(`${title}: no answer`);
        continue;
      }
      // All answers of this operation together: a column may be sent in some of them only.
      const real = ROWS.filter(({ op }) => op === each.op).map((other) => answers.get(other));
      const answer = await fake({ actor: "budi", ...requestOf(each, names) });
      for (const difference of differences(answer, real))
        if (!PLANTED.has(difference.split(":")[0] ?? "")) found.push(`${title}: ${difference}`);
    }
    expect([...new Set(found)]).toEqual([]);
  });

  for (const { type, name, args, fileKey, server = false, prepare } of JOBS)
    it(`job ${type}${name ? ` for ${name}` : ""}`, async () => {
      world.forgetJobs();
      await prepare?.(world);
      world.forgetJobs();
      const request = (names: Names): AgentRequest => ({
        op: "job-start",
        type,
        ...(name === undefined ? {} : { name }),
        args: args?.(names) ?? {},
        ...(fileKey === undefined ? {} : { fileKey }),
        spaces: server ? "*" : type === "app-move" ? ["main", names.toko] : [names.toko],
      });
      const answer = await world.call(request(world.names));
      expect(jobSchema.parse(answer)).toMatchObject({ type, status: "running" });
      expect(hidden(jobSchema, answer)).toEqual([]);
      const start = makeSharedPanel().state.answers["job-start"] as (r: AgentRequest) => unknown;
      const fake = start(request({ ...world.names, toko: TOKO }));
      expect(differences(fake, [answer])).toEqual([]);
      // Both in no space: a job of the server, and a move, which is between two spaces.
      const nowhere = server || type === "app-move";
      expect([fake, answer].map((job) => (job as Job).space === null)).toEqual([nowhere, nowhere]);
    });
});

describe("the tables are complete", () => {
  const files = fs
    .readdirSync(new URL("../src", import.meta.url), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"));
  const source = files
    .map((file) => fs.readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"))
    .join("\n")
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  const literals = new Set([...source.matchAll(/"([a-z]+(?:-[a-z]+)*)"/g)].map(([, name]) => name));

  it("every operation of the engine that the panel names has a row", () => {
    // Only the name of an activity in the panel: it asks for "env-set-many".
    const notAsked = ["env-set"];
    const named = Object.keys(OPERATION_SCOPES).filter((op) => literals.has(op));
    const asked = named.filter((op) => !notAsked.includes(op)).sort();
    const rows = new Set(["job-start", ...ROWS.map(({ op }) => op)]);
    expect(asked).toEqual([...rows].sort());
  });

  it("the engine knows every operation that the panel asks for", () => {
    const asked = [...source.matchAll(/\bop: "([a-z-]+)"/g)].map(([, op]) => op as string);
    expect(asked.length).toBeGreaterThan(30);
    expect(asked.filter((op) => !Object.hasOwn(OPERATION_SCOPES, op))).toEqual([]);
  });

  it("every kind of job that the panel starts has a row, and the engine knows it", () => {
    const written = [...source.matchAll(/\btype: "([a-z]+-[a-z-]+)"/g)].map(([, type]) => type);
    // Made from the action in the address or in the body.
    expect(source).toMatch(/type: `runtime-\$\{action\}`/);
    expect(source).toMatch(/const type = `space-\$\{action\}`/);
    const rows = new Set(JOBS.map(({ type }) => type));
    expect(written.filter((type) => !rows.has(type as string))).toEqual([]);
    // dns-sync and backup-now come from one helper.
    expect([...rows].filter((type) => !isKnownJob(type))).toEqual([]);
  });
});

describe("the pages with the real engine behind them", () => {
  let world: World;
  beforeAll(async () => {
    world = await openEngine();
    await world.call({ op: "app-register", name: "baru", port: 4500, spaces: [world.names.toko] });
  }, 60_000);
  afterAll(() => world?.close());

  const PAGES = [
    "overview",
    "jobs",
    "jobs/JOB",
    "usage",
    "dns",
    "dns/origin",
    "backup",
    "backup/kedai",
    `backup/kedai/header?key=${encodeURIComponent(KEY)}`,
    "connections",
    "github",
    "github/repos",
    `github/repos/${REPO}`,
    "runtimes",
    "apps/kedai",
    "apps/baru",
    "apps/kedai/logs",
    "apps/kedai/env",
    "apps/kedai/github",
    "apps/kedai/build",
    "databases",
    "databases/name?engine=postgres&name=toko",
    "databases/dtoko0001",
  ];
  const MANAGER_PAGES = ["spaces", "doors", "checks", "version", "databases/overview"];

  /** budi is in "Toko Budi" only; admin, the first account, is in main and here in "Toko Budi" too. */
  async function openPanel() {
    const agent: Agent = { call: <T>(request: AgentRequest) => world.call(request) as Promise<T> };
    const stats = {
      hostname: "server-uji",
      uptimeSeconds: 1,
      load: [0, 0, 0] as [number, number, number],
      cpus: 2,
      memory: { totalBytes: 2e9, availableBytes: 1e9 },
      swap: { totalBytes: 0, freeBytes: 0 },
      disk: { totalBytes: 4e10, availableBytes: 2e10 },
      updatesPending: null,
      rebootRequired: false,
    };
    const panel = makePanel({ agent, readStats: () => stats });
    expect((await panel.send("GET", "/api/spaces")).status).toBe(200);
    const { toko } = world.names;
    panel.store.setMembership(panel.store.findUser("admin")?.id ?? 0, toko);
    panel.addUser("budi", { role: "member", space: toko });
    return { panel, budi: panel.signIn("budi"), toko };
  }

  it("every page opens for a member and for a manager", async () => {
    const { panel, budi, toko } = await openPanel();
    const failed: unknown[] = [];
    for (const [session, pages] of [
      [budi, PAGES],
      [panel.token, [...PAGES, ...MANAGER_PAGES]],
    ] as const)
      for (const page of pages) {
        const address = `/api/${page.replace("JOB", world.names.done)}`;
        const { status, body } = await panel.send("GET", address, {}, session, toko);
        if (status !== 200) failed.push([page, status, body]);
      }
    expect(failed).toEqual([]);
  });

  it("the overview has the deployed and the undeployed app, and the DNS page the server's address", async () => {
    const { panel, budi } = await openPanel();
    const { body } = await panel.send("GET", "/api/overview", {}, budi);
    expect(body.apps).toMatchObject([
      { name: "baru", current: null },
      { name: "kedai", current: { sha: "abcdef3" } },
    ]);
    const dns = await panel.send("GET", "/api/dns", {}, budi);
    expect(dns.body).toMatchObject({ configured: true, serverIp: IP });
  });

  it("a member of both spaces sees the plan, moves the app, and follows the job", async () => {
    const { panel, budi, toko } = await openPanel();
    const plan = () => panel.send("GET", "/api/apps/kedai/move-plan?to=main", {}, budi);
    expect((await plan()).status).toBe(404);
    panel.store.setMembership(panel.store.findUser("budi")?.id ?? 0, "main");
    expect(await plan()).toMatchObject({ status: 200, body: { diskOk: true, deployed: true } });
    const there = await panel.send("GET", `/api/apps/kedai/move-plan?to=${toko}`, {}, budi);
    expect(there).toEqual({ status: 424, body: { error: "aplikasi sudah berada di ruang itu" } });

    world.forgetJobs();
    const body = { to: "main", code: panel.code("budi") };
    const moved = await panel.send("POST", "/api/apps/kedai/move", body, budi);
    expect(moved).toMatchObject({ status: 200, body: { job: { type: "app-move", space: null } } });
    const { id } = moved.body.job as Job;
    expect((await panel.send("GET", `/api/jobs/${id}`, {}, budi)).status).toBe(200);
    for (const space of [toko, "main"])
      expect((await panel.send("GET", "/api/jobs", {}, budi, space)).body).toMatchObject([{ id }]);

    // Interrupted, asked for again: the panel leaves it to the engine.
    world.forgetJobs();
    world.interruptMove();
    const again = { to: toko, code: panel.code("budi") };
    const resumed = await panel.send("POST", "/api/apps/kedai/move", again, budi);
    expect(resumed).toMatchObject({ status: 200, body: { job: { target: "kedai" } } });

    // Someone who is in one of the two does not see it.
    panel.addUser("sari", { role: "member", space: toko });
    const sari = panel.signIn("sari");
    const { id: last } = resumed.body.job as Job;
    expect((await panel.send("GET", `/api/jobs/${last}`, {}, sari)).status).toBe(404);
    expect((await panel.send("GET", "/api/jobs", {}, sari)).body).toEqual([]);
  });
});
