import type { Context, Hono } from "hono";
import { deleteCookie } from "hono/cookie";
import { z } from "zod";
import {
  type Agent,
  AgentError,
  type AgentRequest,
  type DomainDns,
  domainModeSchema,
  domainModes,
} from "../agent.js";
import type { AccessVerifier } from "../auth/cf-access.js";
import { createStepUp } from "../auth/step-up.js";
import type { Config } from "../config.js";
import { type Access, type Doors, type Entry, isValidDomain } from "../doors.js";
import type { MonitorStore } from "../monitor/store.js";
import { type ChannelName, hide } from "../notify.js";
import type { HealthResult } from "../probe.js";
import type { Store, User } from "../store.js";
import type { SystemReader } from "../system.js";
import type { TunnelReader } from "../tunnel.js";
import { createShare } from "./share.js";

// Yang dipakai bersama oleh semua modul rute: bahan panel, isi konteks, dan alat bantu audit + kode 2FA + agent.

export const SESSION_COOKIE = "panel_session";
const APP_NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
/** Shorter than the 5 seconds between two questions of the page, so each of them gets a new answer. */
const PROGRESS_MS = 4_000;
/** Every question counts, also while GitHub refuses them (engine/lib/github.js). */
const RATE_LIMITED = /batas permintaan ke GitHub tercapai/;
const RATE_LIMIT_MS = 60_000;
/** As many as a deploy.json may have (engine/lib/manifest.js). */
const MAX_DOMAINS = 10;
/** The mode of one domain as sent by a browser. */
export const domainDns = z.object({ domain: z.string().refine(isValidDomain), mode: domainModes });
/** The domains of one app, each named once. */
export const domainDnsList = z
  .array(domainDns)
  .min(1)
  .max(MAX_DOMAINS)
  .refine((modes) => new Set(modes.map(({ domain }) => domain)).size === modes.length);

export type PanelDeps = {
  config: Config;
  store: Store;
  agent: Agent;
  /** Status pintu masuk, dibaca ulang saat doors.json berubah. */
  doors: () => Doors;
  /** Alamat quick tunnel saat ini, dibaca dari cloudflared. */
  tunnel: TunnelReader;
  /** Verifier token Access untuk satu pengaturan Access (di-cache pemanggil). */
  accessVerifier: (access: Access) => AccessVerifier;
  /** Cek DNS A untuk domain panel (index.ts: dns.promises.resolve4). */
  resolve4: (domain: string) => Promise<string[]>;
  readStats: SystemReader;
  checkHealth: (port: number, path: string) => Promise<HealthResult>;
  /** Metrik, sertifikat, dan peringatan yang dicatat monitor (src/monitor). */
  metrics: MonitorStore;
  alerts: {
    /** off = tanpa token; no-chat = token ada, TELEGRAM_CHAT_ID belum; on = mengirim. */
    telegram: "off" | "no-chat" | "on";
    discord: "off" | "on";
    heartbeat: boolean;
    /** Tanpa `unsaved`: ke saluran yang sedang aktif. Dengan `unsaved`: ke saluran di pengaturan itu. */
    sendTest: (
      username: string,
      channel: ChannelName,
      unsaved?: Pick<Config, "telegram" | "discordWebhookUrl">,
    ) => Promise<void>;
    lastTickAt: () => number | null;
  };
  /** Waktu mulai proses panel (ISO); berganti = panel sudah dimulai ulang. */
  startedAt: string;
  now: () => number;
  webRoot: string | null;
  log?: (message: string) => void;
};

export type Env = {
  Variables: {
    ip: string;
    cfEmail: string | null;
    username: string;
    /** Pengguna dan token sesi yang sah; hanya ada di rute setelah pemeriksaan sesi. */
    user: User;
    sessionToken: string;
    entry: Entry;
    doors: Doors;
    /** Alamat panel yang dipakai peramban, sudah dicocokkan dengan pintunya; hanya ada di permintaan yang mengubah data. */
    origin: string;
    /** CSP khusus untuk satu jawaban; tidak diisi = CSP umum. */
    csp: string | undefined;
    /** Referrer-Policy khusus untuk satu jawaban; tidak diisi = no-referrer. */
    referrerPolicy: string | undefined;
  };
};
export type PanelApp = Hono<Env>;
export type PanelContext = Context<Env>;

