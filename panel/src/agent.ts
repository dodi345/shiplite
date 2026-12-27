import net from "node:net";
import { z } from "zod";

// Klien agent Shiplite: satu baris JSON lewat socket Unix, satu baris JSON jawaban.

export class AgentError extends Error {
  constructor(
    message: string,
    /** "not-found" = the agent answers the same for what does not exist and for what is outside `spaces`. */
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

/** The agent gave no answer, or none that can be read: what was asked may have happened all the same. */
export class NoAnswer extends AgentError {}

/** The spaces a request may touch, or "*" for matters of the server; with "*" the agent opens no app. */
export type RequestSpaces = string[] | "*";

/** Satu operasi agent (daftarnya di engine/lib/agent.js) dengan argumennya; agent yang memeriksa isinya. */
export type AgentRequest = {
  op: string;
  actor?: string;
  spaces?: RequestSpaces;
  [arg: string]: unknown;
};
export type Agent = { call<T = unknown>(request: AgentRequest): Promise<T> };

/** Batas tunggu 300 detik: restart dan perubahan env boleh menunggu kunci app, lalu health check. */
export function createAgent(socketPath: string, timeoutMs = 300_000): Agent {
  return {
    call<T>(request: AgentRequest): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const socket = net.createConnection(socketPath);
        let buffer = "";
        const done = (error: Error | null, value?: T) => {
          socket.destroy();
          if (error) reject(error);
          else resolve(value as T);
        };
        socket.setTimeout(timeoutMs, () => done(new NoAnswer("agent tidak menjawab")));
        socket.on("error", () => done(new NoAnswer("agent tidak dapat dihubungi")));
        socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          const newline = buffer.indexOf("\n");
          if (newline === -1) return;
          try {
            const response = JSON.parse(buffer.slice(0, newline)) as {
              ok: boolean;
              data?: T;
              error?: string;
              code?: string;
            };
            if (response.ok) done(null, response.data as T);
            else
              done(
                new AgentError(
                  response.error ?? "agent menolak permintaan",
                  typeof response.code === "string" ? response.code : null,
                ),
              );
          } catch {
            done(new NoAnswer("jawaban agent tidak dapat dibaca"));
          }
        });
        socket.on("end", () => done(new NoAnswer("koneksi agent tertutup tanpa jawaban")));
      });
    },
  };
}

// Bentuk app dari operasi `list` (engine/lib/agent.js appSummary). Diperiksa dengan zod
// supaya monitor tidak salah membaca kalau versi platform berbeda; field tak dikenal dibiarkan.
const releaseSchema = z.looseObject({
  release: z.string(),
  sha: z.string(),
  at: z.string(),
  repository: z.string().optional(),
});

const appTypeSchema = z.enum(["node", "python", "php", "binary", "static"]);
/** `binary` = program satu berkas, mis. Go. */
export type AppType = z.infer<typeof appTypeSchema>;

export const agentAppSchema = z.looseObject({
  name: z.string(),
  /** null = the engine cannot tell. Not sent by engines before 0.6. */
  space: z.string().nullish(),
  // Tipe dari versi platform yang lebih baru = null (app tetap tampil,
  // tidak dipantau), supaya satu app tidak membuat seluruh daftar gagal dibaca.
  type: appTypeSchema.nullable().catch(null),
  domains: z.array(z.string()).default([]),
  port: z.number().int().nullable().default(null),
  health: z.string().nullable().default(null),
  memoryLimit: z.string().nullable().default(null),
  current: releaseSchema.nullable().default(null),
  previous: releaseSchema.nullable().default(null),
  /** Tidak ada di engine lama. */
  lastDeploy: releaseSchema
    .extend({ result: z.enum(["ok", "failed", "rollback"]), error: z.string().optional() })
    .nullable()
    .optional(),
  /**
   * What the monitor tells about a deployment that failed, on GitHub or on the server; null = none is open. Never the
   * evidence. undefined = not sent (engines before 0.8) or not readable: then lastDeploy tells it.
   */
  failure: z
    .object({
      id: z.string(),
      at: z.string(),
      sha: z.string(),
      known: z.boolean(),
      title: z.string(),
      fix: z.string(),
      step: z.string().nullable(),
      action: z.object({ manager: z.boolean() }).nullable(),
    })
    .nullish()
    .catch(undefined),
  /** A move into its space was interrupted. Not sent by engines before 0.6. */
  movePending: z.boolean().default(false),
  /** Status backup off-site; null = backup belum diatur di server. */
  backup: z
    .object({
      enabled: z.boolean(),
      lastAt: z.string().nullable(),
      ok: z.boolean().nullable(),
      bytes: z.number().nullable(),
      error: z.string().nullable(),
      /** How many. Not sent by engines before 0.6.1. */
      warnings: z.number().default(0),
      lastSuccessAt: z.string().nullable(),
    })
    .nullable()
    .optional(),
  unit: z
    .looseObject({
      active: z.string(),
      sub: z.string(),
      restarts: z.number(),
      memoryBytes: z.number().nullable(),
    })
    .nullable()
    .default(null),
});

