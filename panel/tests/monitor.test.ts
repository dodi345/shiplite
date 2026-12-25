import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { type Agent, AgentError, type AgentRequest } from "../src/agent.js";
import { ConfigError, parseConfig } from "../src/config.js";
import {
  certProblem,
  durationText,
  localClock,
  resolvedText,
  summaryText,
  uptimeText,
} from "../src/monitor/messages.js";
import { createMonitor, type MonitorDeps, RULES } from "../src/monitor/monitor.js";
import { createMonitorStore, type MonitorStore } from "../src/monitor/store.js";
import {
  allowSlowConnect,
  type Channel,
  createChannels,
  createDiscordNotifier,
  createHeartbeat,
  createTelegram,
  createTelegramNotifier,
  discordText,
  NotifyError,
} from "../src/notify.js";
import type { CertResult, CpuTimes } from "../src/probe.js";
import type { ServerStats } from "../src/system.js";
import type { TunnelStatus } from "../src/tunnel.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 25 Nov 2026 10:00 UTC = 17:00 WIB (di luar jam ringkasan 08:00). */
const START = Date.UTC(2026, 10, 25, 10, 0, 0);
const ORIGIN = "https://panel.example.test";
const FAKE_TOKEN = `123456:${"x".repeat(35)}`;

const release = { release: "r1", sha: "abcdef1234", at: "2026-11-25T00:00:00.000Z" };

function nodeApp(name: string, port: number, extra: Record<string, unknown> = {}) {
  return {
    name,
    type: "node",
    domains: [`${name}.example.test`],
    port,
    health: "/api/health",
    memoryLimit: "300M",
    current: release,
    previous: null,
    lastDeploy: { ...release, result: "ok" },
    unit: {
      active: "active",
      sub: "running",
      restarts: 0,
      memoryBytes: 50_000_000,
      cpuNs: 1,
      since: "x",
    },
    ...extra,
  };
}

function staticApp(name: string) {
  return {
    name,
    type: "static",
    domains: [`${name}.example.test`, `www.${name}.example.test`],
    port: null,
    health: null,
    memoryLimit: null,
    current: release,
    previous: null,
    lastDeploy: { ...release, result: "ok" },
    unit: null,
  };
}

function serverStats(overrides: Partial<ServerStats> = {}): ServerStats {
  return {
    hostname: "vm",
    cpus: 1,
    load: [0.1, 0.2, 0.3],
    uptimeSeconds: 100,
    memory: { totalBytes: 1000, availableBytes: 500 },
    swap: { totalBytes: 2000, freeBytes: 2000 },
    disk: { totalBytes: 20_000, availableBytes: 12_000 },
    updatesPending: 0,
    rebootRequired: false,
    ...overrides,
  };
}

let now: number;
let store: MonitorStore;
let apps: Record<string, unknown>[];
/** Spaces whose list of databases cannot be read. */
let unreadable: string[] | Error;
let databaseBackups: Record<string, unknown>[];
let health: Record<number, number>;
let sites: Record<string, number>;
let certs: Record<string, CertResult>;
let stats: ServerStats;
let cpu: CpuTimes | null;
let sent: string[];
let telegramDown: boolean;
let agentDown: boolean;
let pings: number;
/** Keadaan tunnel menurut cloudflared; null = pintu tunnel tertutup. */
let tunnel: TunnelStatus | null;
let logs: string[];

beforeEach(() => {
  now = START;
  store = createMonitorStore(new DatabaseSync(":memory:"));
  apps = [nodeApp("words", 4300), staticApp("situs")];
  databaseBackups = [];
  unreadable = [];
  health = { 4300: 200 };
  sites = { "situs.example.test": 302 };
  certs = {};
  stats = serverStats();
  cpu = { idle: 100, total: 200 };
  sent = [];
  telegramDown = false;
  agentDown = false;
  pings = 0;
  tunnel = null;
  logs = [];
});

const allAlerts = () => store.listVisibleAlerts({ spaces: ["main"], manager: true }, {});

function makeMonitor(overrides: Partial<MonitorDeps> = {}) {
  const agent: Agent = {
    async call<T>({ op }: AgentRequest): Promise<T> {
      if (agentDown) throw new AgentError("agent tidak dapat dihubungi");
      if (op === "db-health") return structuredClone({ backups: databaseBackups }) as T;
      if (op === "db-overview") {
        if (unreadable instanceof Error) throw unreadable;
        return { services: [], databases: [], unreadable } as T;
      }
      return structuredClone(apps) as T;
    },
  };
  return createMonitor({
    store,
    agent,
    readStats: () => stats,
    readCpu: () => cpu,
    checkHealth: async (port) => ({ status: health[port] ?? 0, ms: 15 }),
    probeSite: async (domain) => ({ status: sites[domain] ?? 0, ms: 20 }),
    checkCert: async (domain) =>
      certs[domain] ?? { validTo: now + 60 * DAY, issuer: "Let's Encrypt", error: null },
    channels: [
      {
        name: "telegram",
        fingerprint: "bot-lama",
        notifier: {
          async send(text) {
            if (telegramDown) throw new NotifyError("Telegram tidak dapat dihubungi");
            sent.push(text);
          },
        },
      },
    ],
    heartbeat: async () => {
      pings += 1;
    },
    now: () => now,
    panelUrl: () => ORIGIN,
    tunnel: async () => tunnel,
    timeZone: "Asia/Jakarta",
    summaryTime: "08:00",
    log: (message) => logs.push(message),
    ...overrides,
  });
}

/** Satu putaran lalu maju satu menit. */
async function minutes(monitor: ReturnType<typeof createMonitor>, count: number) {
  for (let i = 0; i < count; i += 1) {
    await monitor.tick();
    now += MINUTE;
  }
}

describe("monitor: pencatatan metrik", () => {
  it("server + app tiap menit; CPU dari selisih /proc/stat; situs statis lewat Caddy", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    cpu = { idle: 150, total: 300 };
    await minutes(monitor, 1);

    const [latest, first] = store.lastServerSamples(2);
    expect(first?.cpu).toBeNull();
    expect(latest?.cpu).toBeCloseTo(0.5);
    expect(latest?.ts).toBe(START + MINUTE);

    expect(store.lastAppSamples("words", 1)[0]).toMatchObject({
      up: true,
      status: 200,
      active: "active",
      memory: 50_000_000,
      restarts: 0,
    });
    expect(store.lastAppSamples("situs", 1)[0]).toMatchObject({ up: true, status: 302 });
    expect(sent).toEqual([]);
    expect(monitor.lastTickAt()).toBe(START + MINUTE);
  });

  it("grafik: rata-rata per ember; uptime = pecahan menit sehat", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 2);
    health[4300] = 503;
    await minutes(monitor, 2);
    expect(store.uptime("words", START)).toBeCloseTo(0.5);
    const points = store.appSeries("words", START, 5 * MINUTE);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ t: START, up: 0.5, ms: 15, memory: 50_000_000 });
    const server = store.serverSeries(START, MINUTE);
    expect(server).toHaveLength(4);
    expect(server[0]).toMatchObject({ mem: 0.5, swap: 0, disk: 0.4 });
  });

  it("data lebih dari 8 hari dibuang (paling sering sekali per jam)", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    now += 9 * DAY;
    await minutes(monitor, 1);
    expect(store.lastServerSamples(10).map((s) => s.ts)).toEqual([START + MINUTE + 9 * DAY]);
    expect(store.lastAppSamples("words", 10)).toHaveLength(1);
  });
});