/**
 * Penolakan agent, Telegram, atau Discord yang diteruskan ke peramban. Bukan 502: Cloudflare mengganti isi jawaban 502
 * dan 504 dengan halamannya sendiri, sehingga alasannya tidak pernah sampai.
 */
export const REFUSED = 424;
export const BAD_APP_NAME = "Nama aplikasi tidak valid.";
export const BAD_USERNAME =
  "Nama pengguna terdiri dari 3–32 huruf, angka, titik, garis bawah, atau tanda hubung.";
const PANEL_REFUSED = "Aplikasi panel tidak dapat diubah dari sini.";

/** Satu pekerjaan di agent (`job-*`); hanya kolom yang dipakai panel yang diperiksa. */
export const jobSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  target: z.string().nullable(),
  status: z.string(),
});
export type Job = z.infer<typeof jobSchema>;

/** Hasil mulai ulang setelah variabel berubah (`env-set-many`, `env-unset`). */
const restartSchema = z.object({
  ok: z.boolean(),
  /** Belum pernah di-deploy: nilai tersimpan, tidak ada yang dimulai ulang. */
  skipped: z.boolean().optional(),
  /** Mulai ulang gagal dan nilai lama sudah dikembalikan. */
  reverted: z.boolean().optional(),
  error: z.string().optional(),
});
export type Restart = z.infer<typeof restartSchema>;

type Action = {
  action: string;
  target: string | null;
  detail?: string | null;
  /** Keterangan yang baru diketahui setelah berhasil; menggantikan `detail`. Tidak dengan `mayStopPanel`. */
  done?: () => string | null;
  /** Agent mungkin me-restart panel sebelum menjawab: catat sebelum memanggilnya. */
  mayStopPanel?: boolean;
};

export function appNameOf(value: unknown): string | null {
  return typeof value === "string" && APP_NAME_RE.test(value) ? value : null;
}

/** Jawaban agent yang bentuknya tidak dikenal = kesalahan agent, bukan kesalahan panel. */
export function parseAnswer<T>(schema: z.ZodType<T>, answer: unknown): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new AgentError("jawaban agent tidak dapat dibaca");
  return parsed.data;
}

/** Nilai yang lebih pendek tidak disamarkan: menyamarkan "80" atau "true" merusak pesan tanpa melindungi apa pun. */
const MIN_SECRET_LENGTH = 6;

/**
 * Pesan agent tanpa nilai rahasia yang ada di permintaannya: token, kunci penyimpanan, kunci berkas, nilai env, serta
 * `code` dan `state` dari GitHub.
 */
function maskSecrets(message: string, request: AgentRequest): string {
  const { token, storage, fileKey, values, name, code, state } = request as {
    token?: string;
    code?: string;
    state?: string;
    storage?: { secretAccessKey?: string };
    fileKey?: string;
    values?: Record<string, string>;
    name?: string;
  };
  const env = Object.values(values ?? {});
  // Notifikasi: token di ujung webhook atau setelah ID bot juga rahasia bila muncul sendiri.
  const parts = name === "panel" ? env.flatMap((value) => value.split(/[/:]/)) : [];
  const secrets = [token, code, state, storage?.secretAccessKey, fileKey, ...env, ...parts].filter(
    (secret) => secret !== undefined && secret.length >= MIN_SECRET_LENGTH,
  ) as string[];
  return hide(
    message,
    secrets.sort((a, b) => b.length - a.length),
  );
}

/**
 * Nama yang bertabrakan dengan bawaan objek JavaScript (__proto__, constructor, …), atau null. zod membuang __proto__
 * tanpa memberi tahu, jadi periksa isi mentahnya sebelum diuraikan.
 */
export function reservedNameProblem(values: unknown): string | null {
  if (typeof values !== "object" || values === null) return null;
  const name = Object.keys(values).find((key) => key === "prototype" || key in Object.prototype);
  return name === undefined ? null : `Nama variabel ${name} tidak dapat dipakai.`;
}