export type AgentApp = z.infer<typeof agentAppSchema>;

/** App yang jalan sebagai service systemd (port + health check), bukan situs statis. */
export const isServiceType = (type: AgentApp["type"]) =>
  type === "node" || type === "python" || type === "php" || type === "binary";
export const agentAppListSchema = z.array(agentAppSchema);

/**
 * Answer of `db-health`, for the monitor: the last backup of every database that is backed up, and how the services and
 * all databases are. An engine from before 0.7 does not tell the latter two.
 */
export const databaseHealthSchema = z.looseObject({
  backups: z.array(
    z.object({
      space: z.string(),
      id: z.string(),
      name: z.string(),
      ok: z.boolean().nullable(),
      at: z.string().nullable(),
      lastSuccessAt: z.string().nullable(),
      error: z.string().nullable(),
    }),
  ),
  services: z
    .array(
      z.object({
        engine: z.enum(["postgres", "mariadb"]),
        running: z.boolean(),
        /** Both only grow while the server is up. */
        oomKills: z.number(),
        restarts: z.number(),
      }),
    )
    .optional(),
  databases: z
    .array(
      z.object({
        id: z.string(),
        space: z.string(),
        name: z.string(),
        origin: z.enum(["created", "connected"]),
        engine: z.string(),
        /** Only of a connected one; null = not known. */
        reachable: z.boolean().nullable(),
        /** Only of one that is made here; null = not known. */
        connections: z.number().nullable(),
        limit: z.number().nullable(),
      }),
    )
    .optional(),
});
export type DatabaseHealth = z.infer<typeof databaseHealthSchema>;

/** Answer of `app-certificates`: does Caddy have a certificate for each domain of the active version? */
export const appCertificatesSchema = z.object({
  domains: z.array(
    z.object({
      domain: z.string(),
      /** waiting = not yet, and the domain is new; failed = it takes too long. */
      state: z.enum(["ready", "waiting", "failed"]),
      reason: z.string().nullable(),
    }),
  ),
});

/** Of db-overview: the spaces whose list of databases cannot be read. */
export const unreadableSpacesSchema = z.looseObject({ unreadable: z.array(z.string()).optional() });

/** What the panel needs of `list` to know who owns what; everything else in it is passed on as it is. */
export const listedAppsSchema = z.array(
  z.looseObject({
    name: z.string(),
    /** null = cannot be determined. */
    space: z.string().nullish(),
    domains: z.array(z.string()).optional(),
    /** null = not deployed yet. */
    current: releaseSchema.nullish(),
  }),
);

/** Jawaban operasi `panel-doors` (engine). */
export const panelDoorsSchema = z.object({
  ip: z.string().nullable(),
  ipOpen: z.boolean(),
  domain: z.string().nullable(),
  access: z.object({ teamDomain: z.string(), aud: z.string() }).nullable(),
  dnsAuto: z.boolean(),
  /** Tidak ada di engine lama. */
  tunnel: z.boolean().default(false),
});
export type PanelDoorsView = z.infer<typeof panelDoorsSchema>;

// ---- GitHub dan sambungan -------------------------------------------------------------------
// Kolom yang tidak disebut di sini dibuang, supaya kredensial tidak pernah ikut diteruskan ke peramban.

/**
 * Alamat di https://github.com: tautan di panel, dan tujuan formulir yang membawa manifest dan `state`. Origin diperiksa
 * dari URL yang sudah diuraikan; nama pengguna di URL ditolak.
 */
const githubUrlSchema = z.string().refine((text) => {
  const url = URL.parse(text);
  return url?.origin === "https://github.com" && url.username === "" && url.password === "";
});
const repoSchema = z.object({ id: z.number().int(), fullName: z.string() });

/** Last build of an app on GitHub, as the engine knows it. */
export const buildSchema = z.object({
  id: z.number(),
  attempt: z.number(),
  status: z.enum(["queued", "running", "ok", "failed", "cancelled"]),
  sha: z.string(),
  title: z.string().nullable(),
  url: githubUrlSchema,
  startedAt: z.string(),
});