describe("monitor: peringatan app", () => {
  it("mati 3 menit berturut-turut → satu peringatan + satu pesan; pulih → satu pesan", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    health[4300] = 0;
    await minutes(monitor, RULES.appDownSamples - 1);
    expect(store.listOpenAlerts()).toEqual([]);
    await minutes(monitor, 1);
    expect(store.listOpenAlerts().map((a) => [a.key, a.level])).toEqual([
      ["app:words", "critical"],
    ]);
    await minutes(monitor, 3);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("🔴 words tidak sehat");
    expect(sent[0]).toContain("Pemeriksaan kesehatan /api/health: tidak menjawab");
    expect(sent[0]).toContain(`${ORIGIN}/apps/words`);

    health[4300] = 200;
    await minutes(monitor, 2);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(/^✅ Pulih: words tidak sehat \(setelah \d+ menit\)$/);
    expect(store.listOpenAlerts()).toEqual([]);
  });

  it("restart/deploy singkat (1–2 menit gagal) tidak memicu peringatan", async () => {
    const monitor = makeMonitor();
    health[4300] = 0;
    await minutes(monitor, 2);
    health[4300] = 200;
    await minutes(monitor, 1);
    health[4300] = 0;
    await minutes(monitor, 2);
    expect(sent).toEqual([]);
  });

  it("systemd failed = mati walau port menjawab; situs statis yang mati juga", async () => {
    apps = [
      nodeApp("words", 4300, {
        unit: { active: "failed", sub: "failed", restarts: 0, memoryBytes: null },
      }),
      staticApp("situs"),
    ];
    sites["situs.example.test"] = 0;
    await minutes(makeMonitor(), 3);
    expect(store.listOpenAlerts().map((a) => a.key)).toEqual(
      expect.arrayContaining(["app:words", "app:situs"]),
    );
    expect(sent.join("\n")).toContain("systemd: failed");
    expect(sent.join("\n")).toContain("Melalui Caddy (situs.example.test): tidak menjawab");
  });

  it("app python dipantau seperti app node: health check + systemd", async () => {
    apps = [nodeApp("tools", 4700, { type: "python", memoryLimit: "350M" })];
    health = { 4700: 200 };
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    expect(store.lastAppSamples("tools", 1)[0]).toMatchObject({
      up: true,
      status: 200,
      memory: 50_000_000,
    });
    health = { 4700: 0 };
    await minutes(monitor, 3);
    expect(store.listOpenAlerts().map((a) => a.key)).toEqual(["app:tools"]);
    expect(sent.join("\n")).toContain("Pemeriksaan kesehatan /api/health: tidak menjawab");
  });

  it("app php dan binary dipantau seperti app node: health check + systemd", async () => {
    apps = [nodeApp("blog", 4710, { type: "php" }), nodeApp("api", 4720, { type: "binary" })];
    health = { 4710: 200, 4720: 200 };
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    for (const name of ["blog", "api"])
      expect(store.lastAppSamples(name, 1)[0]).toMatchObject({
        up: true,
        status: 200,
        memory: 50_000_000,
      });
    health = { 4710: 0, 4720: 0 };
    await minutes(monitor, 3);
    expect(
      store
        .listOpenAlerts()
        .map((a) => a.key)
        .sort(),
    ).toEqual(["app:api", "app:blog"]);
  });

  it("tipe app yang belum dikenal panel tidak membuat seluruh daftar gagal dibaca", async () => {
    apps = [nodeApp("words", 4300), nodeApp("baru", 4800, { type: "ruby" })];
    await minutes(makeMonitor(), 3);
    expect(store.lastAppSamples("words", 1)[0]).toMatchObject({ up: true });
    expect(store.lastAppSamples("baru", 1)).toEqual([]);
    expect(store.listOpenAlerts()).toEqual([]);
  });

  it("app yang belum pernah deploy dilewati; app yang dihapus → peringatannya ditutup", async () => {
    apps = [nodeApp("baru", 4400, { current: null, unit: null, lastDeploy: null })];
    const monitor = makeMonitor();
    await minutes(monitor, 3);
    expect(store.lastAppSamples("baru", 1)).toEqual([]);

    apps = [nodeApp("words", 4300)];
    health[4300] = 0;
    await minutes(monitor, 3);
    expect(store.findOpenAlert("app:words")).not.toBeNull();
    apps = [];
    await minutes(monitor, 1);
    expect(store.findOpenAlert("app:words")).toBeNull();
  });

  it("crash: restart otomatis systemd bertambah → satu kejadian", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    apps = [
      nodeApp("words", 4300, {
        unit: { active: "active", sub: "running", restarts: 2, memoryBytes: 1 },
      }),
    ];
    await minutes(monitor, 2);
    expect(sent).toEqual([
      expect.stringContaining("🟠 words berhenti mendadak dan dimulai ulang oleh systemd"),
    ]);
    expect(allAlerts()[0]).toMatchObject({ key: "crash:words", kind: "event" });
  });

  it("deploy gagal / rollback (lastDeploy): pertama kali hanya jadi patokan", async () => {
    apps = [
      nodeApp("words", 4300, {
        lastDeploy: {
          ...release,
          sha: "0000000aaa",
          at: "2026-11-24T00:00:00.000Z",
          result: "failed",
          error: "lama",
        },
      }),
    ];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    expect(sent).toEqual([]);

    apps = [
      nodeApp("words", 4300, {
        lastDeploy: {
          ...release,
          sha: "1111111bbb",
          at: "2026-11-25T10:01:00.000Z",
          result: "failed",
          error: "health check gagal",
        },
      }),
    ];
    await minutes(monitor, 2);
    expect(sent).toEqual([
      expect.stringMatching(
        /^🔴 Deployment words gagal \(1111111\)\nhealth check gagal\. Versi sebelumnya tetap berjalan\./,
      ),
    ]);

    apps = [
      nodeApp("words", 4300, {
        lastDeploy: {
          ...release,
          sha: "2222222ccc",
          at: "2026-11-25T10:05:00.000Z",
          result: "rollback",
        },
      }),
    ];
    await minutes(monitor, 1);
    expect(sent[1]).toContain("🟠 words dikembalikan ke versi 2222222");
    expect(sent).toHaveLength(2);
  });

  it("deployment pertama yang gagal: tidak ada versi sebelumnya yang berjalan", async () => {
    apps = [nodeApp("words", 4300, { current: null })];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    apps = [
      nodeApp("words", 4300, {
        current: null,
        lastDeploy: {
          ...release,
          at: "2026-11-25T10:01:00.000Z",
          result: "failed",
          error: "npm ci gagal",
        },
      }),
    ];
    await minutes(monitor, 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("npm ci gagal.");
    expect(sent[0]).not.toContain("Versi sebelumnya");
  });

  it("platform lama tanpa lastDeploy tetap jalan", async () => {
    apps = [{ ...nodeApp("words", 4300), lastDeploy: undefined }];
    await minutes(makeMonitor(), 2);
    expect(store.lastAppSamples("words", 1)[0]?.up).toBe(true);
    expect(logs).toEqual([]);
  });

  it("agent tidak dapat dihubungi 3 menit → peringatan; metrik server tetap dicatat", async () => {
    agentDown = true;
    const monitor = makeMonitor();
    await minutes(monitor, RULES.agentFailures);
    expect(store.findOpenAlert("agent")?.level).toBe("critical");
    expect(store.lastServerSamples(10)).toHaveLength(3);
    expect(logs).toHaveLength(1); // log yang sama tidak diulang tiap menit
    agentDown = false;
    await minutes(monitor, 1);
    expect(store.findOpenAlert("agent")).toBeNull();
    expect(sent.at(-1)).toContain("✅ Pulih: Agent Shiplite");
  });
});

