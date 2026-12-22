import net from "node:net";
import { z } from "zod";

// Klien agent Shiplite: satu baris JSON lewat socket Unix, satu baris JSON jawaban.

export class AgentError extends Error {}

/** Satu operasi agent (daftarnya di engine/lib/agent.js) dengan argumennya; agent yang memeriksa isinya. */
export type AgentRequest = { op: string; actor?: string; [arg: string]: unknown };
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
        socket.setTimeout(timeoutMs, () => done(new AgentError("agent tidak menjawab")));
        socket.on("error", () => done(new AgentError("agent tidak dapat dihubungi")));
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
            };
            if (response.ok) done(null, response.data as T);
            else done(new AgentError(response.error ?? "agent menolak permintaan"));
          } catch {
            done(new AgentError("jawaban agent tidak dapat dibaca"));
          }
        });
        socket.on("end", () => done(new AgentError("koneksi agent tertutup tanpa jawaban")));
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
  /** Status backup off-site; null = backup belum diatur di server. */
  backup: z
    .object({
      enabled: z.boolean(),
      lastAt: z.string().nullable(),
      ok: z.boolean().nullable(),
      bytes: z.number().nullable(),
      error: z.string().nullable(),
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

export const githubReposSchema = z.array(
  repoSchema.extend({
    private: z.boolean(),
    pushedAt: z.string().nullable(),
    /** Aplikasi yang sudah terikat ke repositori ini. */
    app: z.string().nullable(),
  }),
);

/** Jawaban `github-inspect`: tebakan framework dan berkas Shiplite yang sudah ada. */
export const githubInspectionSchema = z.object({
  language: z.string(),
  framework: z.string().nullable(),
  reason: z.string(),
  manifest: z.record(z.string(), z.unknown()),
  warnings: z.array(z.object({ code: z.string(), text: z.string() })),
  envNames: z.array(z.object({ name: z.string(), buildTime: z.boolean() })),
  existing: z.object({
    deployJson: z.record(z.string(), z.unknown()).nullable(),
    deployJsonProblems: z.array(z.string()),
    workflow: z.boolean(),
  }),
  repo: repoSchema,
  branch: z.string(),
  commit: z.string().nullable(),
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