/** Why a deployment failed, explained by the engine. */
export const failureSchema = z.object({
  id: z.string(),
  at: z.string(),
  source: z.enum(["github", "server"]),
  sha: z.string(),
  commitTitle: z.string().nullable(),
  branch: z.string().nullable(),
  known: z.boolean(),
  title: z.string(),
  text: z.string(),
  fix: z.string(),
  /** A kind this panel does not know is no button. */
  action: z
    .object({
      kind: z.enum([
        "edit-manifest",
        "open-run",
        "variables",
        "runtime",
        "logs",
        "resources",
        "github-link",
        "domains",
        "database",
        "disk",
      ]),
      value: z.string().nullable(),
      manager: z.boolean(),
    })
    .nullable()
    .catch(null),
  step: z.string().nullable(),
  run: z.object({ id: z.number(), attempt: z.number(), url: githubUrlSchema }).nullable(),
  /** How many times in a row. */
  count: z.number(),
  /** Lines of the log. */
  evidence: z.array(z.string()),
});

/** Answer of `app-build`. */
export const appBuildSchema = z.object({
  build: buildSchema.nullable(),
  failure: failureSchema.nullable(),
  /** GitHub said no, or that there were too many requests. */
  refused: z.boolean(),
});

/** Answer of `builds-watch`: per space with GitHub, why its builds could not be looked at. */
export const buildsWatchSchema = z.array(
  z.object({ space: z.string(), problem: z.string().nullable() }),
);

/** Jawaban `github-start`. */
export const githubStartSchema = z.object({
  action: githubUrlSchema,
  manifest: z.record(z.string(), z.unknown()),
  state: z.string().min(16).max(256),
});

export const githubStatusSchema = z.object({
  state: z.enum(["none", "not-installed", "ok", "broken"]),
  app: z
    .object({ name: z.string(), url: githubUrlSchema, owner: z.string().nullable() })
    .nullable(),
  repos: z.number().int(),
  problem: z.string().nullable(),
});

export const githubReposSchema = z
  .array(
    repoSchema.extend({
      private: z.boolean(),
      pushedAt: z.string().nullable(),
      /** The apps that are bound to this repository. Engines before 0.9 know one at most, and send it as `app`. */
      apps: z.array(z.string()).optional(),
      app: z.string().nullish(),
    }),
  )
  .transform((repos) =>
    repos.map(({ app, apps, ...repo }) => ({ ...repo, apps: apps ?? (app ? [app] : []) })),
  );

/** What the engine proposes for one folder of a repository, and the files of Shiplite that are there. */
const proposalSchema = z.object({
  language: z.string(),
  framework: z.string().nullable(),
  reason: z.string(),
  manifest: z.record(z.string(), z.unknown()),
  warnings: z.array(z.object({ code: z.string(), text: z.string() })),
  envNames: z.array(z.object({ name: z.string(), buildTime: z.boolean() })),
  /** Absent in older engines. */
  database: z
    .object({
      engine: z.enum(["postgres", "mysql"]).nullable(),
      name: z.string().nullable(),
      variables: z.array(
        z.object({
          name: z.string(),
          part: z.enum(["connection", "host", "port", "database", "user", "password", "url"]),
          scheme: z.string().optional(),
        }),
      ),
      evidence: z.string().nullable(),
    })
    .optional(),
  existing: z.object({
    deployJson: z.record(z.string(), z.unknown()).nullable(),
    deployJsonProblems: z.array(z.string()),
    workflow: z.boolean(),
  }),
});

/** Answer of `github-inspect`: the proposal for the root. Engines before 0.9 know nothing of several apps. */
export const githubInspectionSchema = proposalSchema.extend({
  repo: repoSchema,
  branch: z.string(),
  commit: z.string().nullable(),
  /** Empty when the repository holds a single app in its root. */
  apps: z
    .array(
      proposalSchema.extend({
        /** "" = the root. */
        directory: z.string(),
        name: z.string(),
        role: z.enum(["frontend", "backend", "library"]),
        paths: z.array(z.string()),
        watch: z.array(z.string()),
      }),
    )
    .default([]),
  /** Folders that were not looked into. */
  more: z.array(z.string()).default([]),
  /** Folder of a static frontend that the app in the root may serve itself. */
  servedBy: z.string().nullable().default(null),
  /** Files of apps that share the repository (.shiplite/<name>.json); null = cannot be read as JSON. */
  files: z
    .array(
      z.object({
        name: z.string(),
        manifest: z.record(z.string(), z.unknown()).nullable(),
        problems: z.array(z.string()),
        workflow: z.boolean(),
      }),
    )
    .default([]),
});

