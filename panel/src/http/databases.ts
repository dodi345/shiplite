import { z } from "zod";
import { AgentError, type AgentRequest, NoAnswer } from "../agent.js";
import { ENV_KEY_RE, restartText } from "./apps.js";
import {
  codeOf,
  envChangeSchema,
  isNotFound,
  NO_APP,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  parseAnswer,
  Refused,
  readBody,
  reservedNameProblem,
  type Tools,
} from "./context.js";
import { fileKeySchema } from "./infra.js";
import { route } from "./scopes.js";
import { createShare } from "./share.js";
import { GONE, UPLOAD_RE, UploadProblem } from "./uploads.js";

// Databases. The engine owns the list and the passwords; the panel stores nothing of them. A password in a request goes to
// the agent only (context.ts hides it in error texts), and the one answer that has a password is that of `db-reveal`.

/** The route of an upload (app.ts): the only one that takes a file. */
export const UPLOAD_PATH = /^\/api\/databases\/[^/]+\/import\/upload$/;
const DATABASE_ID_RE = /^d[a-z0-9]{8}$/;
/** One text for a database that does not exist and one of another space. */
export const NO_DATABASE = "Database tidak ditemukan.";
/** A test holds one of the 16 connections of the agent for up to about 18 seconds. */
const MAX_TESTS = 4;
const TESTS_BUSY = "Masih ada tes koneksi yang berjalan. Coba lagi sebentar lagi.";
const TOOLS_UNKNOWN = "Alat database di server belum dapat diperiksa. Coba lagi nanti.";
const BAD_ENGINE = "Jenis database tidak valid.";
const BAD_REQUEST = "Isian database tidak valid.";
const BAD_BACKUP = "Berkas cadangan atau kuncinya tidak valid.";
const NO_PREVIOUS = "Database sebelumnya itu tidak ada.";
const NOT_CREATED = "Impor hanya untuk database yang dibuat Shiplite di server ini.";
const BAD_VARIABLES =
  "Variabel database tidak valid. Nama variabel hanya boleh berisi huruf, angka, dan _, serta tidak diawali angka.";

/** The engines that Shiplite installs and creates databases in; a connected database may also be MySQL. */
const serviceEngine = z.enum(["postgres", "mariadb"]);
const anyEngine = z.enum(["postgres", "mariadb", "mysql"]);
const LABELS = { postgres: "PostgreSQL", mariadb: "MariaDB", mysql: "MySQL" };

const port = z.number().int().min(1).max(65535);
const tls = z.enum(["off", "verify", "unverified"]);
const ca = z
  .string()
  .max(32 * 1024)
  .nullish();
const connectionSchema = z.union([
  z.object({ url: z.string().min(1).max(4096), tls: tls.optional(), ca }),
  z.object({
    engine: anyEngine,
    host: z.string().min(1).max(255),
    port,
    database: z.string().min(1).max(128),
    user: z.string().min(1).max(128),
    password: z.string().max(1024),
    tls,
    ca: z
      .string()
      .max(32 * 1024)
      .nullable(),
    options: z.string().max(1024),
  }),
]);

const part = z.enum(["connection", "host", "port", "database", "user", "password", "url"]);
const variables = z
  .array(
    z.object({
      name: z.string().regex(ENV_KEY_RE),
      part,
      scheme: z
        .string()
        .max(40)
        .regex(/^[a-z][a-z0-9+.-]*$/)
        .optional(),
    }),
  )
  .min(1)
  .max(200);

const displayName = z.string().trim().min(1).max(64);
/** An app to link at once, with the variables to fill. */
const optionalLink = {
  app: z.string().optional(),
  variables: variables.optional(),
  replace: z.boolean().optional(),
};

const createSchema = z.object({ engine: serviceEngine, name: displayName, ...optionalLink });
const connectSchema = z.object({
  name: displayName,
  connection: connectionSchema,
  backup: z.boolean(),
  ...optionalLink,
});
const testSchema = z.object({ connection: connectionSchema });
const linkSchema = z.object({ app: z.string(), variables, replace: z.boolean().optional() });
const unlinkSchema = z.object({ keepValues: z.boolean() });
const updateSchema = z
  .object({ name: displayName.optional(), backup: z.boolean().optional() })
  .refine(({ name, backup }) => name !== undefined || backup !== undefined);