describe("monitor: explained failures", () => {
  const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();
  const MARK = "PENANDA-BARIS-LOG";
  const failure = (id: string, minutes: number, extra: Record<string, unknown> = {}) => ({
    id,
    at: at(minutes),
    source: "github",
    sha: "1111111bbb",
    commitTitle: "Ubah harga",
    branch: "main",
    known: true,
    title: "Versi PHP tidak cocok",
    text: "Paket contoh/paket hanya mendukung PHP 8.4.",
    fix: 'Ubah "php" menjadi "8.4" di deploy.json, lalu push.',
    action: { kind: "edit-manifest", value: null, manager: false },
    step: "Pasang paket",
    run: { id: 7, attempt: 1, url: "https://github.com/contoh/words/actions/runs/7" },
    count: 1,
    ...extra,
  });
  const words = (extra: Record<string, unknown>) => {
    apps = [nodeApp("words", 4300, extra)];
  };
  const failedDeploy = (minutes: number) => ({
    lastDeploy: { ...release, sha: "1111111bbb", at: at(minutes), result: "failed", error: MARK },
  });

  it("one message with the cause, what to do and the address of the panel", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    words({ failure: failure("a", 1) });
    await minutes(monitor, 3);
    expect(sent).toEqual([
      `🔴 Deployment words gagal (1111111)\nVersi PHP tidak cocok. Ubah "php" menjadi "8.4" di deploy.json, lalu push. Versi sebelumnya tetap berjalan.\n${ORIGIN}/apps/words`,
    ]);
    expect(allAlerts()).toMatchObject([{ key: "deploy:words", kind: "event", level: "critical" }]);
  });

  it("a first deployment that fails: no version before it runs", async () => {
    words({ current: null, failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    words({ current: null, failure: failure("a", 1) });
    await minutes(monitor, 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain("Versi sebelumnya");
  });

  it("a failure on the server is told once, not from lastDeploy as well", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    words({ ...failedDeploy(1), failure: failure("a", 1, { source: "server", run: null }) });
    await minutes(monitor, 2);
    // GitHub adds its run later.
    words({ ...failedDeploy(1), failure: failure("a", 1, { source: "server" }) });
    await minutes(monitor, 1);
    expect(sent).toEqual([expect.stringContaining("Versi PHP tidak cocok.")]);
  });

  /** What was said before the engine explained failures. */
  const PLAIN = `🔴 Deployment words gagal (1111111)\napp crash saat start. Versi sebelumnya tetap berjalan.\n${ORIGIN}/apps/words`;
  const plainDeploy = (minutes: number) => ({
    lastDeploy: { ...failedDeploy(minutes).lastDeploy, error: "app crash saat start" },
  });

  it.each([
    ["there is none", () => null],
    ["it is of another commit", () => failure("a", 3, { sha: "9999999eee" })],
    ["it is older", () => failure("a", 1)],
  ])("a failed deployment whose record is missing is told in the old words: %s", async (_, get) => {
    // Known already, so that only the deployment is news.
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    words({ failure: get() });
    await minutes(monitor, 2);
    sent.length = 0;
    words({ ...plainDeploy(2), failure: get() });
    await minutes(monitor, 3);
    expect(sent).toEqual([PLAIN]);
  });

  it("the record that appears a round later is the same failure; the next one is told", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    words({ ...plainDeploy(1), failure: null });
    await minutes(monitor, 1);
    words({ ...plainDeploy(1), failure: failure("a", 1, { source: "server", run: null }) });
    // Also when the panel starts again in between.
    await minutes(makeMonitor(), 2);
    expect(sent).toEqual([PLAIN]);
    // The same cause again.
    words({
      ...plainDeploy(3),
      failure: failure("a", 3, { source: "server", run: null, count: 2 }),
    });
    await minutes(monitor, 1);
    expect(sent).toEqual([PLAIN]);
    // The same commit again, and now it does not come as far as the server.
    words({ ...plainDeploy(1), failure: failure("b", 4, { title: "Tes gagal" }) });
    await minutes(monitor, 2);
    expect(sent).toEqual([PLAIN, expect.stringContaining("Tes gagal.")]);
  });

  it("the very first deployment of an app fails: told once, with and without a record", async () => {
    const never = { current: null, lastDeploy: null, failure: null };
    apps = [nodeApp("words", 4300, never), nodeApp("kasir", 4300, never)];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    const record = failure("a", 1, { source: "server", run: null });
    apps[0] = nodeApp("words", 4300, { ...never, ...plainDeploy(1) });
    apps[1] = nodeApp("kasir", 4300, { ...never, ...plainDeploy(1), failure: record });
    await minutes(monitor, 1);
    apps[0] = nodeApp("words", 4300, { ...never, ...plainDeploy(1), failure: record });
    await minutes(monitor, 2);
    expect(sent).toEqual([
      `🔴 Deployment words gagal (1111111)\napp crash saat start.\n${ORIGIN}/apps/words`,
      expect.stringContaining("Deployment kasir gagal (1111111)\nVersi PHP tidak cocok."),
    ]);
  });

  it("the same cause again on the server, with a higher count, is covered by its record", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    for (const count of [1, 2, 3]) {
      words({ ...plainDeploy(count), failure: failure("a", count, { source: "server", count }) });
      await minutes(monitor, 1);
    }
    expect(sent).toHaveLength(1);
  });

  it("the same cause again, with a higher count, sends nothing; another cause, or the same after a version that worked, does", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    for (const count of [1, 2, 3]) {
      words({ failure: failure("a", count, { count }) });
      await minutes(monitor, 1);
    }
    expect(sent).toHaveLength(1);
    words({ failure: failure("b", 5, { title: "Tes gagal" }) });
    await minutes(monitor, 1);
    expect(sent).toHaveLength(2);
    words({ failure: null });
    await minutes(monitor, 1);
    words({ failure: failure("c", 7) });
    await minutes(monitor, 1);
    expect(sent).toHaveLength(3);
  });

  it("the first look is the baseline, also for an old build that is only found after it", async () => {
    apps = [
      nodeApp("words", 4300, { failure: failure("a", -60) }),
      nodeApp("kasir", 4300, { failure: null }),
    ];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    // Found by the first builds-watch: it failed long before the upgrade.
    apps[1] = nodeApp("kasir", 4300, { failure: failure("b", -3 * 24 * 60) });
    await minutes(monitor, 2);
    // The panel starts again.
    await minutes(makeMonitor(), 1);
    expect(sent).toEqual([]);
    apps[1] = nodeApp("kasir", 4300, { failure: failure("c", 3) });
    await minutes(monitor, 1);
    expect(sent).toEqual([expect.stringContaining("Deployment kasir gagal")]);
  });

  it.each([
    ["the first look", -60],
    ["the first builds-watch", null],
  ])("the same cause again after the baseline of %s is told, once", async (_, first) => {
    words({ failure: first === null ? null : failure("a", first) });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    words({ failure: failure("a", -60) });
    await minutes(monitor, 1);
    expect(sent).toEqual([]);
    // The engine keeps the id while the cause repeats.
    for (const count of [2, 3, 4]) {
      words({ failure: failure("a", count, { count }) });
      await minutes(monitor, 1);
    }
    expect(sent).toHaveLength(1);
  });

  describe("of an unknown cause has words of its own", () => {
    const unknown = (extra: Record<string, unknown>) =>
      failure("a", 1, {
        known: false,
        title: "Penyebabnya belum dikenali",
        text: "Shiplite belum mengenali penyebab kegagalan ini.",
        fix: "Baca baris log yang ditampilkan sebagai bukti, atau buka log lengkapnya.",
        action: null,
        evidence: [MARK],
        ...extra,
      });
    const message = (reason: string) => [
      `🔴 Deployment words gagal (1111111)\nPenyebabnya belum dikenali.${reason} Buktinya dapat dibaca di halaman aplikasi di panel. Versi sebelumnya tetap berjalan.\n${ORIGIN}/apps/words`,
    ];
    it.each([
      ["the step", { step: "Build" }, plainDeploy(1), ' Langkah yang gagal: "Build".'],
      ["what the server said", { step: null }, plainDeploy(1), " app crash saat start."],
      ["not of another deployment", { step: null }, plainDeploy(-5), ""],
      ["neither", { step: null }, {}, ""],
    ])("%s", async (_, extra, deployed, reason) => {
      words({ failure: null });
      const monitor = makeMonitor();
      await minutes(monitor, 1);
      if ("lastDeploy" in deployed && Date.parse(deployed.lastDeploy.at) < START) {
        words({ ...deployed, failure: null });
        await minutes(monitor, 1);
        sent.length = 0;
      }
      words({ ...deployed, failure: unknown(extra) });
      await minutes(monitor, 2);
      expect(sent).toEqual(message(reason));
    });
  });

  it("a clock that goes back does not make failures old news", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    now -= 24 * 60 * MINUTE;
    await minutes(monitor, 1);
    words({ failure: failure("a", -24 * 60 + 3) });
    await minutes(monitor, 3);
    expect(sent).toHaveLength(1);
  });

  it("a rollback is still told from lastDeploy", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    const lastDeploy = { ...release, sha: "2222222ccc", at: at(1), result: "rollback" };
    words({ failure: null, lastDeploy });
    await minutes(monitor, 2);
    expect(sent).toEqual([expect.stringContaining("words dikembalikan ke versi 2222222")]);
  });

  it("no line of the log is in a message or an alert, also if the engine sends them", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    const evidence = [MARK];
    words({ ...failedDeploy(1), failure: failure("a", 1, { evidence, text: MARK, step: MARK }) });
    await minutes(monitor, 1);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify([sent, allAlerts(), logs])).not.toContain(MARK);
  });

  it("a failure that cannot be read does not hide the apps: lastDeploy is used", async () => {
    words({ failure: null });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    words({ ...failedDeploy(1), failure: { id: 5 } });
    await minutes(monitor, 1);
    expect(store.lastAppSamples("words", 9)).toHaveLength(2);
    expect(sent).toHaveLength(1);
    expect(logs).toEqual([]);
  });
});

describe("monitor: builds on GitHub", () => {
  /** Answers builds-watch with `watch`; everything else as usual. */
  function watching(watch: () => unknown) {
    const asked: number[] = [];
    const agent: Agent = {
      async call<T>({ op }: AgentRequest): Promise<T> {
        if (op === "builds-watch") {
          asked.push((now - START) / MINUTE);
          return (await watch()) as T;
        }
        if (op === "db-health") return { backups: [] } as T;
        return structuredClone(apps) as T;
      },
    };
    return { asked, monitor: makeMonitor({ agent }) };
  }

  it("are looked at every 5 minutes", async () => {
    const { asked, monitor } = watching(() => [{ space: "main", problem: null }]);
    await minutes(monitor, 12);
    expect(asked).toEqual([0, 5, 10]);
    expect(logs).toEqual([]);
  });

  it("a clock that goes back does not stop it", async () => {
    const { asked, monitor } = watching(() => []);
    await minutes(monitor, 1);
    now -= 24 * 60 * MINUTE;
    await minutes(monitor, 7);
    expect(asked).toHaveLength(3);
  });

  it("a slow answer delays no other alert, and there are never two at a time", async () => {
    let answer = (_: unknown) => {};
    const { asked, monitor } = watching(() => new Promise((resolve) => (answer = resolve)));
    await minutes(monitor, 1);
    health[4300] = 0;
    await minutes(monitor, 11);
    expect(sent).toEqual([expect.stringContaining("words tidak sehat")]);
    expect(asked).toEqual([0]);
    answer([]);
    await new Promise((resolve) => setImmediate(resolve));
    await minutes(monitor, 1);
    expect(asked).toEqual([0, 12]);
  });

  it("an engine that does not know it is asked again once an hour, without a word", async () => {
    const { asked, monitor } = watching(() => {
      throw new AgentError("operasi tidak dikenal");
    });
    await minutes(monitor, 125);
    expect(asked).toEqual([0, 60, 120]);
    expect([logs, sent, store.listOpenAlerts()]).toEqual([[], [], []]);
  });

  it("another error is logged, raises no alert, and is tried again after 5 minutes", async () => {
    const { asked, monitor } = watching(() => {
      throw new AgentError("agent tidak menjawab");
    });
    await minutes(monitor, 11);
    expect(asked).toEqual([0, 5, 10]);
    expect(logs).toEqual(["[monitor] build di GitHub: agent tidak menjawab"]);
    expect([sent, store.listOpenAlerts()]).toEqual([[], []]);
  });

  it("the problem of a space is logged once until it is solved, whatever its words", async () => {
    let left = 40;
    let problem = (): string | null => `batas permintaan tercapai; coba lagi dalam ${left--} menit`;
    const { monitor } = watching(() => [{ space: "main", problem: problem() }]);
    await minutes(monitor, 41);
    expect(logs).toEqual([
      "[monitor] build di GitHub: batas permintaan tercapai; coba lagi dalam 40 menit",
    ]);
    problem = () => null;
    await minutes(monitor, 5);
    problem = () => "akses ditolak";
    await minutes(monitor, 10);
    expect(logs.slice(1)).toEqual(["[monitor] build di GitHub: akses ditolak"]);
    expect([sent, store.listOpenAlerts()]).toEqual([[], []]);
  });

  it("are left alone while the agent does not answer", async () => {
    agentDown = true;
    const calls: string[] = [];
    const agent: Agent = {
      async call<T>({ op }: AgentRequest): Promise<T> {
        calls.push(op);
        throw new AgentError("agent tidak dapat dihubungi");
      },
    };
    await minutes(makeMonitor({ agent }), 3);
    expect(calls).toEqual(["list", "list", "list"]);
  });
});