/** Answer of `github-runs`: the pull request of the setup and its latest run. */
export const githubProgressSchema = z.object({
  pull: z
    .object({
      url: githubUrlSchema,
      state: z.enum(["open", "merged", "closed"]),
      /** Not sent by older engines, like `cancelled` below. */
      mergedAt: z.string().nullable().default(null),
    })
    .nullable(),
  run: z
    .object({
      url: githubUrlSchema,
      status: z.enum(["queued", "running", "ok", "failed"]),
      /** The step that failed. */
      step: z.string().nullable(),
      commit: z.string(),
      cancelled: z.boolean().default(false),
    })
    .nullable(),
});

/** Jawaban `dns-test` dan `backup-test`. */
export const connectionTestSchema = z.object({
  ok: z.boolean(),
  problem: z.string().nullable().default(null),
});

export const githubDisconnectSchema = z.object({
  /** Tempat menghapus App di GitHub; null = tidak diketahui. */
  settingsUrl: githubUrlSchema.nullable(),
});
export const dnsDisconnectSchema = z.object({ ok: z.boolean(), affected: z.array(z.string()) });
export const backupDisconnectSchema = z.object({ ok: z.boolean() });

export const domainModes = z.enum(["auto", "manual"]);
export const domainModeSchema = z.object({ domain: z.string(), mode: domainModes });
export type DomainDns = z.infer<typeof domainModeSchema>;
export const domainCheckSchema = z.object({
  state: z.enum(["ok", "missing", "elsewhere", "ipv6", "unknown"]),
  a: z.array(z.string()),
  aaaa: z.array(z.string()),
  /** IP server ini; null = tidak diketahui. */
  expected: z.string().nullable(),
  certificate: z.enum(["ok", "waiting"]),
});

// ---- Spaces ---------------------------------------------------------------------------------
// Columns that are not named here are dropped, so nothing else of another space can reach a manager's browser.

const spaceLimitsSchema = z.object({ memoryMb: z.number(), diskMb: z.number() });
export type SpaceLimits = z.infer<typeof spaceLimitsSchema>;

const spaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string().nullable().default(null),
  frozen: z.boolean().default(false),
  limits: spaceLimitsSchema.nullable().default(null),
});

const serverTotalsSchema = z.object({
  memoryMb: z.number(),
  diskMb: z.number(),
  /** RAM of the system, Caddy and the panel: not for apps. */
  reservedMemoryMb: z.number(),
});

/** Answer of `space-list`: all a manager may know about the apps of a space they are not in. */
export const spaceListSchema = z.array(
  spaceSchema.extend({
    /** Only with the main space: what the server has, and a quota per space for one space more than now. null = unknown. */
    server: serverTotalsSchema.nullish(),
    suggested: spaceLimitsSchema.nullish(),
    /** Domains this space may use although they are related to one of another space. */
    allowedDomains: z.array(z.string()).default([]),
    /** The oldest of the latest backups of its apps; null = an app has none, or there is no app. */
    lastBackup: z.string().nullable().default(null),
    apps: z
      .array(
        z.object({
          name: z.string(),
          status: z.string().nullable().default(null),
          domains: z.array(z.string()).default([]),
          memory: z.number().nullable().default(null),
          movePending: z.boolean().default(false),
        }),
      )
      .default([]),
  }),
);
export type SpaceView = z.infer<typeof spaceListSchema>[number];

/** Answer of `space-create` and `space-update`. */
export const savedSpaceSchema = spaceSchema;

/** Answer of `space-move-plan`: what a move will change. `notes` says the same in words, and more. */
export const movePlanSchema = z.object({
  repo: z.enum(["kept", "unlinked", "none"]),
  /** Unlinked because other apps in the old space use it; absent in older engines. */
  repoShared: z.boolean().optional(),
  domains: z.array(z.object({ domain: z.string(), mode: z.enum(["kept", "manual"]) })),
  backups: z.enum(["kept-at-old", "none"]),
  /** false = the move will be refused. */
  diskOk: z.boolean(),
  deployed: z.boolean(),
  /** Those that go along; an older engine refuses to move an app that has any. */
  databases: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        engine: z.enum(["postgres", "mariadb", "mysql"]),
        bytes: z.number().nullable(),
      }),
    )
    .optional(),
  notes: z.array(z.string()),
});

/** Answer of `space-usage`. */
export const spaceUsageSchema = z.array(
  z.object({
    space: z.string(),
    memoryMb: z.number().nullable().default(null),
    cpuUsec: z.number().nullable().default(null),
    diskMb: z.number().nullable().default(null),
    diskAt: z.string().nullable().default(null),
    limits: spaceLimitsSchema.nullable().default(null),
    pendingRestart: z.array(z.string()).default([]),
  }),
);
