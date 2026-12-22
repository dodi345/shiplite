import net from "node:net";
import { z } from "zod";

// Klien agent Shiplite: satu baris JSON lewat socket Unix, satu baris JSON jawaban.

export class AgentError extends Error {}

export type AgentRequest = {
  op: string;
  name?: string;
  key?: string;
  value?: string;
  lines?: number;
  /** env-set/env-unset: agent me-restart app, dan mengembalikan nilai lama kalau gagal (engine lama tidak). */
  restart?: boolean;
  actor?: string;
  /** panel-domain: null = lepas domain. */
  domain?: string | null;
  /** panel-access */
  teamDomain?: string;
  aud?: string;
  off?: boolean;
  /** panel-ip, panel-tunnel */
  open?: boolean;
};
export type Agent = { call<T = unknown>(request: AgentRequest): Promise<T> };

export function createAgent(socketPath: string, timeoutMs = 120_000): Agent {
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
        socket.on("error", () => done(new AgentError("agent tidak bisa dihubungi")));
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
            done(new AgentError("jawaban agent rusak"));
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

export const agentAppSchema = z.looseObject({
  name: z.string(),
  // Tipe dari versi platform yang lebih baru = null (app tetap tampil,
  // tidak dipantau), supaya satu app tidak membuat seluruh daftar gagal dibaca.
  type: z.enum(["node", "python", "static"]).nullable().catch(null),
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
export const isServiceType = (type: AgentApp["type"]) => type === "node" || type === "python";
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