describe("monitor: backup off-site", () => {
  const backup = (extra: Record<string, unknown>) => ({
    enabled: true,
    lastAt: new Date(START - HOUR).toISOString(),
    ok: true,
    bytes: 4096,
    error: null,
    lastSuccessAt: new Date(START - HOUR).toISOString(),
    ...extra,
  });

  it("gagal → kritis sekali; berhasil lagi → pulih", async () => {
    apps = [
      nodeApp("words", 4300, {
        backup: backup({ ok: false, error: "Penyimpanan menolak PUT (403 AccessDenied)" }),
      }),
    ];
    const monitor = makeMonitor();
    await minutes(monitor, 2);
    expect(store.findOpenAlert("backup:words")).toMatchObject({
      level: "critical",
      title: "Cadangan words gagal",
      detail:
        "Penyimpanan menolak PUT (403 AccessDenied). Buka Cadangan di panel untuk melihat penyebabnya dan mencoba lagi.",
    });
    expect(sent).toEqual([expect.stringContaining("Penyimpanan menolak PUT (403 AccessDenied)")]);
    apps = [nodeApp("words", 4300, { backup: backup({}) })];
    await minutes(monitor, 1);
    expect(store.findOpenAlert("backup:words")).toBeNull();
    expect(sent.at(-1)).toContain("✅ Pulih: Cadangan words gagal");
  });

  it("tidak ada yang berhasil > 26 jam → peringatan terlambat", async () => {
    const old = new Date(START - 30 * HOUR).toISOString();
    apps = [nodeApp("words", 4300, { backup: backup({ lastAt: old, lastSuccessAt: old }) })];
    await minutes(makeMonitor(), 1);
    expect(store.findOpenAlert("backup:words")).toMatchObject({
      level: "warning",
      title: "Cadangan words terlambat",
    });
  });

  it("the storage was connected again: late only when the next nightly run has passed", async () => {
    const old = new Date(START - 400 * HOUR).toISOString();
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    apps = [nodeApp("words", 4300, { backup: backup({ lastAt: old, lastSuccessAt: old }) })];
    await minutes(monitor, 1);
    expect(store.findOpenAlert("backup:words")).toBeNull();
    now = START + RULES.backupStaleMs + HOUR;
    await minutes(monitor, 1);
    expect(store.findOpenAlert("backup:words")).toMatchObject({ level: "warning" });
  });

  it("pesan engine yang sudah diakhiri titik tidak mendapat titik kedua", async () => {
    apps = [nodeApp("words", 4300, { backup: backup({ ok: false, error: "Kunci ditolak." }) })];
    await minutes(makeMonitor(), 1);
    expect(store.findOpenAlert("backup:words")?.detail).toBe(
      "Kunci ditolak. Buka Cadangan di panel untuk melihat penyebabnya dan mencoba lagi.",
    );
    expect(sent.at(-1)).toContain(`${ORIGIN}/backups/words`);
  });

  it("backup belum diatur, app tanpa backup, atau belum pernah jalan → tanpa peringatan", async () => {
    apps = [
      nodeApp("a", 4300, { backup: null }),
      nodeApp("b", 4301, { backup: backup({ enabled: false, ok: false }) }),
      nodeApp("c", 4302, { backup: backup({ lastAt: null, ok: null, lastSuccessAt: null }) }),
      nodeApp("d", 4303),
    ];
    health = { 4300: 200, 4301: 200, 4302: 200, 4303: 200 };
    await minutes(makeMonitor(), 2);
    expect(store.listOpenAlerts().filter((a) => a.key.startsWith("backup:"))).toEqual([]);
  });

  it("ringkasan harian menyebut hasil backup", async () => {
    now = Date.UTC(2026, 10, 25, 1, 0, 0); // 08:00 WIB
    apps = [
      nodeApp("words", 4300, { backup: backup({ bytes: 2048 }) }),
      nodeApp("lajur", 4301, { backup: backup({ bytes: 2048 }) }),
    ];
    health = { 4300: 200, 4301: 200 };
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    expect(sent.find((t) => t.startsWith("📋"))).toContain(
      "Cadangan: 2 aplikasi berhasil (4.0 KB)\n",
    );
  });

  it("the daily summary names the apps whose backup has warnings", async () => {
    now = Date.UTC(2026, 10, 25, 1, 0, 0);
    apps = [
      nodeApp("words", 4300, { backup: backup({ bytes: 2048, warnings: 2 }) }),
      nodeApp("lajur", 4301, { backup: backup({ bytes: 2048, warnings: 0 }) }),
      nodeApp("toko", 4302, { backup: backup({ bytes: 2048, warnings: 1 }) }),
    ];
    health = { 4300: 200, 4301: 200, 4302: 200 };
    await minutes(makeMonitor(), 1);
    const summary = () => sent.findLast((t) => t.startsWith("📋"));
    expect(summary()).toContain(
      "Cadangan: 3 aplikasi berhasil (6.0 KB). Ada catatan untuk words, toko; lihat halaman Cadangan\n",
    );
    expect(store.listOpenAlerts()).toEqual([]);
  });
});