const limitSchema = z.object({ limit: z.number().int().min(1).max(40) });
const toolSchema = z.object({ tool: z.enum(["postgresql-client-16", "mariadb-client"]) });
/** Client programs for a PostgreSQL server that is newer than the one of Ubuntu. */
const newerToolSchema = z.object({ version: z.union([z.literal(17), z.literal(18)]) });
/** Part of `db-overview`; an older engine does not have it. */
const newerToolsSchema = z.object({
  tools: z.object({ "17": z.boolean(), "18": z.boolean() }).optional(),
});
const NEWER_TOOLS_MS = 3_000;
const importSchema = z.union([
  z.object({ upload: z.string().regex(UPLOAD_RE), connection: z.undefined().optional() }),
  z.object({ connection: connectionSchema, upload: z.undefined().optional() }),
]);
const installSchema = z.object({ consent: z.boolean() });
const removeSchema = z.object({ name: z.string(), withoutBackup: z.boolean() });
const verifySchema = z.object({ key: z.string(), fileKey: fileKeySchema });
const restoreSchema = verifySchema
  .extend({ connection: connectionSchema.optional(), as: displayName.optional() })
  // A removed database becomes a new one here; only an existing one can be restored into a connection.
  .refine(({ connection, as }) => connection === undefined || as === undefined);
const previousSchema = z.object({
  database: z.string().min(1).max(128),
  /** As in the list: two on different servers can have the same name. */
  until: z.string().min(1).max(40).optional(),
});

/** The only form of a backup of the database `id`; `id` has been checked before. */
const isDatabaseKey = (id: string, key: string) =>
  new RegExp(`^databases/${id}/\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z\\.tar\\.gz\\.spb$`).test(
    key,
  );

// ---- Answers of the agent ------------------------------------------------------------------------
// Read column by column, so that nothing else passes: no password, and no figure that is only for managers.

const viewShape = {
  id: z.string(),
  name: z.string(),
  origin: z.enum(["created", "connected"]),
  engine: anyEngine,
  local: z.boolean(),
  tls,
  backup: z.boolean(),
  connectionLimit: z.number().nullable(),
  connections: z.number().nullable(),
  bytes: z.number().nullable(),
  createdAt: z.string(),
  /** Only when it had to go and is still there: why. It can then be removed again or forgotten, and nothing else. */
  removalProblem: z.string().optional(),
  /** Apps that are not linked, but still have its user (or one of `previous`) in their variables. */
  unlinkedUsers: z.array(z.string()).optional(),
  links: z.array(
    z.object({
      app: z.string(),
      variables: z.array(z.object({ name: z.string(), part, scheme: z.string().optional() })),
    }),
  ),
};
const backupResult = z.object({
  ok: z.boolean(),
  at: z.string(),
  key: z.string().nullable(),
  bytes: z.number().nullable(),
  error: z.string().nullable(),
  warnings: z.array(z.string()),
  lastSuccessAt: z.string().nullable(),
});
export const databaseViewSchema = z.object({
  ...viewShape,
  host: z.string(),
  port: z.number(),
  database: z.string(),
  user: z.string(),
  /**
   * Databases it was switched away from, oldest last. keptFor: its time is over and nobody can go back to it, but these
   * apps still have its user in their variables.
   */
  previous: z
    .array(
      z.object({
        database: z.string(),
        /** host:port, to tell two of the same name apart. */
        server: z.string().optional(),
        until: z.string(),
        keptFor: z.array(z.string()).optional(),
      }),
    )
    .default([]),
  lastBackup: backupResult.nullable().default(null),
});
/** For managers: without address, database name and user, and of the links only the apps. */
export const managedDatabaseSchema = z.object({
  ...viewShape,
  links: z.array(z.object({ app: z.string() })),
  /** Only how it went; a key names a file. */
  lastBackup: z.object({ ok: z.boolean(), at: z.string() }).nullable().default(null),
});

