import type { Context, Hono } from "hono";
import { deleteCookie } from "hono/cookie";
import { z } from "zod";
import {
  type Agent,
  AgentError,
  type AgentRequest,
  appBuildSchema,
  type DomainDns,
  domainModeSchema,
  domainModes,
  listedAppsSchema,
  NoAnswer,
  type RequestSpaces,
  type SpaceView,
  spaceListSchema,
} from "../agent.js";
import type { AccessVerifier } from "../auth/cf-access.js";
import { createStepUp } from "../auth/step-up.js";
import type { Config } from "../config.js";
import { type Access, type Doors, type Entry, isValidDomain } from "../doors.js";
import type { Alert, AlertView, MonitorStore } from "../monitor/store.js";
import { type ChannelName, type ChannelSettings, hide } from "../notify.js";
import type { HealthResult } from "../probe.js";
import { MAIN_SPACE, PANEL_SPACE, type Role, type Store, type User } from "../store.js";
import type { SystemReader } from "../system.js";
import type { TunnelReader } from "../tunnel.js";
import { createTestLimiter, TOO_MANY_TESTS } from "./limits.js";
import type { Scope } from "./scopes.js";
import { createShare } from "./share.js";
import type { Uploads } from "./uploads.js";

// Yang dipakai bersama oleh semua modul rute: bahan panel, isi konteks, dan alat bantu audit + kode 2FA + agent.

export const SESSION_COOKIE = "panel_session";
const APP_NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
/** Shorter than the 5 seconds between two questions of the page, so each of them gets a new answer. */
const PROGRESS_MS = 4_000;
/** The page asks for a build this often; all tabs share the answer. */
const BUILD_MS = 10_000;
/** After GitHub refused, it is not asked about that app for this long; what is stored is still read. */
const REFUSED_MS = 60_000;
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
    /**
     * Tanpa `unsaved`: ke saluran yang sedang aktif. Dengan `unsaved`: ke saluran di pengaturan itu. `space`: name of
     * the space it is of, on a shared server.
     */
    sendTest: (
      username: string,
      channel: ChannelName,
      unsaved?: ChannelSettings,
      space?: string | null,
    ) => Promise<void>;
    /** Queue a message for the channels of these spaces (monitor.ts); only on a shared server. */
    tell?: (spaces: string[], text: string) => void;
    /** Tell each space which of its apps a runtime update restarts. */
    runtimeUpdate?: (label: string, apps: Map<string, string[]>) => void;
    lastTickAt: () => number | null;
  };
  /** Waktu mulai proses panel (ISO); berganti = panel sudah dimulai ulang. */
  startedAt: string;
  now: () => number;
  webRoot: string | null;
  /** SQL files that wait for their import. */
  uploads: Uploads;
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
    /** Role and spaces when the request came in. What is done with them asks the store again (`reach` below). */
    role: Role;
    spaces: string[];
    /** Scope of the route (scopes.ts). */
    scope: Scope;
    /** The active space; only with scope "space". */
    space: string;
    /** Space of the app this request is about; only with scope "app". */
    appSpace: string | undefined;
    /** A manager moves an app out of a frozen space they are not in. */
    asManager: boolean | undefined;
    /** Whose activity the audit entries of this request are; not set = the server's. */
    auditSpace: string | null | undefined;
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
/** One text for what does not exist and what belongs to another space. */
export const NO_APP = "Aplikasi tidak ditemukan.";
export const NO_JOB = "Pekerjaan tidak ditemukan.";
export const NO_SPACE = "Ruang tidak ditemukan.";
export const MANAGERS_ONLY = "Bagian ini hanya untuk pengelola server.";
const NO_DOMAIN = "Domain tidak ditemukan.";
export const BAD_APP_NAME = "Nama aplikasi tidak valid.";
export const BAD_USERNAME =
  "Nama pengguna terdiri dari 3–32 huruf, angka, titik, garis bawah, atau tanda hubung.";

/** Ends the request with this answer (app.ts onError). */
export class Refused extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}
export const isNotFound = (error: unknown): boolean =>
  error instanceof AgentError && error.code === "not-found";

const PANEL_REFUSED = "Aplikasi panel tidak dapat diubah dari sini.";