describe("monitor: database backups", () => {
  const ago = (hours: number) => new Date(START - hours * HOUR).toISOString();
  const database = (extra: Record<string, unknown> = {}) => ({
    space: "main",
    id: "dtoko0001",
    name: "toko",
    ok: true,
    at: ago(1),
    lastSuccessAt: ago(1),
    error: null,
    ...extra,
  });
  const KEY = "db-backup:dtoko0001";

  it("failed: critical once, with the link to its page; succeeds again: solved", async () => {
    databaseBackups = [database({ ok: false, error: "Penyimpanan menolak PUT" })];
    const monitor = makeMonitor();
    await minutes(monitor, 2);
    expect(store.findOpenAlert(KEY)).toMatchObject({
      level: "critical",
      title: "Cadangan database toko gagal",
      space: "main",
    });
    expect(sent).toEqual([expect.stringContaining(`${ORIGIN}/databases/dtoko0001`)]);
    expect(sent[0]).toContain("Penyimpanan menolak PUT.");
    databaseBackups = [database()];
    await minutes(monitor, 1);
    expect(store.findOpenAlert(KEY)).toBeNull();
    expect(sent.at(-1)).toContain("✅ Pulih: Cadangan database toko gagal");
  });

  it("no success for more than 26 hours: late, each database with its own key", async () => {
    databaseBackups = [
      database({ at: ago(30), lastSuccessAt: ago(30) }),
      database({ id: "dtoko0002", name: "lama", ok: false, error: "Ditolak." }),
    ];
    await minutes(makeMonitor(), 1);
    expect(store.findOpenAlert(KEY)).toMatchObject({
      level: "warning",
      title: "Cadangan database toko terlambat",
    });
    expect(store.findOpenAlert("db-backup:dtoko0002")).toMatchObject({ level: "critical" });
  });

  it("never run: no alert", async () => {
    databaseBackups = [database({ ok: null, at: null, lastSuccessAt: null })];
    await minutes(makeMonitor(), 1);
    expect(store.listOpenAlerts()).toEqual([]);
  });

  it("no longer planned or removed: closed without a message", async () => {
    databaseBackups = [database({ ok: false, error: "x" })];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    databaseBackups = [];
    await minutes(monitor, 1);
    expect(store.findOpenAlert(KEY)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("a space that is missing because its list cannot be read keeps its alerts", async () => {
    databaseBackups = [database({ ok: false, error: "x" })];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    databaseBackups = [];
    for (const answer of [["main"], new AgentError("agent tidak menjawab")]) {
      unreadable = answer;
      await minutes(monitor, 2);
      expect(store.findOpenAlert(KEY)).not.toBeNull();
    }
    // Readable again, and really not there any more.
    unreadable = [];
    await minutes(monitor, 1);
    expect(store.findOpenAlert(KEY)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("backed up again after a pause: late only when the next nightly run has passed", async () => {
    const paused = database({ at: ago(400), lastSuccessAt: ago(400) });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    databaseBackups = [paused];
    await minutes(monitor, 2);
    now = START + RULES.backupStaleMs - HOUR;
    // The panel was started again in between.
    await minutes(makeMonitor(), 1);
    expect(store.listOpenAlerts()).toEqual([]);
    now = START + RULES.backupStaleMs + HOUR;
    await minutes(monitor, 1);
    expect(store.findOpenAlert(KEY)).toMatchObject({ title: "Cadangan database toko terlambat" });
    // Switched off and on once more: the wait starts again.
    databaseBackups = [];
    await minutes(monitor, 1);
    databaseBackups = [paused];
    await minutes(monitor, 1);
    expect(store.findOpenAlert(KEY)).toBeNull();
  });

  it("an unreadable list does not start the wait again", async () => {
    databaseBackups = [database({ at: ago(30), lastSuccessAt: ago(30) })];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    const listed = databaseBackups;
    databaseBackups = [];
    unreadable = ["main"];
    await minutes(monitor, 1);
    databaseBackups = listed;
    await minutes(monitor, 1);
    expect(store.findOpenAlert(KEY)).toMatchObject({ level: "warning" });
    expect(sent).toHaveLength(1);
  });

  it("an engine without the operation: nothing is logged and the rest goes on", async () => {
    const agent: Agent = {
      async call<T>({ op }: AgentRequest): Promise<T> {
        if (op === "db-health") throw new AgentError("operasi tidak dikenal");
        return structuredClone(apps) as T;
      },
    };
    await minutes(makeMonitor({ agent }), 3);
    expect(logs).toEqual([]);
    expect(store.lastAppSamples("words", 1)).toHaveLength(1);
  });

  it("an answer that cannot be read closes nothing, and is logged", async () => {
    databaseBackups = [database({ ok: false, error: "x" })];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    databaseBackups = [{ id: 1 }];
    await minutes(monitor, 1);
    expect(store.findOpenAlert(KEY)).not.toBeNull();
    expect(logs).toEqual([expect.stringContaining("cadangan database")]);
  });
});

describe("monitor: peringatan server", () => {
  it("RAM tersedia < 10% selama 5 menit → peringatan; pulih ≥ 15% (bukan di 12%)", async () => {
    const monitor = makeMonitor();
    stats = serverStats({ memory: { totalBytes: 1000, availableBytes: 50 } });
    await minutes(monitor, RULES.ramLowSamples - 1);
    expect(store.findOpenAlert("ram")).toBeNull();
    await minutes(monitor, 1);
    expect(store.findOpenAlert("ram")).not.toBeNull();
    stats = serverStats({ memory: { totalBytes: 1000, availableBytes: 120 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("ram")).not.toBeNull();
    stats = serverStats({ memory: { totalBytes: 1000, availableBytes: 200 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("ram")).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it("disk ≥ 85% → peringatan (≥ 95% kritis); pulih di bawah 80%", async () => {
    const monitor = makeMonitor();
    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 4 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("disk")?.level).toBe("critical");
    expect(sent[0]).toContain("Disk hampir penuh");
    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 18 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("disk")).not.toBeNull();
    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 25 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("disk")).toBeNull();
  });

  it("disk terisi pelan-pelan: peringatan → kritis dikirim lagi; turun sedikit tidak menurunkan level; detail selalu terbaru", async () => {
    const monitor = makeMonitor();
    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 14 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("disk")).toMatchObject({
      level: "warning",
      detail: expect.stringContaining("86%"),
    });
    expect(sent).toHaveLength(1);

    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 4 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("disk")).toMatchObject({
      level: "critical",
      detail: expect.stringContaining("96%"),
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(/^🔴 Disk hampir penuh/);
    expect(sent[1]).toContain("96%");

    // Masih ≥ 85%: tetap satu peringatan terbuka, level puncak dipertahankan, tanpa pesan baru.
    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 10 } });
    await minutes(monitor, 1);
    expect(store.findOpenAlert("disk")).toMatchObject({
      level: "critical",
      detail: expect.stringContaining("90%"),
    });
    expect(sent).toHaveLength(2);
    expect(store.listOpenAlerts().filter((a) => a.key === "disk")).toHaveLength(1);
  });
});

describe("monitor: sertifikat", () => {
  it("dicek saat start dan tiap 12 jam; domain baru langsung dicek; domain hilang dihapus", async () => {
    const checked: string[] = [];
    const monitor = makeMonitor({
      checkCert: async (domain) => {
        checked.push(domain);
        return { validTo: now + 60 * DAY, issuer: "Let's Encrypt", error: null };
      },
    });
    await minutes(monitor, 1);
    expect(checked).toEqual(["words.example.test", "situs.example.test", "www.situs.example.test"]);
    await minutes(monitor, 5);
    expect(checked).toHaveLength(3);

    apps = [nodeApp("words", 4300), nodeApp("baru", 4400)];
    health[4400] = 200;
    await minutes(monitor, 1);
    expect(checked.at(-1)).toBe("baru.example.test");
    expect(store.listCerts().map((c) => c.domain)).toEqual([
      "baru.example.test",
      "words.example.test",
    ]);

    now += 12 * HOUR;
    await minutes(monitor, 1);
    expect(checked).toHaveLength(6);
  });

  it("< 14 hari → peringatan, < 7 kritis, error → kritis; diperpanjang → pulih", async () => {
    certs["words.example.test"] = { validTo: START + 10 * DAY, issuer: "LE", error: null };
    certs["situs.example.test"] = { validTo: null, issuer: null, error: "CERT_HAS_EXPIRED" };
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    expect(store.findOpenAlert("cert:words.example.test")).toMatchObject({
      level: "warning",
      title: "Sertifikat words.example.test tinggal 10 hari",
    });
    expect(store.findOpenAlert("cert:situs.example.test")).toMatchObject({
      level: "critical",
      detail:
        "Sertifikat sudah kedaluwarsa (CERT_HAS_EXPIRED). Pastikan DNS domain mengarah ke server ini, lalu periksa log Caddy (journalctl -u caddy).",
    });
    expect(store.findOpenAlert("cert:www.situs.example.test")).toBeNull();

    certs["words.example.test"] = { validTo: START + 90 * DAY, issuer: "LE", error: null };
    now += 12 * HOUR;
    await minutes(monitor, 1);
    expect(store.findOpenAlert("cert:words.example.test")).toBeNull();
    expect(sent.join("\n")).toContain("✅ Pulih: Sertifikat words.example.test tinggal 10 hari");
  });

  it("a new domain without a certificate yet: looked at every minute, and no alert when it arrives within 10 minutes", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    apps.push(nodeApp("baru", 4301));
    health[4301] = 200;
    certs["baru.example.test"] = {
      validTo: null,
      issuer: null,
      error: "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR",
    };
    await minutes(monitor, 9);
    expect(store.findOpenAlert("cert:baru.example.test")).toBeNull();
    certs["baru.example.test"] = { validTo: now + 90 * DAY, issuer: "LE", error: null };
    await minutes(monitor, 1);
    expect(store.listCerts().find((c) => c.domain === "baru.example.test")?.error).toBeNull();
    await minutes(monitor, 10);
    expect(allAlerts()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("an alert about a missing certificate: after 10 minutes, and over within 5 minutes after the repair, also after a restart", async () => {
    certs["words.example.test"] = {
      validTo: null,
      issuer: null,
      error: "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR",
    };
    const checked: string[] = [];
    const checkCert = async (domain: string) => {
      checked.push(domain);
      return certs[domain] ?? { validTo: now + 60 * DAY, issuer: "LE", error: null };
    };
    const first = makeMonitor({ checkCert });
    await minutes(first, 10);
    expect(store.findOpenAlert("cert:words.example.test")).toBeNull();
    await minutes(first, 1);
    expect(store.findOpenAlert("cert:words.example.test")).toMatchObject({ level: "critical" });
    expect(sent).toHaveLength(1);

    // Still broken: every 5 minutes, and the others are left alone.
    const monitor = makeMonitor({ checkCert });
    checked.length = 0;
    await minutes(monitor, 30);
    expect(new Set(checked)).toEqual(new Set(["words.example.test"]));
    expect(checked).toHaveLength(6);
    expect(sent).toHaveLength(1);

    delete certs["words.example.test"];
    await minutes(monitor, 5);
    expect(store.findOpenAlert("cert:words.example.test")).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it("sertifikat makin dekat habis: 13 hari (peringatan) → 6 hari (kritis, dikirim lagi, judul terbaru)", async () => {
    certs["words.example.test"] = { validTo: START + 13 * DAY + HOUR, issuer: "LE", error: null };
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    expect(store.findOpenAlert("cert:words.example.test")).toMatchObject({
      level: "warning",
      title: "Sertifikat words.example.test tinggal 13 hari",
    });
    expect(sent).toHaveLength(1);

    certs["words.example.test"] = {
      validTo: now + 12 * HOUR + 6 * DAY + HOUR,
      issuer: "LE",
      error: null,
    };
    now += 12 * HOUR;
    await minutes(monitor, 1);
    expect(store.findOpenAlert("cert:words.example.test")).toMatchObject({
      level: "critical",
      title: "Sertifikat words.example.test tinggal 6 hari",
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatch(/^🔴 Sertifikat words\.example\.test tinggal 6 hari/);
  });
});

describe("monitor: pengiriman", () => {
  it("Telegram gagal → pesan tetap di antrean dan dikirim menit berikutnya, urutan terjaga", async () => {
    telegramDown = true;
    const monitor = makeMonitor();
    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 10 } });
    health[4300] = 0;
    await minutes(monitor, 3);
    expect(sent).toEqual([]);
    expect(store.countUnsent(now)).toBe(2);
    expect(logs.filter((l) => l.includes("Telegram"))).toHaveLength(1);

    telegramDown = false;
    await minutes(monitor, 1);
    expect(sent.map((t) => t.split("\n")[0])).toEqual([
      "🟠 Disk hampir penuh",
      "🔴 words tidak sehat",
    ]);
    expect(store.countUnsent(now)).toBe(0);
  });

  it("tanpa Telegram: peringatan tetap tercatat, tidak ada antrean", async () => {
    const monitor = makeMonitor({ channels: [] });
    health[4300] = 0;
    await minutes(monitor, 3);
    expect(store.findOpenAlert("app:words")).not.toBeNull();
    expect(store.countUnsent(now)).toBe(0);
    await expect(monitor.sendTest("admin", "telegram")).rejects.toThrow("Telegram belum diatur");
  });

  it("heartbeat tiap 5 menit; gagal → dicatat, tidak menghentikan putaran", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 11);
    expect(pings).toBe(3);
    expect(store.getValue("heartbeat-ok-at")).toBe(String(START + 10 * MINUTE));

    const failing = makeMonitor({
      heartbeat: async () => {
        throw new NotifyError("heartbeat ditolak: HTTP 404");
      },
    });
    await minutes(failing, 1);
    expect(store.getValue("heartbeat-error")).toBe("heartbeat ditolak: HTTP 404");
    expect(store.lastServerSamples(1)[0]?.ts).toBe(now - MINUTE);
  });

  it("ringkasan harian sekali, dalam satu jam setelah 08:00 WIB", async () => {
    now = Date.UTC(2026, 10, 25, 0, 58, 0); // 07:58 WIB
    const monitor = makeMonitor();
    await minutes(monitor, 2);
    expect(sent).toEqual([]);
    await minutes(monitor, 5); // 08:00–08:04 WIB
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^📋 Ringkasan 25 Nov 2026 · vm\n/);
    expect(sent[0]).toContain("Waktu aktif 24 jam: words 100%, situs 100%");
    expect(sent[0]).toContain("Sertifikat terdekat:");
    expect(sent[0]).toContain("Peringatan aktif: tidak ada");

    now = Date.UTC(2026, 10, 26, 2, 30, 0); // 09:30 WIB besoknya: di luar jendela
    await minutes(monitor, 1);
    expect(sent).toHaveLength(1);
  });

  it("pesan tes langsung terkirim", async () => {
    await makeMonitor().sendTest("admin", "telegram");
    expect(sent[0]).toContain("Pesan uji dari panel server (dikirim oleh admin)");
  });
});

describe("monitor: banyak kanal (Telegram + Discord)", () => {
  it("setiap pesan ke semua kanal; kanal yang gagal tidak menahan kanal lain dan dicoba ulang", async () => {
    const discord: string[] = [];
    let discordDown = true;
    const monitor = makeMonitor({
      channels: [
        {
          name: "telegram",
          fingerprint: "bot-lama",
          notifier: { send: async (text) => void sent.push(text) },
        },
        {
          name: "discord",
          fingerprint: "webhook-lama",
          notifier: {
            async send(text) {
              if (discordDown) throw new NotifyError("Discord menolak: HTTP 429");
              discord.push(text);
            },
          },
        },
      ],
    });
    stats = serverStats({ disk: { totalBytes: 100, availableBytes: 10 } });
    await minutes(monitor, 1);
    expect(sent).toEqual([expect.stringContaining("Disk hampir penuh")]);
    expect(discord).toEqual([]);
    expect(store.countUnsent(now)).toBe(1);

    discordDown = false;
    await minutes(monitor, 1);
    expect(discord).toEqual([expect.stringContaining("Disk hampir penuh")]);
    expect(sent).toHaveLength(1);
    expect(store.countUnsent(now)).toBe(0);

    await monitor.sendTest("admin", "discord");
    expect(discord.at(-1)).toContain("Peringatan akan dikirim ke Discord ini");
  });

  it("database lama (outbox tanpa kolom channel) dimigrasi; pesan lama tetap untuk Telegram", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, last_error TEXT)",
    );
    db.prepare("INSERT INTO outbox (created_at, text) VALUES (?, ?)").run(START, "pesan lama");
    const migrated = createMonitorStore(db);
    expect(migrated.pendingMessages("telegram", START + MINUTE, 5).map((m) => m.text)).toEqual([
      "pesan lama",
    ]);
    expect(migrated.pendingMessages("discord", START + MINUTE, 5)).toEqual([]);
    migrated.enqueue("discord", "baru", START);
    expect(migrated.pendingMessages("discord", START + MINUTE, 5)).toHaveLength(1);
  });
});

describe("monitor: alamat tunnel panel", () => {
  const A = "a.trycloudflare.com";
  const B = "b.trycloudflare.com";
  const up = (host: string): TunnelStatus => ({ host, ready: true });
  /** cloudflared hidup tapi putus dari Cloudflare: hostname tetap dijawab. */
  const cut = (host: string): TunnelStatus => ({ host, ready: false });
  const DEAD: TunnelStatus = { host: null, ready: false };
  const firstText = (host: string) => `🔗 Alamat panel: https://${host}`;
  const changedText = (host: string) => `🔗 Alamat panel berganti: https://${host}`;
  const recoveredText = (host: string) => `✅ Tunnel panel pulih: https://${host}`;
  const downText = (time: string) =>
    `🔴 Tunnel panel mati sejak ${time}\nPeriksa dengan: sudo shiplite check. Jalan lain: ssh -L 4600:127.0.0.1:4600 <user>@<server>, lalu buka http://localhost:4600`;

  let discord: string[];
  let discordDown: boolean;
  beforeEach(() => {
    discord = [];
    discordDown = false;
  });
  const telegramChannel: Channel = {
    name: "telegram",
    fingerprint: "bot-lama",
    notifier: {
      async send(text) {
        if (telegramDown) throw new NotifyError("Telegram tidak dapat dihubungi");
        sent.push(text);
      },
    },
  };
  const discordChannel: Channel = {
    name: "discord",
    fingerprint: "webhook-lama",
    notifier: {
      async send(text) {
        if (discordDown) throw new NotifyError("Discord tidak dapat dihubungi");
        discord.push(text);
      },
    },
  };

  it("alamat pertama sekali; berganti sekali, juga setelah panel restart", async () => {
    tunnel = up(A);
    await minutes(makeMonitor(), 3);
    expect(sent).toEqual([firstText(A)]);
    await minutes(makeMonitor(), 2);
    expect(sent).toHaveLength(1);

    tunnel = up(B);
    const monitor = makeMonitor();
    await minutes(monitor, 3);
    expect(sent).toEqual([firstText(A), changedText(B)]);
    tunnel = up(A);
    await minutes(monitor, 2);
    expect(sent.slice(2)).toEqual([changedText(A)]);
  });

  it("alamat baru diumumkan hanya kalau tunnel sudah tersambung", async () => {
    tunnel = cut(A);
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    expect(sent).toEqual([]);
    tunnel = up(A);
    await minutes(monitor, 1);
    expect(sent).toEqual([firstText(A)]);
  });

  it("kanal yang ditambahkan belakangan: alamat saat itu sekali, ke kanal itu saja", async () => {
    tunnel = up(A);
    await minutes(makeMonitor({ channels: [discordChannel] }), 2);
    expect(discord).toEqual([firstText(A)]);
    await minutes(makeMonitor({ channels: [telegramChannel, discordChannel] }), 3);
    expect(sent).toEqual([firstText(A)]);
    expect(discord).toEqual([firstText(A)]);
    expect(store.getValue("tunnel-announced:telegram")).toBe(A);
    expect(store.getValue("tunnel-announced:discord")).toBe(A);
  });

  it("mengganti webhook saat tunnel terbuka: alamat diumumkan sekali ke saluran baru; restart tanpa perubahan tidak mengumumkan ulang", async () => {
    tunnel = up(A);
    const other: string[] = [];
    const replaced: Channel = {
      name: "discord",
      fingerprint: "webhook-baru",
      notifier: { send: async (text) => void other.push(text) },
    };
    await minutes(makeMonitor({ channels: [telegramChannel, discordChannel] }), 2);
    await minutes(makeMonitor({ channels: [telegramChannel, discordChannel] }), 2);
    expect(discord).toEqual([firstText(A)]);
    await minutes(makeMonitor({ channels: [telegramChannel, replaced] }), 2);
    await minutes(makeMonitor({ channels: [telegramChannel, replaced] }), 2);
    expect(other).toEqual([firstText(A)]);
    expect(discord).toEqual([firstText(A)]);
    expect(sent).toEqual([firstText(A)]);
  });

  it("saluran baru yang gagal dikirimi dicoba lagi; database 0.3 tanpa sidik jari tidak mengumumkan ulang", async () => {
    tunnel = up(A);
    store.setValue("tunnel-announced:discord", A);
    await minutes(makeMonitor({ channels: [discordChannel] }), 2);
    expect(discord).toEqual([]);

    const changed = { ...discordChannel, fingerprint: "webhook-baru" };
    discordDown = true;
    await minutes(makeMonitor({ channels: [changed] }), 2);
    discordDown = false;
    await minutes(makeMonitor({ channels: [changed] }), 2);
    expect(discord).toEqual([firstText(A)]);
  });

  it("kirim gagal: penanda tidak ditulis, dicoba terus dengan alamat terbaru, kanal lain tetap jalan", async () => {
    tunnel = up(A);
    telegramDown = true;
    const monitor = makeMonitor({ channels: [telegramChannel, discordChannel] });
    await minutes(monitor, 15);
    expect(discord).toEqual([firstText(A)]);
    expect(store.getValue("tunnel-announced:telegram")).toBeNull();
    tunnel = up(B);
    await minutes(monitor, 1);
    telegramDown = false;
    await minutes(monitor, 2);
    expect(sent).toEqual([firstText(B)]);
    expect(discord).toEqual([firstText(A), changedText(B)]);
  });

  it("satu pemeriksaan gagal tidak memicu pesan, juga kalau berselang-seling", async () => {
    tunnel = up(A);
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    for (const status of [DEAD, up(A), cut(A), up(A)]) {
      tunnel = status;
      await minutes(monitor, 1);
    }
    expect(sent).toEqual([firstText(A)]);
    expect(allAlerts()).toEqual([]);
  });

  it("dua kali gagal → satu alert dengan jam kegagalan pertama; hidup lagi → satu pesan pulih berisi alamat", async () => {
    tunnel = up(A);
    const monitor = makeMonitor();
    await minutes(monitor, 1); // 17:00 WIB
    tunnel = cut(A);
    await minutes(monitor, 1); // 17:01
    expect(sent).toHaveLength(1);
    tunnel = DEAD;
    await minutes(monitor, 4);
    expect(sent.slice(1)).toEqual([downText("17:01")]);
    expect(store.listOpenAlerts()).toMatchObject([
      { level: "critical", title: "Tunnel panel mati sejak 17:01" },
    ]);

    tunnel = up(B);
    await minutes(monitor, 3);
    expect(sent.slice(2)).toEqual([recoveredText(B)]);
    expect(store.listOpenAlerts()).toEqual([]);
    expect(store.getValue("tunnel-announced:telegram")).toBe(B);
  });

  it("alamat sama setelah putus: tetap dikabari pulih", async () => {
    tunnel = up(A);
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    tunnel = cut(A);
    await minutes(monitor, 2);
    tunnel = up(A);
    await minutes(monitor, 2);
    expect(sent.slice(2)).toEqual([recoveredText(A)]);
  });

  it("panel restart saat alert terbuka: jam alert tetap, pulih dikirim sekali", async () => {
    tunnel = DEAD;
    await minutes(makeMonitor(), 2);
    await minutes(makeMonitor(), 3);
    expect(store.listOpenAlerts().map((a) => a.title)).toEqual(["Tunnel panel mati sejak 17:00"]);
    tunnel = up(B);
    await minutes(makeMonitor(), 2);
    await minutes(makeMonitor(), 1);
    expect(sent).toEqual([downText("17:00"), recoveredText(B)]);
  });

  it("kanal mati selama gangguan: urutan mati lalu pulih, pulih satu kali per kanal walau panel restart", async () => {
    tunnel = up(A);
    const channels = [telegramChannel, discordChannel];
    const monitor = makeMonitor({ channels });
    await minutes(monitor, 1);
    telegramDown = true;
    tunnel = DEAD;
    await minutes(monitor, 2);
    tunnel = up(A);
    await minutes(monitor, 2);
    expect(discord).toEqual([firstText(A), downText("17:01"), recoveredText(A)]);
    expect(sent).toEqual([firstText(A)]);

    telegramDown = false;
    await minutes(makeMonitor({ channels }), 3);
    expect(sent).toEqual([firstText(A), downText("17:01"), recoveredText(A)]);
    expect(discord).toHaveLength(3);
  });

  it("antrean kanal lebih dari satu putaran: pulih tidak mendahului pesan mati", async () => {
    for (let i = 0; i < 6; i += 1) store.enqueue("telegram", `antre ${i}`, now);
    telegramDown = true;
    tunnel = DEAD;
    const monitor = makeMonitor();
    await minutes(monitor, 2);
    telegramDown = false;
    tunnel = up(A);
    await minutes(monitor, 3);
    expect(sent.slice(6)).toEqual([downText("17:00"), recoveredText(A)]);
  });

  it("pintu ditutup saat alert terbuka: alert ditutup tanpa pesan; dibuka lagi = berganti", async () => {
    tunnel = up(A);
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    tunnel = DEAD;
    await minutes(monitor, 2);
    tunnel = null;
    await minutes(monitor, 2);
    expect(sent).toEqual([firstText(A), downText("17:01")]);
    expect(store.listOpenAlerts()).toEqual([]);
    tunnel = up(B);
    await minutes(monitor, 2);
    expect(sent.slice(2)).toEqual([changedText(B)]);
  });

  it("pintu ditutup: hitungan gagal mulai dari nol, pesan pulih yang belum terkirim dibatalkan", async () => {
    tunnel = up(A);
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    tunnel = DEAD;
    await minutes(monitor, 1);
    tunnel = null;
    await minutes(monitor, 1);
    tunnel = DEAD;
    await minutes(monitor, 1);
    expect(store.listOpenAlerts()).toEqual([]);

    await minutes(monitor, 1); // mati sejak 17:03, terkirim
    telegramDown = true;
    tunnel = up(A);
    await minutes(monitor, 1);
    tunnel = null;
    await minutes(monitor, 1);
    telegramDown = false;
    tunnel = up(B);
    await minutes(monitor, 2);
    expect(sent).toEqual([firstText(A), downText("17:03"), changedText(B)]);
  });

  it("tanpa kanal: tidak ada yang dikirim, alert tetap tercatat dan ditutup", async () => {
    tunnel = DEAD;
    const monitor = makeMonitor({ channels: [] });
    await minutes(monitor, 2);
    expect(store.listOpenAlerts()).toHaveLength(1);
    tunnel = up(A);
    await minutes(monitor, 1);
    expect(store.listOpenAlerts()).toEqual([]);
    expect(store.countUnsent(now)).toBe(0);
    expect(logs).toEqual([]);
  });
});

describe("saluran dari pengaturan", () => {
  const telegram = { token: FAKE_TOKEN, chatId: "7" };
  const discordWebhookUrl = "https://discord.com/api/webhooks/1/abc";

  it("hanya saluran yang lengkap; sidik jari berganti bersama tujuannya dan tidak memuat rahasia", () => {
    expect(
      createChannels({ telegram: { ...telegram, chatId: null }, discordWebhookUrl: null }),
    ).toEqual([]);
    const prints = (config: Parameters<typeof createChannels>[0]) =>
      createChannels(config).map((c) => `${c.name}:${c.fingerprint}`);
    const before = prints({ telegram, discordWebhookUrl });
    expect(before).toHaveLength(2);
    expect(prints({ telegram, discordWebhookUrl })).toEqual(before);
    const after = prints({
      telegram: { ...telegram, chatId: "8" },
      discordWebhookUrl: `${discordWebhookUrl}d`,
    });
    for (const print of after) expect(before).not.toContain(print);
    for (const secret of [FAKE_TOKEN, "abc"]) expect(before.join()).not.toContain(secret);
  });

  it("pesan uji dengan nilai yang belum disimpan pergi ke saluran itu, bukan ke saluran aktif", async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const unsaved = createChannels({ telegram, discordWebhookUrl }, fetchFn);
    await makeMonitor().sendTest("admin", "discord", unsaved);
    await makeMonitor().sendTest("admin", "telegram", unsaved);
    expect(urls).toEqual([
      discordWebhookUrl,
      `https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`,
    ]);
    expect(sent).toEqual([]);
  });
});

describe("Discord (fetch palsu)", () => {
  const WEBHOOK = `https://discord.com/api/webhooks/123456/${"t".repeat(40)}`;

  it("tanpa mention, tanpa pratinjau link, markdown di-escape kecuali di URL", async () => {
    const bodies: Record<string, unknown>[] = [];
    const notifier = createDiscordNotifier(WEBHOOK, async (url, init) => {
      expect(String(url)).toBe(WEBHOOK);
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    });
    await notifier.send("🔴 my_app *gagal* @everyone\nhttps://panel.example.test/apps/my_app");
    expect(bodies[0]).toEqual({
      content: "🔴 my\\_app \\*gagal\\* @everyone\nhttps://panel.example.test/apps/my_app",
      allowed_mentions: { parse: [] },
      flags: 4,
    });
    expect(discordText("x".repeat(3000))).toHaveLength(2000);
    // Text of somebody else must not look like a link of the panel.
    expect(discordText("[Buka panel](https://contoh.example/login)")).toBe(
      "\\[Buka panel\\](https://contoh.example/login)",
    );
    expect(discordText("https://a.example<[Buka-panel](https://contoh.example/login)")).toBe(
      "https://a.example<\\[Buka-panel\\](https://contoh.example/login)",
    );
  });

  it("URL/token webhook tidak pernah muncul di error", async () => {
    const offline = createDiscordNotifier(WEBHOOK, async () => {
      throw new TypeError(`fetch failed ${WEBHOOK}`);
    });
    const error = await offline.send("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotifyError);
    expect(String((error as Error).message)).not.toContain("t".repeat(40));
    const rejected = createDiscordNotifier(WEBHOOK, async () =>
      Response.json({ message: "Unknown Webhook", code: 10015 }, { status: 404 }),
    );
    await expect(rejected.send("x")).rejects.toThrow("Discord menolak: Unknown Webhook");
  });
});

describe("Telegram dan heartbeat (fetch palsu)", () => {
  it("server yang jauh diberi waktu tersambung: bawaan Node 250 ms memutus Telegram dari sebagian VPS", () => {
    allowSlowConnect();
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(3000);
  });

  it("alasan koneksi gagal dan token yang ditolak disebut, tanpa isi token", async () => {
    const offline = createTelegramNotifier(FAKE_TOKEN, "42", async () => {
      throw new TypeError("fetch failed", { cause: { code: "ETIMEDOUT" } });
    });
    await expect(offline.send("x")).rejects.toThrow(
      "Telegram tidak dapat dihubungi: fetch failed (ETIMEDOUT)",
    );
    const refused = createTelegramNotifier(FAKE_TOKEN, "42", async () =>
      Response.json({ ok: false, description: "Unauthorized" }, { status: 401 }),
    );
    await expect(refused.send("x")).rejects.toThrow(
      "Telegram menolak token bot. Salin ulang token dari @BotFather.",
    );
  });

  it("sendMessage ke chat; token tidak pernah muncul di error", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const notifier = createTelegramNotifier(FAKE_TOKEN, "42", async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true, result: {} });
    });
    await notifier.send("halo");
    expect(requests[0]?.url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`);
    expect(requests[0]?.body).toMatchObject({ chat_id: "42", text: "halo" });

    const offline = createTelegramNotifier(FAKE_TOKEN, "42", async (url) => {
      throw new TypeError(`fetch failed for ${String(url)}`);
    });
    const error = await offline.send("x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotifyError);
    expect(String((error as Error).message)).not.toContain(FAKE_TOKEN);

    const rejected = createTelegramNotifier(FAKE_TOKEN, "42", async () =>
      Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 }),
    );
    await expect(rejected.send("x")).rejects.toThrow(
      "Telegram tidak menemukan chat ID itu. Buka bot Anda di Telegram, tekan Start, lalu periksa chat ID-nya.",
    );
  });

  it("recentChats: daftar chat unik dari getUpdates", async () => {
    const telegram = createTelegram(FAKE_TOKEN, async () =>
      Response.json({
        ok: true,
        result: [
          { message: { chat: { id: 42, type: "private", first_name: "Admin" } } },
          { message: { chat: { id: 42, type: "private", first_name: "Admin" } } },
          { message: { chat: { id: -100, type: "group", title: "Tim" } } },
          { edited_message: {} },
        ],
      }),
    );
    expect(await telegram.recentChats()).toEqual([
      { id: "42", type: "private", name: "Admin" },
      { id: "-100", type: "group", name: "Tim" },
    ]);
  });

  it("heartbeat: URL ping tidak bocor di error", async () => {
    const url = "https://hc-ping.example.test/rahasia-uuid";
    const ping = createHeartbeat(url, async () => {
      throw new TypeError(`connect failed ${url}`);
    });
    const error = await ping().catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain("rahasia-uuid");
    await expect(
      createHeartbeat(url, async () => new Response("", { status: 404 }))(),
    ).rejects.toThrow("HTTP 404");
  });
});

describe("teks pesan", () => {
  it("jam lokal, durasi, uptime dibulatkan ke bawah", () => {
    expect(localClock(Date.UTC(2026, 10, 25, 1, 5), "Asia/Jakarta")).toEqual({
      date: "2026-11-25",
      time: "08:05",
      minutes: 485,
    });
    expect(durationText(30_000)).toBe("1 menit");
    expect(durationText(125 * MINUTE)).toBe("2 jam 5 menit");
    expect(durationText(3 * DAY)).toBe("3 hari");
    expect(uptimeText(1)).toBe("100%");
    expect(uptimeText(0.99999)).toBe("99.9%");
    expect(
      resolvedText({
        id: 1,
        key: "ram",
        kind: "state",
        level: "warning",
        title: "RAM hampir habis",
        detail: null,
        openedAt: 0,
        resolvedAt: 7 * MINUTE,
      }),
    ).toBe("✅ Pulih: RAM hampir habis (setelah 7 menit)");
  });

  it("ringkasan: agent bermasalah, update, reboot, peringatan aktif", () => {
    const text = summaryText({
      now: START,
      timeZone: "Asia/Jakarta",
      hostname: "vm",
      memory: { totalBytes: 1024 ** 3, availableBytes: 512 * 1024 ** 2 },
      swap: { totalBytes: 0, freeBytes: 0 },
      disk: { totalBytes: 100, availableBytes: 40 },
      updatesPending: 12,
      rebootRequired: true,
      apps: null,
      certs: [],
      openAlerts: [
        {
          id: 1,
          key: "ram",
          kind: "state",
          level: "warning",
          title: "RAM hampir habis",
          detail: null,
          openedAt: 0,
          resolvedAt: null,
        },
      ],
      link: `${ORIGIN}/`,
    });
    expect(text).toContain("RAM 512 MB / 1.0 GB · swap 0 B · disk 60% (sisa 40 B)");
    expect(text).toContain("Aplikasi: daftar tidak dapat diambil (agent bermasalah)");
    expect(text).toContain("Sistem: 12 pembaruan menunggu · server perlu dimulai ulang");
    expect(text).toContain("Peringatan aktif (1): RAM hampir habis");
  });
});

describe("config peringatan", () => {
  const base = {};

  it("Discord: URL webhook resmi diterima", () => {
    const url = `https://discord.com/api/webhooks/123456/${"a".repeat(40)}`;
    expect(parseConfig({ ...base, DISCORD_WEBHOOK_URL: url }).discordWebhookUrl).toBe(url);
    expect(parseConfig(base).discordWebhookUrl).toBeNull();
  });

  it("default: tanpa Telegram/heartbeat, ringkasan 08:00 Asia/Jakarta", () => {
    expect(parseConfig(base)).toMatchObject({
      telegram: null,
      heartbeatUrl: null,
      timezone: "Asia/Jakarta",
      summaryTime: "08:00",
    });
    expect(parseConfig({ ...base, DAILY_SUMMARY_TIME: "off" }).summaryTime).toBeNull();
    // Baris kosong di .env = default, bukan error.
    expect(
      parseConfig({ ...base, ALERT_TIMEZONE: "", DAILY_SUMMARY_TIME: "", TELEGRAM_BOT_TOKEN: "" }),
    ).toMatchObject({ timezone: "Asia/Jakarta", summaryTime: "08:00", telegram: null });
  });

  it("token saja boleh (cari chat ID); chat ID tanpa token, format salah → ditolak", () => {
    expect(parseConfig({ ...base, TELEGRAM_BOT_TOKEN: FAKE_TOKEN }).telegram).toEqual({
      token: FAKE_TOKEN,
      chatId: null,
    });
    expect(
      parseConfig({ ...base, TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_CHAT_ID: "-100123" }).telegram
        ?.chatId,
    ).toBe("-100123");
    for (const env of [
      { TELEGRAM_CHAT_ID: "42" },
      { TELEGRAM_BOT_TOKEN: "bukan-token" },
      { TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_CHAT_ID: "@saya" },
      { HEALTHCHECKS_PING_URL: "http://hc-ping.com/x" },
      { ALERT_TIMEZONE: "Mars/Olympus" },
      { DAILY_SUMMARY_TIME: "8 pagi" },
      { DISCORD_WEBHOOK_URL: "https://contoh.com/api/webhooks/1/abc" },
      { DISCORD_WEBHOOK_URL: "http://discord.com/api/webhooks/1/abc" },
    ]) {
      expect(() => parseConfig({ ...base, ...env }), JSON.stringify(env)).toThrow(ConfigError);
    }
  });

  it("pesan error config tidak memuat token", () => {
    const error = (() => {
      try {
        parseConfig({ ...base, TELEGRAM_BOT_TOKEN: "rahasia:pendek" });
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(String((error as Error).message)).not.toContain("rahasia");
  });
});

it("kesalahan sertifikat ditulis dengan kata; kodenya hanya di dalam kurung", () => {
  expect(certProblem("ECONNREFUSED")).toBe("Caddy tidak menjawab di port 443 (ECONNREFUSED)");
  expect(certProblem("ERR_TLS_CERT_ALTNAME_INVALID")).toBe(
    "Sertifikat yang disajikan bukan untuk domain ini (ERR_TLS_CERT_ALTNAME_INVALID)",
  );
  expect(certProblem("ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR")).toBe(
    "Caddy belum memiliki sertifikat untuk domain ini (ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR)",
  );
  expect(certProblem("SELF_SIGNED_CERT_IN_CHAIN")).toContain("penerbit tepercaya");
  expect(certProblem("waktu tunggu habis")).toBe("Caddy tidak menjawab dalam 5 detik");
  expect(certProblem("masa berlaku tidak terbaca")).toBe(
    "Masa berlaku sertifikat tidak dapat dibaca",
  );
  expect(certProblem("KODE_BARU")).toBe("Sertifikat tidak dapat diperiksa (KODE_BARU)");
});