const serviceShape = {
  engine: serviceEngine,
  state: z.enum(["absent", "ours", "existing", "blocked"]),
  product: anyEngine,
  version: z.string().nullable(),
  port: z.number().nullable(),
  running: z.boolean(),
  problem: z.string().nullable(),
};
export const servicesSchema = z.object({ services: z.array(z.object(serviceShape)) });
export const overviewSchema = z.object({
  services: z.array(
    z.object({
      ...serviceShape,
      memoryMb: z.number().nullable(),
      memoryBytes: z.number().nullable().optional(),
      databases: z.number(),
      estimate: z
        .object({ availableMb: z.number(), afterMb: z.number(), needsConsent: z.boolean() })
        .nullable(),
    }),
  ),
  databases: z.array(managedDatabaseSchema.extend({ space: z.string() })),
  /** Are the client programs of these newer versions of PostgreSQL installed? */
  ...newerToolsSchema.shape,
  /** Ids of the spaces whose databases are missing above. */
  unreadable: z.array(z.string()).optional(),
});
export const databaseListSchema = z.object({ databases: z.array(databaseViewSchema) });
export const databaseNameSchema = z.object({ database: z.string() });
export const databaseChangeSchema = z.object({
  database: databaseViewSchema,
  restart: envChangeSchema.shape.restart.nullable(),
});
export const databaseTestSchema = z.union([
  z.object({ missing: z.enum(["postgresql-client-16", "mariadb-client"]) }),
  z.object({
    steps: z.array(
      z.object({
        step: z.enum(["address", "port", "login", "database", "create-table"]),
        ok: z.boolean(),
        ms: z.number(),
        problem: z.string().nullable(),
      }),
    ),
    server: z.object({ product: z.string(), version: z.string() }).nullable(),
    encrypted: z.boolean().nullable(),
  }),
]);
export const revealSchema = z.object({
  engine: anyEngine,
  host: z.string(),
  port: z.number(),
  database: z.string(),
  user: z.string(),
  password: z.string(),
  url: z.string(),
});
export const databaseBackupFilesSchema = z.array(
  z.object({ key: z.string(), file: z.string(), at: z.string(), bytes: z.number() }),
);
const backupHeaderSchema = z.object({ header: z.string() });
/** `note` = what stays on the server although it is forgotten. */
export const forgottenSchema = z.object({ ok: z.literal(true), note: z.string().optional() });