/** Satu pekerjaan di agent (`job-*`); hanya kolom yang dipakai panel yang diperiksa. */
export const jobSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  target: z.string().nullable(),
  status: z.string(),
  /** null = a job of the server. Not sent by engines before 0.6. */
  space: z.string().nullish(),
});
export type Job = z.infer<typeof jobSchema>;

/** Operations that answer with a list, in which the panel app belongs too. */
const LIST_OPS = new Set(["list", "job-list"]);
/** Kinds of alerts about one app: `<kind>:<app>` (monitor.ts). */
const APP_ALERT = /^(?:app|crash|backup|deploy):(.+)$/;
const CERT_ALERT = /^cert:(.+)$/;

const isServerJob = ({ space }: Job): boolean => space === null;

/** The engine does not know when the main space was made and answers with 1970. */
export const withoutPlaceholder = <T extends { id: string; createdAt: string | null }>(
  space: T,
): T => (space.id === MAIN_SPACE ? { ...space, createdAt: null } : space);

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
/** Answer of `env-set-many` and `env-unset`. */
export const envChangeSchema = z.object({ restart: restartSchema });

type Action = {
  action: string;
  target: string | null;
  detail?: string | null;
  /** Keterangan yang baru diketahui setelah berhasil; menggantikan `detail`. Tidak dengan `mayStopPanel`. */
  done?: () => string | null;
  /** Whose activity this is, if only the answer tells. */
  spaceOf?: (answer: unknown) => string | null;
  /** Agent mungkin me-restart panel sebelum menjawab: catat sebelum memanggilnya. */
  mayStopPanel?: boolean;
};

export function appNameOf(value: unknown): string | null {
  return typeof value === "string" && APP_NAME_RE.test(value) ? value : null;
}

/** Jawaban agent yang bentuknya tidak dikenal = kesalahan agent, bukan kesalahan panel. */
export function parseAnswer<T>(schema: z.ZodType<T>, answer: unknown): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new NoAnswer("jawaban agent tidak dapat dibaca");
  return parsed.data;
}

/** Nilai yang lebih pendek tidak disamarkan: menyamarkan "80" atau "true" merusak pesan tanpa melindungi apa pun. */
const MIN_SECRET_LENGTH = 6;

const HIDDEN_REASON = "Keterangan dari server disembunyikan karena memuat kata sandi.";

/** Options of an address whose value is a password, such as sslpassword. */
const PASSWORD_OPTION = /pass|pwd|secret/i;
const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
/** The values of the password options in a query, as written and as meant. */
const optionSecrets = (query: string): string[] =>
  query.split("&").flatMap((option) => {
    const [name = "", ...rest] = option.split("=");
    const value = rest.join("=");
    return PASSWORD_OPTION.test(decoded(name)) ? [value, decoded(value)] : [];
  });