/** Body JSON; null jika rusak. Selalu dibaca sebelum kode 2FA diperiksa (src/auth/step-up.ts). */
export const readBody = (c: PanelContext): Promise<unknown> => c.req.json().catch(() => null);

/** Kode 2FA dari body mana pun; isinya diperiksa step-up. */
export const codeOf = (body: unknown): unknown => (body as { code?: unknown } | null)?.code;

/** Tiap daftar menyalakan satu proses engine, dan tiap tab memintanya setiap 2 sampai 3 detik. */
const JOB_LIST_MS = 1_500;
/** Keadaan sambungan ditanyakan langsung ke GitHub dan Cloudflare; beberapa tab cukup satu panggilan. */
const CONNECTIONS_MS = 5_000;

export function createTools(deps: PanelDeps) {
  const stepUp = createStepUp({ store: deps.store, now: deps.now });

  const audit = (
    c: PanelContext,
    action: string,
    target: string | null,
    ok: boolean,
    detail: string | null = null,
    username: string | null = c.get("username") ?? null,
  ) =>
    deps.store.audit({
      username,
      cfEmail: c.get("cfEmail") ?? null,
      ip: c.get("ip") ?? null,
      action,
      target,
      ok,
      detail,
    });

  /** Satu-satunya jalan ke agent: pesan galatnya sudah tanpa rahasia sebelum dicatat atau dikirim ke peramban. */
  const agentCall = async <T>(c: PanelContext, request: AgentRequest): Promise<T> => {
    try {
      return await deps.agent.call<T>({ ...request, actor: c.get("username") });
    } catch (error) {
      if (error instanceof AgentError) throw new AgentError(maskSecrets(error.message, request));
      throw error;
    }
  };

  /** Panggil agent untuk satu aksi yang mengubah sesuatu, dengan audit berhasil/gagal. */
  const act = async (c: PanelContext, entry: Action, request: AgentRequest): Promise<unknown> => {
    const { action, target, detail = null } = entry;
    if (entry.mayStopPanel) audit(c, action, target, true, detail);
    let answer: unknown;
    try {
      answer = await agentCall(c, request);
    } catch (error) {
      if (error instanceof AgentError)
        audit(c, action, target, false, [detail, error.message].filter(Boolean).join(" — "));
      throw error;
    }
    if (!entry.mayStopPanel) audit(c, action, target, true, entry.done ? entry.done() : detail);
    return answer;
  };

  /** Store the mode of one domain. Call after refuseCode. */
  const setDomainMode = async (
    c: PanelContext,
    { domain, mode }: DomainDns,
  ): Promise<DomainDns> => {
    const detail = mode === "auto" ? "otomatis" : "manual";
    const entry = { action: "domain-mode", target: domain, detail };
    return parseAnswer(domainModeSchema, await act(c, entry, { op: "domain-mode", domain, mode }));
  };

  const lists = createShare<unknown>({ keepMs: JOB_LIST_MS, now: deps.now });
  const connections = createShare<unknown>({ keepMs: CONNECTIONS_MS, now: deps.now });
  const progress = createShare<unknown>({
    keepMs: PROGRESS_MS,
    keepFailureMs: (error) =>
      error instanceof AgentError && RATE_LIMITED.test(error.message) ? RATE_LIMIT_MS : 0,
    now: deps.now,
  });
  const testKey = (name: string) => `connection-test:${name}`;

  return {
    audit,
    agentCall,
    act,

    /**
     * Daftar pekerjaan, dipakai bersama oleh semua tab. `drop` dipanggil setiap kali keadaannya diketahui berubah.
     */
    jobList: {
      read: (c: PanelContext) => lists.read("", () => agentCall(c, { op: "job-list" })),
      drop: lists.drop,
    },

    /** Jawaban keadaan sambungan, dipakai bersama per operasi. `drop` dipanggil setelah sambungannya berubah. */
    connections: {
      read: (
        c: PanelContext,
        op: "github-status" | "github-repos" | "dns-status" | "backup-status",
      ) => connections.read(op, () => agentCall(c, { op })),
      drop: () => {
        connections.drop();
        progress.drop();
      },
    },

    /** Pull request and latest run of the setup of one app, shared by all tabs that follow it. */
    githubProgress: (c: PanelContext, name: string, fresh: boolean) =>
      progress.read(name, () => agentCall(c, { op: "github-runs", name }), { fresh }),

    /** Tes koneksi terakhir per sambungan. Hanya waktu dan hasilnya: alasan gagal dapat memuat rahasia. */
    connectionTests: {
      /** Mengembalikan waktu yang dicatat. */
      record(name: string, ok: boolean): string {
        const at = new Date(deps.now()).toISOString();
        deps.metrics.setValue(testKey(name), JSON.stringify({ at, ok }));
        return at;
      },
      /** Kredensialnya berganti atau dihapus: hasil lama tidak berlaku lagi. */
      clear(name: string): void {
        if (deps.metrics.getValue(testKey(name))) deps.metrics.setValue(testKey(name), "");
      },
      read(name: string): { at: string; ok: boolean } | null {
        const text = deps.metrics.getValue(testKey(name));
        return text ? (JSON.parse(text) as { at: string; ok: boolean }) : null;
      },
    },

    setDomainMode,
    /** The same for the domains of one app, in order; stops at the first that is refused. Repeating is safe. */
    async setDomainModes(c: PanelContext, modes: DomainDns[]): Promise<void> {
      for (const dns of modes) await setDomainMode(c, dns);
    },

    /** Ubah variabel lewat agent; hanya hasil mulai ulangnya yang dikembalikan. */
    async changeEnv(c: PanelContext, request: AgentRequest): Promise<Restart> {
      const answer = await agentCall(c, request);
      const { restart } = parseAnswer(z.object({ restart: restartSchema }), answer);
      if (restart.error !== undefined) restart.error = maskSecrets(restart.error, request);
      return restart;
    },

    /**
     * Periksa kode 2FA untuk satu aksi; null = boleh lanjut. Panggil setelah semua isian lain sah, supaya salah isi
     * tidak menghabiskan kode.
     */
    refuseCode(
      c: PanelContext,
      action: string,
      target: string | null,
      code: unknown,
    ): Response | null {
      const result = stepUp(c.get("user"), c.get("sessionToken"), code);
      if (result.ok) return null;
      audit(c, action, target, false, result.error);
      if (result.status === 401) deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.json({ error: result.error }, result.status);
    },

    /** Mulai satu pekerjaan di agent dan catat di audit dengan nama jenisnya. */
    async startJob(
      c: PanelContext,
      entry: Omit<Action, "action" | "target">,
      job: { type: string; name?: string; args?: Record<string, unknown>; fileKey?: string },
    ): Promise<Job> {
      const action = { ...entry, action: job.type, target: job.name ?? null };
      // Juga setelah ditolak: penolakannya dapat berarti ada pekerjaan yang belum ada di daftar.
      const answer = await act(c, action, { op: "job-start", ...job }).finally(lists.drop);
      return parseAnswer(jobSchema, answer);
    },

    /** Nama aplikasi yang boleh diubah lewat rute aplikasi; `panel` hanya diurus dari terminal dan Pengaturan. */
    editableApp(
      c: PanelContext,
      value: unknown,
    ): { name: string; refused: null } | { name: null; refused: Response } {
      const name = appNameOf(value);
      if (name === null) return { name, refused: c.json({ error: BAD_APP_NAME }, 400) };
      if (name === "panel") return { name: null, refused: c.json({ error: PANEL_REFUSED }, 400) };
      return { name, refused: null };
    },

    /** null = Variabel dan Perintah aplikasi ini terbuka untuk sesi ini. */
    refuseLocked(c: PanelContext, app: string | null): Response | null {
      if (app !== null && deps.store.isUnlocked(c.get("sessionToken"), app)) return null;
      return c.json(
        {
          error: "Masukkan kode 2FA untuk membuka Variabel dan Perintah aplikasi ini.",
          locked: true,
        },
        423,
      );
    },
  };
}

export type Tools = ReturnType<typeof createTools>;