export function mountDatabases(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { agent, now, uploads } = deps;
  const log = deps.log ?? ((message: string) => console.log(`[panel] ${message}`));
  const { audit, agentCall, editableApp, refuseCode, refuseLocked, startJob } = tools;

  /**
   * The agent says "not found" for what is not in the space, whether it exists elsewhere or not. Its text tells a missing
   * app ("aplikasi tidak terdaftar") from a missing database.
   */
  const ask = async <T>(c: PanelContext, schema: z.ZodType<T>, request: AgentRequest) => {
    try {
      return parseAnswer(schema, await agentCall(c, request));
    } catch (error) {
      if (!isNotFound(error)) throw error;
      const ofApp = error instanceof Error && /^(?:aplikasi|app) /.test(error.message);
      throw new Refused(404, ofApp ? NO_APP : NO_DATABASE);
    }
  };

  /** Users whose test is running; one each. */
  const testing = new Set<number>();
  /** The place is held as long as the agent works on it, also if the browser has gone. */
  const runTest = async (c: PanelContext, request: AgentRequest) => {
    const user = c.get("user").id;
    if (testing.has(user) || testing.size >= MAX_TESTS) return c.json({ error: TESTS_BUSY }, 429);
    testing.add(user);
    try {
      return c.json(await ask(c, databaseTestSchema, request));
    } finally {
      testing.delete(user);
    }
  };

  const idOf = (c: PanelContext): string => {
    const id = c.req.param("id") ?? "";
    if (!DATABASE_ID_RE.test(id)) throw new Refused(404, NO_DATABASE);
    return id;
  };
  const view = (c: PanelContext, id: string) => ask(c, databaseViewSchema, { op: "db-get", id });

  /**
   * Also for a removed database that still has backups, which `db-get` does not know: the header of one of its backups
   * tells whether both are of this space.
   */
  const header = (c: PanelContext, id: string, key: string) =>
    ask(c, backupHeaderSchema, { op: "db-backup-header", id, key });

  /** A job about one database; the agent's "not found" is about the database, not about an app. */
  const startDatabaseJob = async (
    c: PanelContext,
    entry: { target: string; detail?: string | null },
    job: Parameters<Tools["startJob"]>[2],
  ) => {
    try {
      return c.json({ job: await startJob(c, entry, job) });
    } catch (error) {
      if (!isNotFound(error)) throw error;
      throw new Refused(404, NO_DATABASE);
    }
  };

  /**
   * The answer if this request may not link the app; null = it may, or there is none. `writes` = variables of the app are
   * written or removed, so the app must be unlocked, as for PUT /api/apps/:name/env.
   */
  const refuseApp = async (c: PanelContext, value: string | undefined, writes = true) => {
    if (value === undefined) return null;
    const { name, refused } = editableApp(c, value);
    if (refused) return refused;
    if (!(await tools.reachApp(c, name))) return c.json({ error: NO_APP }, 404);
    return writes ? refuseLocked(c, name) : null;
  };

  /** A change of a database; `detail` never has a value from the body. */
  const change = async <T>(
    c: PanelContext,
    action: string,
    target: string,
    detail: string | null,
    schema: z.ZodType<T>,
    request: AgentRequest,
    seen: (answer: T) => { target?: string; ok?: boolean; detail?: string | null } = () => ({}),
  ): Promise<T> => {
    let answer: T;
    try {
      answer = await ask(c, schema, request);
    } catch (error) {
      const reason = error instanceof Error ? error.message : null;
      audit(c, action, target, false, [detail, reason].filter(Boolean).join(" — "));
      throw error;
    }
    const after = seen(answer);
    audit(c, action, after.target ?? target, after.ok ?? true, after.detail ?? detail);
    return answer;
  };

  /** A change that may restart apps: the activity tells how that went. */
  const changeLinked = async (
    c: PanelContext,
    action: string,
    target: string,
    detail: string | null,
    request: AgentRequest,
  ) =>
    c.json(
      await change(c, action, target, detail, databaseChangeSchema, request, (answer) => {
        const { database, restart } = answer;
        if (restart === null) return { target: database.name };
        // Before it is noted or sent, as with a change of variables.
        if (restart.error !== undefined) restart.error = tools.maskSecrets(restart.error, request);
        return {
          target: database.name,
          ok: restart.ok,
          detail: [detail, restartText(restart)].filter(Boolean).join(": "),
        };
      }),
    );

  route(app, "space", "GET", "/api/databases", async (c) => {
    const [list, services] = await Promise.all([
      ask(c, databaseListSchema, { op: "db-list" }),
      ask(c, servicesSchema, { op: "db-services" }),
    ]);
    return c.json({ ...list, ...services });
  });

  route(app, "manager", "GET", "/api/databases/overview", async (c) =>
    c.json(await ask(c, overviewSchema, { op: "db-overview" })),
  );

  route(app, "space", "GET", "/api/databases/name", async (c) => {
    const engine = serviceEngine.safeParse(c.req.query("engine"));
    const name = displayName.safeParse(c.req.query("name"));
    if (!engine.success || !name.success) return c.json({ error: BAD_REQUEST }, 400);
    const request = { op: "db-name", engine: engine.data, name: name.data };
    return c.json(await ask(c, databaseNameSchema, request));
  });

  route(app, "space", "POST", "/api/databases", async (c) => {
    const body = await readBody(c);
    const reserved = reservedNames(body);
    if (reserved) return c.json({ error: reserved }, 400);
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: problemOf(parsed.error) }, 400);
    const refused = await refuseApp(c, parsed.data.app);
    if (refused) return refused;
    const { engine, name, app: linked } = parsed.data;
    const detail = [LABELS[engine], linked && `untuk ${linked}`].filter(Boolean).join(" ");
    return changeLinked(c, "db-create", name, detail, { op: "db-create", ...parsed.data });
  });

  route(app, "space", "POST", "/api/databases/connect", async (c) => {
    const body = await readBody(c);
    const reserved = reservedNames(body);
    if (reserved) return c.json({ error: reserved }, 400);
    const parsed = connectSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: problemOf(parsed.error) }, 400);
    const refused = await refuseApp(c, parsed.data.app);
    if (refused) return refused;
    const { name, app: linked } = parsed.data;
    const detail = linked === undefined ? null : `untuk ${linked}`;
    return changeLinked(c, "db-connect", name, detail, { op: "db-connect", ...parsed.data });
  });

  route(app, "space", "POST", "/api/databases/test", async (c) => {
    const parsed = testSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: BAD_REQUEST }, 400);
    return runTest(c, { op: "db-test", connection: parsed.data.connection });
  });

  /** Asked by the panel itself: the engine tells this only with matters of the server, and of those nothing else goes out. */
  const readNewerTools = async () => {
    try {
      const answer = await agent.call({ op: "db-overview", spaces: "*", actor: "panel" });
      return parseAnswer(newerToolsSchema, answer).tools ?? {};
    } catch (error) {
      // Its text can be about another space.
      log(`newer database tools: ${error instanceof Error ? error.message : String(error)}`);
      throw new AgentError(TOOLS_UNKNOWN);
    }
  };
  const newerTools = createShare<object>({ keepMs: NEWER_TOOLS_MS, now });
  // Which tools for a newer PostgreSQL are there, for whoever wants to import from one.
  route(app, "space", "GET", "/api/databases/tools", async (c) =>
    c.json(await newerTools.read("tools", readNewerTools)),
  );

  route(app, "space", "POST", "/api/databases/tools", async (c) => {
    const body = await readBody(c);
    const parsed = toolSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Alat database tidak valid." }, 400);
    const { tool } = parsed.data;
    const job = { type: "db-tools", args: { tool } };
    return c.json({ job: await startJob(c, { target: tool }, job) });
  });

  // Other packages than those of Ubuntu: a change of the server.
  route(app, "manager", "POST", "/api/databases/tools/newer", async (c) => {
    const body = await readBody(c);
    const parsed = newerToolSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Versi alat database tidak valid." }, 400);
    const target = `PostgreSQL ${parsed.data.version}`;
    const denied = refuseCode(c, "db-tools", target, codeOf(body));
    if (denied) return denied;
    return c.json({ job: await startJob(c, { target }, { type: "db-tools", args: parsed.data }) });
  });

  route(app, "manager", "POST", "/api/databases/services/:engine/install", async (c) => {
    const engine = serviceEngine.safeParse(c.req.param("engine"));
    if (!engine.success) return c.json({ error: BAD_ENGINE }, 400);
    const parsed = installSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: BAD_REQUEST }, 400);
    const job = { type: "db-install", args: { engine: engine.data, ...parsed.data } };
    return c.json({ job: await startJob(c, { target: engine.data }, job) });
  });

  route(app, "manager", "POST", "/api/databases/services/:engine/uninstall", async (c) => {
    const engine = serviceEngine.safeParse(c.req.param("engine"));
    if (!engine.success) return c.json({ error: BAD_ENGINE }, 400);
    const denied = refuseCode(c, "db-uninstall", engine.data, codeOf(await readBody(c)));
    if (denied) return denied;
    const job = { type: "db-uninstall", args: { engine: engine.data } };
    return c.json({ job: await startJob(c, { target: engine.data }, job) });
  });

  route(app, "space", "GET", "/api/databases/:id", async (c) => c.json(await view(c, idOf(c))));

  route(app, "space", "PATCH", "/api/databases/:id", async (c) => {
    const id = idOf(c);
    const parsed = updateSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: BAD_REQUEST }, 400);
    const request = { op: "db-update", id, ...parsed.data };
    const answer = await change(c, "db-update", id, null, databaseViewSchema, request, (now) => ({
      target: now.name,
    }));
    return c.json(answer);
  });

  route(app, "space", "POST", "/api/databases/:id/test", async (c) =>
    runTest(c, { op: "db-test", id: idOf(c) }),
  );

  route(app, "space", "POST", "/api/databases/:id/links", async (c) => {
    const id = idOf(c);
    const body = await readBody(c);
    const reserved = reservedNames(body);
    if (reserved) return c.json({ error: reserved }, 400);
    const parsed = linkSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: problemOf(parsed.error) }, 400);
    const refused = await refuseApp(c, parsed.data.app);
    if (refused) return refused;
    const request = { op: "db-link", id, ...parsed.data };
    return changeLinked(c, "db-link", id, `untuk ${parsed.data.app}`, request);
  });

  route(app, "space", "DELETE", "/api/databases/:id/links/:app", async (c) => {
    const id = idOf(c);
    const parsed = unlinkSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: BAD_REQUEST }, 400);
    const linked = c.req.param("app") ?? "";
    const refused = await refuseApp(c, linked, !parsed.data.keepValues);
    if (refused) return refused;
    const request = { op: "db-unlink", id, app: linked, ...parsed.data };
    return changeLinked(c, "db-unlink", id, `dari ${linked}`, request);
  });

  route(app, "space", "POST", "/api/databases/:id/reveal", async (c) => {
    const id = idOf(c);
    const body = await readBody(c);
    // Asked first, so that a database that is not there uses no 2FA code.
    const { name } = await view(c, id);
    const denied = refuseCode(c, "db-reveal", name, codeOf(body));
    if (denied) return denied;
    const request = { op: "db-reveal", id };
    return c.json(await change(c, "db-reveal", name, null, revealSchema, request));
  });

  route(app, "manager", "POST", "/api/databases/:id/limit", async (c) => {
    const id = idOf(c);
    const parsed = limitSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Batas koneksi harus 1 sampai 40." }, 400);
    const { limit } = parsed.data;
    const detail = `${limit} koneksi`;
    const request = { op: "db-limit", id, limit };
    const answer = await change(
      c,
      "db-limit",
      id,
      detail,
      managedDatabaseSchema,
      request,
      (now) => ({ target: now.name }),
    );
    return c.json(answer);
  });

  route(app, "space", "POST", "/api/databases/:id/forget", async (c) => {
    const id = idOf(c);
    const { name } = await view(c, id);
    const request = { op: "db-forget", id };
    return c.json(await change(c, "db-forget", name, null, forgottenSchema, request));
  });

  route(app, "space", "POST", "/api/databases/:id/remove", async (c) => {
    const id = idOf(c);
    const body = await readBody(c);
    const { name } = await view(c, id);
    const parsed = removeSchema.safeParse(body);
    if (!parsed.success || parsed.data.name !== name)
      return c.json({ error: "Ketik nama database untuk mengonfirmasi penghapusan." }, 400);
    const denied = refuseCode(c, "db-remove", name, codeOf(body));
    if (denied) return denied;
    const { withoutBackup } = parsed.data;
    const job = { type: "db-remove", args: { id, name, withoutBackup } };
    const detail = withoutBackup ? "tanpa cadangan" : null;
    return startDatabaseJob(c, { target: name, detail }, job);
  });

  route(app, "space", "GET", "/api/databases/:id/backups", async (c) => {
    const request = { op: "db-backup-list", id: idOf(c) };
    return c.json(await ask(c, databaseBackupFilesSchema, request));
  });

  route(app, "space", "GET", "/api/databases/:id/backups/header", async (c) => {
    const id = idOf(c);
    const key = c.req.query("key") ?? "";
    if (!isDatabaseKey(id, key)) return c.json({ error: BAD_BACKUP }, 400);
    return c.json(await header(c, id, key));
  });

  route(app, "space", "POST", "/api/databases/:id/backups", async (c) => {
    const id = idOf(c);
    const { name } = await view(c, id);
    return startDatabaseJob(c, { target: name }, { type: "db-backup", args: { id } });
  });

  route(app, "space", "POST", "/api/databases/:id/backups/verify", async (c) => {
    const id = idOf(c);
    const parsed = verifySchema.safeParse(await readBody(c));
    if (!parsed.success || !isDatabaseKey(id, parsed.data.key))
      return c.json({ error: BAD_BACKUP }, 400);
    const { key, fileKey } = parsed.data;
    await header(c, id, key);
    // A removed database has no name here any more.
    const name = await view(c, id).then(
      (found) => found.name,
      (error) => {
        if (error instanceof Refused && error.status === 404) return id;
        throw error;
      },
    );
    const job = { type: "db-verify", args: { id, key }, fileKey };
    return startDatabaseJob(c, { target: name, detail: key }, job);
  });

  route(app, "space", "POST", "/api/databases/:id/backups/restore", async (c) => {
    const id = idOf(c);
    const body = await readBody(c);
    const parsed = restoreSchema.safeParse(body);
    if (!parsed.success) {
      const ofConnection = parsed.error.issues.some((issue) => issue.path[0] === "connection");
      return c.json({ error: ofConnection ? BAD_REQUEST : BAD_BACKUP }, 400);
    }
    const { key, fileKey, connection, as } = parsed.data;
    if (!isDatabaseKey(id, key)) return c.json({ error: BAD_BACKUP }, 400);
    // Looked up before the code is checked, so that a database that is not there uses no 2FA code.
    const name = as ?? (await view(c, id)).name;
    await header(c, id, key);
    const denied = refuseCode(c, "db-restore", name, codeOf(body));
    if (denied) return denied;
    const args = { id, key, ...(as === undefined ? {} : { as }) };
    const secrets = { fileKey, ...(connection === undefined ? {} : { connection }) };
    const job = { type: "db-restore", args, ...secrets };
    return startDatabaseJob(c, { target: name, detail: key }, job);
  });

  /** An import replaces the database, which only works for one that is made here. */
  const viewCreated = async (c: PanelContext, id: string) => {
    const database = await view(c, id);
    if (database.origin !== "created") throw new Refused(409, NOT_CREATED);
    return database;
  };
  /** The engine said no, so no job runs. Any other error leaves that open. */
  const isRefusal = (error: unknown) =>
    error instanceof Refused || (error instanceof AgentError && !(error instanceof NoAnswer));
  const told = (c: PanelContext, error: unknown) => {
    if (!(error instanceof UploadProblem)) throw error;
    return c.json({ error: error.message }, error.status);
  };

  route(app, "space", "POST", "/api/databases/:id/import/upload", async (c) => {
    const id = idOf(c);
    await viewCreated(c, id);
    const length = c.req.header("content-length");
    const body = c.req.raw.body as Parameters<typeof uploads.receive>[2];
    try {
      const size = length === undefined ? null : Number(length);
      const place = { space: c.get("space"), database: id };
      return c.json(await uploads.receive(c.get("user").id, place, body, size, c.req.raw.signal));
    } catch (error) {
      // Nobody waits for an answer.
      if (c.req.raw.signal.aborted) return c.body(null, 499 as 400);
      return told(c, error);
    }
  });

  route(app, "space", "POST", "/api/databases/:id/import", async (c) => {
    const id = idOf(c);
    const body = await readBody(c);
    const parsed = importSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: BAD_REQUEST }, 400);
    const { upload, connection } = parsed.data;
    const { name } = await viewCreated(c, id);
    if (upload !== undefined && !uploads.has(c.get("user").id, id, upload))
      return c.json({ error: GONE }, 400);
    const denied = refuseCode(c, "db-import", name, codeOf(body));
    if (denied) return denied;
    if (upload === undefined) {
      const entry = { target: name, detail: "dari database lain" };
      return startDatabaseJob(c, entry, { type: "db-import", args: { id }, connection });
    }
    const entry = { target: name, detail: "dari berkas SQL" };
    const job = { type: "db-import", args: { id, upload } };
    try {
      return await uploads.give(upload, () => startDatabaseJob(c, entry, job), isRefusal);
    } catch (error) {
      return told(c, error);
    }
  });

  route(app, "space", "POST", "/api/databases/:id/previous", async (c) => {
    const id = idOf(c);
    const body = await readBody(c);
    const parsed = previousSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: BAD_REQUEST }, 400);
    const { name, previous } = await view(c, id);
    const { database, until } = parsed.data;
    const isMeant = (entry: (typeof previous)[number]) =>
      entry.database === database && (until === undefined || entry.until === until);
    if (!previous.some((entry) => isMeant(entry) && !entry.keptFor))
      return c.json({ error: NO_PREVIOUS }, 400);
    const denied = refuseCode(c, "db-switch", name, codeOf(body));
    if (denied) return denied;
    const args = { id, database, ...(until === undefined ? {} : { until }) };
    const job = { type: "db-switch", args };
    return startDatabaseJob(c, { target: name }, job);
  });

  route(app, "space", "POST", "/api/databases/:id/password", async (c) => {
    const id = idOf(c);
    const body = await readBody(c);
    const { name } = await view(c, id);
    const denied = refuseCode(c, "db-password", name, codeOf(body));
    if (denied) return denied;
    return startDatabaseJob(c, { target: name }, { type: "db-password", args: { id } });
  });
}

/** zod drops a name like __proto__ without saying so, hence the look at the raw body first. */
function reservedNames(body: unknown): string | null {
  const list = (body as { variables?: unknown } | null)?.variables;
  if (!Array.isArray(list)) return null;
  return reservedNameProblem(
    Object.fromEntries(list.map((item) => [String((item as { name?: unknown })?.name), ""])),
  );
}

/** Never a value of the body: it may hold a password. */
const problemOf = (error: z.ZodError): string =>
  error.issues.some((issue) => issue.path[0] === "variables") ? BAD_VARIABLES : BAD_REQUEST;