/** The password of a database connection in every form it was given; also one that is too short to be masked. */
function connectionSecrets(request: AgentRequest): string[] {
  const { connection } = request as {
    connection?: { password?: string; url?: string; options?: string };
  };
  if (connection === undefined) return [];
  const { password = "", url = "", options = "" } = connection;
  const inUrl = URL.canParse(url) ? new URL(url).password : "";
  const [, query = ""] = /\?([^#]*)/.exec(url) ?? [];
  const inOptions = [...optionSecrets(options), ...optionSecrets(query)];
  return [password, url, inUrl, decoded(inUrl), ...inOptions].filter((text) => text !== "");
}

/**
 * Pesan agent tanpa nilai rahasia yang ada di permintaannya: token, kunci penyimpanan, kunci berkas, nilai env, serta
 * `code` dan `state` dari GitHub.
 */
function maskSecrets(message: string, request: AgentRequest): string {
  // Not masked piece by piece: the reason is dropped as a whole, whatever the length of the password.
  if (connectionSecrets(request).some((secret) => message.includes(secret))) return HIDDEN_REASON;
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
/** Asking for an app of someone else makes the panel look again; repeating that does not start more processes. */
const REFRESH_MS = 1_500;

export function createTools(deps: PanelDeps) {
  const stepUp = createStepUp({ store: deps.store, now: deps.now });

  const { store } = deps;

  const audit = (
    c: PanelContext,
    action: string,
    target: string | null,
    ok: boolean,
    detail: string | null = null,
    username: string | null = c.get("username") ?? null,
    space: string | null = c.get("auditSpace") ?? null,
  ) =>
    store.audit({
      username,
      cfEmail: c.get("cfEmail") ?? null,
      ip: c.get("ip") ?? null,
      action,
      target,
      ok,
      detail,
      space,
    });

  /** Role and spaces now, not when the request came in: it may have waited for its body or for the agent. */
  const accessOf = (c: PanelContext) =>
    store.accessOf(c.get("user").id) ?? { role: "member" as const, spaces: [] };
  const isManager = (c: PanelContext) => accessOf(c).role === "manager";

  /**
   * The spaces this request may see: the active one with scope "space", otherwise all of the user. Includes the space of
   * the panel app for a manager who is in the main space.
   */
  const reach = (c: PanelContext): string[] => {
    const { role, spaces: own } = accessOf(c);
    let spaces = own;
    if (c.get("scope") === "space") {
      if (!own.includes(c.get("space"))) throw new Refused(404, NO_SPACE);
      spaces = [c.get("space")];
    }
    return role === "manager" && spaces.includes(MAIN_SPACE) ? [...spaces, PANEL_SPACE] : spaces;
  };

  /** The `spaces` that go with a request to the agent. */
  const spacesFor = (c: PanelContext, request: AgentRequest): RequestSpaces => {
    switch (c.get("scope")) {
      case "manager":
        if (!isManager(c)) throw new Refused(403, MANAGERS_ONLY);
        return "*";
      case "app":
        return reach(c);
      case "space": {
        const spaces = reach(c);
        // With the other operations `name` is an app; with these it is the name of a database.
        const ofApp = !request.op.startsWith("db-") && request.name === "panel";
        const withPanel = LIST_OPS.has(request.op) || ofApp;
        return withPanel ? spaces : [c.get("space")];
      }
      default:
        throw new Error(`${request.op}: a route with this scope must name the spaces itself`);
    }
  };

  /** Satu-satunya jalan ke agent: pesan galatnya sudah tanpa rahasia sebelum dicatat atau dikirim ke peramban. */
  const agentCall = async <T>(
    c: PanelContext,
    request: AgentRequest,
    spaces: RequestSpaces = spacesFor(c, request),
  ): Promise<T> => {
    // The complete list is for the monitor; managers see other spaces through `space-list` only.
    if (request.op === "list" && spaces === "*") throw new Error("list of all spaces in a route");
    try {
      return await deps.agent.call<T>({ ...request, spaces, actor: c.get("username") });
    } catch (error) {
      if (error instanceof AgentError && !(error instanceof NoAnswer))
        throw new AgentError(maskSecrets(error.message, request), error.code);
      throw error;
    }
  };

  // ---- Who owns what -----------------------------------------------------------------------

  /** Apps this request may see, straight from the agent. */
  const readApps = async (c: PanelContext) => {
    const spaces = reach(c);
    const question = store.ask();
    const apps = parseAnswer(listedAppsSchema, await agentCall(c, { op: "list" }, spaces));
    const owners = store.syncApps(spaces, apps, question);
    return apps.filter(({ name }) => {
      const owner = owners.get(name) ?? null;
      return owner !== null && spaces.includes(owner);
    });
  };
  const refreshes = createShare<unknown>({ keepMs: REFRESH_MS, now: deps.now });
  const refresh = (c: PanelContext) => refreshes.read(JSON.stringify(reach(c)), () => readApps(c));

  const owns = (c: PanelContext, name: string): boolean => {
    const owner = store.ownerOf(name);
    return owner !== null && reach(c).includes(owner);
  };
  /**
   * A test for app names: is this one of the apps this request may see? What the panel knows can be a minute old, so the
   * agent is asked once if one of `names` is not.
   */
  const reachable = async (
    c: PanelContext,
    names: string[],
  ): Promise<(name: string) => boolean> => {
    const spaces = reach(c);
    // With a single space the panel knows every owner, also without asking.
    if (spaces.length > 0 && store.everShared() && !names.every((name) => owns(c, name)))
      await refresh(c);
    return (name) => owns(c, name);
  };

  /** May this request open the app? Notes its space for the audit and for `refuseCode`. */
  const reachApp = async (c: PanelContext, name: string): Promise<boolean> => {
    if (!(await reachable(c, [name]))(name)) return false;
    const owner = store.ownerOf(name) as string;
    c.set("appSpace", owner);
    c.set("auditSpace", owner === PANEL_SPACE ? null : owner);
    return true;
  };

  /** Since when (epoch ms) this domain is of a space that the request may see; null = it is not, or nobody knows. */
  const domainSince = (c: PanelContext, domain: string): number | null => {
    const holders = store.holdersOf(domain);
    const spaces = reach(c);
    if (holders.length === 0) return !store.everShared() && spaces.includes(MAIN_SPACE) ? 0 : null;
    const own = holders.filter(({ space }) => spaces.includes(space));
    return own.length === 0 ? null : Math.min(...own.map(({ since }) => since));
  };
  const seesDomain = (c: PanelContext, domain: string) => domainSince(c, domain) !== null;
  const foreignDomain = (c: PanelContext, domain: string) =>
    store.holdersOf(domain).length > 0 && !seesDomain(c, domain);

  /**
   * A move is between two spaces and in neither. The agent shows it to whoever is in both; the panel knows of one of them,
   * the one that has the app.
   */
  const isOwnMove = (c: PanelContext, { type, target }: Pick<Job, "type" | "target">): boolean => {
    const owner = type === "app-move" && target !== null ? store.ownerOf(target) : null;
    return owner !== null && accessOf(c).spaces.includes(owner);
  };

  /** Checked in the panel too, although the agent filters its jobs by space. `spaces` = what was asked for. */
  const seesJob = (c: PanelContext, { space, type, target }: Job, spaces: string[]): boolean => {
    if (space === undefined) return !store.everShared() && isManager(c);
    return space === null ? isManager(c) || isOwnMove(c, { type, target }) : spaces.includes(space);
  };

  /** The space may have been lost while the body was read. */
  const stillAllowed = (c: PanelContext): void => {
    // Without an account the session is gone too, which the 2FA check reports.
    if (store.accessOf(c.get("user").id) === null) return;
    const scope = c.get("scope");
    const needsManager = scope === "manager" || c.get("asManager") === true;
    if (needsManager && !isManager(c)) throw new Refused(403, MANAGERS_ONLY);
    const spaces = reach(c);
    if (scope !== "app" || needsManager) return;
    const space = c.get("appSpace");
    if (space === undefined || !spaces.includes(space)) throw new Refused(404, NO_APP);
  };

  /** Lakukan satu aksi yang mengubah sesuatu di agent, dengan audit berhasil/gagal. */
  const record = async (
    c: PanelContext,
    entry: Action,
    run: () => Promise<unknown>,
  ): Promise<unknown> => {
    const { action, target, detail = null } = entry;
    if (entry.mayStopPanel) audit(c, action, target, true, detail);
    let answer: unknown;
    try {
      answer = await run();
    } catch (error) {
      if (error instanceof AgentError)
        audit(c, action, target, false, [detail, error.message].filter(Boolean).join(" — "));
      throw error;
    }
    if (!entry.mayStopPanel) {
      const text = entry.done ? entry.done() : detail;
      audit(c, action, target, true, text, undefined, entry.spaceOf?.(answer));
    }
    return answer;
  };
  /** The same for a single request. */
  const act = (c: PanelContext, entry: Action, request: AgentRequest, spaces?: RequestSpaces) =>
    record(c, entry, () => agentCall(c, request, spaces));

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
  const builds = createShare<Pick<z.infer<typeof appBuildSchema>, "build" | "failure">>({
    keepMs: BUILD_MS,
    now: deps.now,
  });
  /** When GitHub refused a question about the build of an app. */
  let refusals = new Map<string, number>();
  /** The main space keeps the key from before 0.6; so do the channels of the server. */
  const spaceKey = (c: PanelContext, key: string) => {
    const space = c.get("space") ?? MAIN_SPACE;
    return space === MAIN_SPACE ? key : `${space}:${key}`;
  };
  const testResults = (keyOf: (c: PanelContext, name: string) => string) => ({
    /** Mengembalikan waktu yang dicatat. */
    record(c: PanelContext, name: string, ok: boolean): string {
      const at = new Date(deps.now()).toISOString();
      deps.metrics.setValue(keyOf(c, name), JSON.stringify({ at, ok }));
      return at;
    },
    /** Kredensialnya berganti atau dihapus: hasil lama tidak berlaku lagi. */
    clear(c: PanelContext, name: string): void {
      if (deps.metrics.getValue(keyOf(c, name))) deps.metrics.setValue(keyOf(c, name), "");
    },
    read(c: PanelContext, name: string): { at: string; ok: boolean } | null {
      const text = deps.metrics.getValue(keyOf(c, name));
      return text ? (JSON.parse(text) as { at: string; ok: boolean }) : null;
    },
  });
  const channelTests = createTestLimiter(deps.now);

  return {
    audit,
    agentCall,
    act,
    record,
    isManager,
    reach,
    readApps,
    reachable,
    reachApp,
    spaceKey,

    /** For the one app route that managers may use from outside; false = the owner is not known. */
    reachAsManager(c: PanelContext, name: string): boolean {
      const owner = store.ownerOf(name);
      if (!isManager(c) || owner === null || owner === PANEL_SPACE) return false;
      c.set("appSpace", owner);
      c.set("auditSpace", owner);
      c.set("asManager", true);
      return true;
    },

    /**
     * For domains that need not have an app yet. null = none of them is known to be of an app in another space; the agent
     * has the last word.
     */
    refuseForeignDomains: (c: PanelContext, domains: string[]): Response | null =>
      domains.some((domain) => foreignDomain(c, domain)) ? c.json({ error: NO_DOMAIN }, 404) : null,

    /**
     * For changes. null = all of them are of apps in the active space. What the panel knows can be a minute old, so the
     * agent is asked once about a domain that nobody has.
     */
    async refuseDomains(c: PanelContext, domains: string[]): Promise<Response | null> {
      const known = () => domains.every((domain) => seesDomain(c, domain));
      if (!known()) await refresh(c);
      return known() ? null : c.json({ error: NO_DOMAIN }, 404);
    },

    seesDomain,

    /** Which alerts this request may see: by the space that they were opened for. */
    alertView(c: PanelContext): AlertView {
      // Alerts of panel 0.5 have no space. They are of the space that had the app or domain at that time.
      const sinceOf = (key: string): number | null => {
        const app = APP_ALERT.exec(key)?.[1];
        if (app === "panel") return isManager(c) ? 0 : null;
        if (app !== undefined) return owns(c, app) ? store.ownedSince(app) : null;
        const domain = CERT_ALERT.exec(key)?.[1];
        return domain === undefined ? null : domainSince(c, domain);
      };
      const known = new Map<string, number | null>();
      const legacy = ({ key, openedAt }: Alert): boolean => {
        const since = known.has(key) ? (known.get(key) ?? null) : sinceOf(key);
        known.set(key, since);
        return since !== null && openedAt >= since;
      };
      return { spaces: reach(c), manager: isManager(c), legacy };
    },

    seesJob,

    /** All spaces of the server (scope "manager" only); also remembers their names. */
    async readSpaces(c: PanelContext): Promise<SpaceView[]> {
      const question = store.ask();
      const answer = await agentCall(c, { op: "space-list" }, "*");
      const spaces = parseAnswer(spaceListSchema, answer);
      store.syncSpaces(spaces, question);
      return spaces.map(withoutPlaceholder);
    },

    /**
     * Daftar pekerjaan, dipakai bersama oleh semua tab. `drop` dipanggil setiap kali keadaannya diketahui berubah.
     */
    jobList: {
      async read(c: PanelContext): Promise<unknown> {
        const readList = async (spaces: RequestSpaces) => {
          const answer = await lists.read(JSON.stringify(spaces), () =>
            agentCall(c, { op: "job-list" }, spaces),
          );
          return parseAnswer(z.array(jobSchema), answer);
        };
        const spaces = reach(c);
        // A manager without any space (scopes.ts) follows the jobs of the server.
        if (spaces.length === 0)
          return isManager(c) ? (await readList("*")).filter(isServerJob) : [];
        const visible = (job: Job) => seesJob(c, job, spaces);
        // With a single space the agent shows all jobs at once.
        if (!store.everShared()) return (await readList(spaces)).filter(visible);
        // Otherwise jobs of the server, which are in no space, are shown for "*" only, and nothing else is.
        // Asked with all spaces of the user, because the agent shows a move only to who names both of its spaces.
        const [own, server] = await Promise.all([
          readList([...new Set([...spaces, ...accessOf(c).spaces])]),
          isManager(c) ? readList("*") : [],
        ]);
        // Only the jobs taken from it: with one space left, "*" is answered with all jobs.
        const serverJobs = server.filter(isServerJob);
        const known = new Set(serverJobs.map(({ id }) => id));
        return [
          ...own.filter((job) => !known.has(job.id) && (!isServerJob(job) || isOwnMove(c, job))),
          ...serverJobs,
        ]
          .filter(visible)
          .sort((a, b) => Date.parse(String(b.startedAt)) - Date.parse(String(a.startedAt)));
      },
      drop: lists.drop,
    },

    /** Jawaban keadaan sambungan, dipakai bersama per operasi. `drop` dipanggil setelah sambungannya berubah. */
    connections: {
      read: (
        c: PanelContext,
        op: "github-status" | "github-repos" | "dns-status" | "backup-status",
      ) => connections.read(`${c.get("space")} ${op}`, () => agentCall(c, { op })),
      drop: () => {
        connections.drop();
        progress.drop();
        builds.drop();
        refusals = new Map();
      },
    },

    /** Pull request and latest run of the setup of one app, shared by all tabs that follow it. */
    githubProgress: (c: PanelContext, name: string, fresh: boolean) =>
      progress.read(
        JSON.stringify([name, reach(c)]),
        () => agentCall(c, { op: "github-runs", name }),
        { fresh },
      ),

    /** The last build of one app and its open failure, shared by all tabs. */
    appBuild: (c: PanelContext, name: string) =>
      builds.read(JSON.stringify([name, reach(c)]), async () => {
        const asked = refusals;
        const at = asked.get(name);
        const isQuiet = at !== undefined && Math.abs(deps.now() - at) < REFUSED_MS;
        const request = { op: "app-build", name, ...(isQuiet ? { ask: false } : {}) };
        const { build, failure, refused } = parseAnswer(
          appBuildSchema,
          await agentCall(c, request),
        );
        if (refused) asked.set(name, deps.now());
        else if (!isQuiet) asked.delete(name);
        return { build, failure };
      }),

    /** Tes koneksi terakhir per sambungan. Hanya waktu dan hasilnya: alasan gagal dapat memuat rahasia. */
    connectionTests: testResults((c, name) => spaceKey(c, `connection-test:${name}`)),
    /** Of a space's own Telegram and Discord. Main's are kept apart from the server's, which main may use too. */
    ownChannelTests: testResults((c, name) => `${c.get("space")}:connection-test:${name}`),

    /** Counts a test message; the answer if there were too many. `space` = whose channel, null = the server's. */
    refuseChannelTest(c: PanelContext, space: string | null): Response | null {
      const key = space ?? "";
      if (channelTests.blocked(key)) return c.json({ error: TOO_MANY_TESTS }, 429);
      channelTests.fail(key);
      return null;
    },

    setDomainMode,
    /** The same for the domains of one app, in order; stops at the first that is refused. Repeating is safe. */
    async setDomainModes(c: PanelContext, modes: DomainDns[]): Promise<void> {
      for (const dns of modes) await setDomainMode(c, dns);
    },

    /** A text of the agent without the secrets of its request; for what an answer says about a failure. */
    maskSecrets,

    /** Ubah variabel lewat agent; hanya hasil mulai ulangnya yang dikembalikan. */
    async changeEnv(
      c: PanelContext,
      request: AgentRequest,
      spaces?: RequestSpaces,
    ): Promise<Restart> {
      const answer = await agentCall(c, request, spaces);
      const { restart } = parseAnswer(envChangeSchema, answer);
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
      stillAllowed(c);
      const result = stepUp(c.get("user"), c.get("sessionToken"), code);
      if (result.ok) return null;
      audit(c, action, target, false, result.error);
      if (result.status === 401) deleteCookie(c, SESSION_COOKIE, { path: "/" });
      return c.json({ error: result.error }, result.status);
    },

    /** Mulai satu pekerjaan di agent dan catat di audit dengan nama jenisnya. */
    async startJob(
      c: PanelContext,
      entry: Omit<Action, "action" | "target"> & { target?: string },
      job: {
        type: string;
        name?: string;
        args?: Record<string, unknown>;
        /** Secrets of the job: the agent hands them over in memory and never writes them down. */
        fileKey?: string;
        connection?: unknown;
      },
      spaces?: RequestSpaces,
    ): Promise<Job> {
      const action = { ...entry, action: job.type, target: entry.target ?? job.name ?? null };
      // Juga setelah ditolak: penolakannya dapat berarti ada pekerjaan yang belum ada di daftar.
      const answer = await act(c, action, { op: "job-start", ...job }, spaces).finally(lists.drop);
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
