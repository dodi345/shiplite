import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRequest } from "../src/agent.js";
import { createMonitor, type MonitorDeps } from "../src/monitor/monitor.js";
import {
  type AlertKey,
  AUDIENCE,
  createMonitorStore,
  type MonitorStore,
} from "../src/monitor/store.js";
import { type Channel, type ChannelSettings, createChannelsFor } from "../src/notify.js";
import { createMonitorAgent } from "../src/space-sync.js";
import { openStore, type Store } from "../src/store.js";

// Where alerts go on a server with several spaces: monitor, panel database and channels together, with a fake agent and
// fake Telegram and Discord servers.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** 17:00 in Jakarta, outside the hour of the daily summary. */
const START = Date.UTC(2026, 11, 23, 10, 0, 0);
const TOKO = "s1toko";
const BLOG = "s2blog";
const ORIGIN = "https://panel.example.com";
const token = (digit: string) => `12345${digit}:${"x".repeat(35)}`;
const telegram = (digit: string): ChannelSettings => ({
  telegram: { token: token(digit), chatId: digit },
  discordWebhookUrl: null,
});
const webhook = (name: string) => `https://discord.com/api/webhooks/1/${name}`;

type App = Record<string, unknown> & { name: string; space: string | null; domains: string[] };
type Usage = {
  space: string;
  memoryMb: number | null;
  diskMb: number | null;
  limits: { memoryMb: number; diskMb: number } | null;
};

let now: number;
let store: Store;
let metrics: MonitorStore;
let apps: App[];
let databaseBackups: Record<string, unknown>[];
/** What a current engine tells beside the backups; empty = an older one. */
let databaseHealth: { services?: object[]; databases?: object[] };
/** Spaces whose list of databases cannot be read. */
let unreadable: string[];
let spaces: { id: string; name: string; frozen?: boolean }[];
let usage: Usage[] | Error;
/** Ports that do not answer. */
let down: Set<number>;
/** Domains without a certificate. */
let badCerts: Set<string>;
/** Everything the fake Telegram and Discord got: [chat ID or webhook name, first line]. */
let sent: [string, string][];
/** The complete texts. */
let texts: string[];
/** Chats whose requests fail or never end. */
let broken: Set<string>;
let hanging: Set<string>;
let host: string | null;
let logs: string[];
let calls: AgentRequest[];
const REFUSED_AT_FULL =
  "Jika jatah habis, deployment, pemulihan, impor, serta aplikasi dan database baru ditolak.";
let stats: { disk: { totalBytes: number; availableBytes: number } };

const release = { release: "r1", sha: "abcdef1234", at: "2026-12-23T00:00:00.000Z" };
const app = (name: string, space: string | null, port: number, extra = {}): App => ({
  name,
  space,
  type: "node",
  domains: [`${name}.example.com`],
  port,
  health: "/",
  current: release,
  previous: null,
  lastDeploy: { ...release, result: "ok" },
  unit: { active: "active", sub: "running", restarts: 0, memoryBytes: 1 },
  ...extra,
});

/** Telegram and Discord; the first line of each message is recorded under its chat or webhook. */
const fetchFn = (async (url: string, init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as {
    chat_id?: string;
    text?: string;
    content?: string;
  };
  const to = body.chat_id ?? (url.split("/").at(-1) as string);
  if (hanging.has(to)) return new Promise(() => {});
  if (broken.has(to))
    return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
  const text = body.text ?? body.content ?? "";
  texts.push(text);
  sent.push([to, text.split("\n")[0] as string]);
  return Response.json({ ok: true });
}) as unknown as typeof fetch;

const sentTo = (to: string) => sent.filter(([who]) => who === to).map(([, text]) => text);

beforeEach(() => {
  now = START;
  store = openStore(":memory:", () => new Date(now));
  metrics = createMonitorStore(store.db, store.everShared);
  spaces = [
    { id: "main", name: "Utama" },
    { id: TOKO, name: "Toko Budi" },
    { id: BLOG, name: "Blog Siti" },
  ];
  apps = [
    app("panel", "panel", 4600),
    app("portal", "main", 4301),
    app("kedai", TOKO, 4302),
    app("warta", BLOG, 4303),
  ];
  usage = [];
  databaseBackups = [];
  databaseHealth = {};
  unreadable = [];
  down = new Set();
  badCerts = new Set();
  sent = [];
  texts = [];
  broken = new Set();
  hanging = new Set();
  host = null;
  logs = [];
  calls = [];
  stats = { disk: { totalBytes: 100, availableBytes: 60 } };
});

const serverChannels = (): Channel[] => {
  const channelsFor = createChannelsFor([], () => telegram("9"), fetchFn);
  return channelsFor(TOKO);
};

function makeMonitor(overrides: Partial<MonitorDeps> = {}, channels = serverChannels()) {
  const agent = {
    async call<T>(request: AgentRequest): Promise<T> {
      calls.push(request);
      if (request.op === "space-list")
        return spaces.map((space) => ({ frozen: false, ...space, apps: [] })) as T;
      if (request.op === "space-usage") {
        if (usage instanceof Error) throw usage;
        return structuredClone(usage) as T;
      }
      if (request.op === "db-health")
        return structuredClone({ backups: databaseBackups, ...databaseHealth }) as T;
      if (request.op === "db-overview") return { services: [], databases: [], unreadable } as T;
      return structuredClone(apps) as T;
    },
  };
  if (spaces.length > 1) store.syncSpaces(spaces.map((space) => ({ frozen: false, ...space })));
  return createMonitor({
    store: metrics,
    agent: createMonitorAgent(agent, store),
    readStats: () => ({
      hostname: "vm",
      cpus: 1,
      load: [0, 0, 0],
      uptimeSeconds: 1,
      memory: { totalBytes: 1000, availableBytes: 500 },
      swap: { totalBytes: 0, freeBytes: 0 },
      disk: stats.disk,
      updatesPending: 0,
      rebootRequired: false,
    }),
    readCpu: () => null,
    checkHealth: async (port) => ({ status: down.has(port) ? 0 : 200, ms: 1 }),
    probeSite: async () => ({ status: 200, ms: 1 }),
    checkCert: async (domain) =>
      badCerts.has(domain)
        ? { validTo: null, issuer: null, error: "ECONNREFUSED" }
        : { validTo: now + 60 * DAY, issuer: "Uji", error: null },
    channels,
    spaces: {
      everShared: store.everShared,
      listSpaces: store.listSpaces,
      channelsFor: createChannelsFor(channels, store.channelsOf, fetchFn),
    },
    heartbeat: null,
    now: () => now,
    panelUrl: () => ORIGIN,
    tunnel: async () => (host === null ? null : { host, ready: true }),
    timeZone: "Asia/Jakarta",
    summaryTime: "08:00",
    log: (message) => logs.push(message),
    ...overrides,
  });
}

async function minutes(monitor: ReturnType<typeof createMonitor>, count: number) {
  for (let i = 0; i < count; i += 1) {
    await monitor.tick();
    now += MINUTE;
  }
}

const openKeys = () =>
  metrics
    .listOpenAlerts()
    .map(({ key, space }) => [key, space])
    .sort();

describe("audience", () => {
  it("table: every alert kind has one; a new kind without one fails to compile", () => {
    // Checked by `npm run typecheck`: without the error this line would fail there.
    // @ts-expect-error a kind that is not in AUDIENCE
    const unknown: AlertKey = "baru:kedai";
    expect(unknown).toBeDefined();
    expect(AUDIENCE).toEqual({
      app: "space",
      crash: "space",
      deploy: "space",
      backup: "space",
      "db-backup": "space",
      "db-service": "space",
      "db-connections": "space",
      "db-unreachable": "space",
      cert: "space",
      runtime: "space",
      "quota-ram": "both",
      "quota-disk": "both",
      ram: "manager",
      disk: "manager",
      agent: "manager",
      tunnel: "manager",
    });
  });

  it("an app alert goes only to its space; a server alert only to the server's channels", async () => {
    store.saveChannels(TOKO, telegram("1"));
    store.saveChannels(BLOG, { telegram: null, discordWebhookUrl: webhook("blog") });
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    down = new Set([4302]);
    badCerts.add("warta.example.com");
    apps[3] = app("warta", BLOG, 4303, {
      lastDeploy: { ...release, at: "2026-12-23T10:00:30.000Z", result: "failed", error: "npm ci" },
      domains: ["warta.example.com", "baru.example.com"],
      backup: {
        enabled: true,
        lastAt: "2026-12-23T00:00:00.000Z",
        ok: false,
        bytes: null,
        error: "ditolak",
        lastSuccessAt: null,
      },
    });
    badCerts.add("baru.example.com");
    stats.disk.availableBytes = 10;
    await minutes(monitor, 3);
    expect(sentTo("1")).toEqual(["🔴 kedai tidak sehat"]);
    expect(sentTo("blog").sort()).toEqual([
      "🔴 Cadangan warta gagal",
      "🔴 Deployment warta gagal (abcdef1)",
      "🔴 Sertifikat baru.example.com bermasalah",
    ]);
    expect(sentTo("9")).toEqual(["🟠 Disk hampir penuh"]);
    expect(openKeys()).toEqual([
      ["app:kedai", TOKO],
      ["backup:warta", BLOG],
      ["cert:baru.example.com", BLOG],
      ["disk", null],
    ]);

    down.clear();
    await minutes(monitor, 1);
    expect(sentTo("1").at(-1)).toMatch(/^✅ Pulih: kedai tidak sehat/);
    expect(sentTo("9")).toHaveLength(1);
  });

  it("main uses the server's channels until it has its own; the panel app is of the server", async () => {
    down = new Set([4301, 4600]);
    await minutes(makeMonitor(), 3);
    expect(sentTo("9").sort()).toEqual(["🔴 panel tidak sehat", "🔴 portal tidak sehat"]);
    expect(openKeys()).toEqual([
      ["app:panel", "panel"],
      ["app:portal", "main"],
    ]);
    store.saveChannels("main", telegram("5"));
    down.clear();
    await minutes(makeMonitor(), 1);
    expect(sentTo("5")).toEqual([expect.stringMatching(/^✅ Pulih: portal/)]);
    expect(sentTo("9").slice(2)).toEqual([expect.stringMatching(/^✅ Pulih: panel/)]);
  });

  it("a space without channels: the alert is still visible in the panel and nothing is sent elsewhere", async () => {
    down = new Set([4302]);
    // A token without a chat ID does not send either.
    store.saveChannels(TOKO, {
      telegram: { token: token("1"), chatId: null },
      discordWebhookUrl: null,
    });
    await minutes(makeMonitor(), 4);
    expect(openKeys()).toEqual([["app:kedai", TOKO]]);
    expect(sent).toEqual([]);
    expect(metrics.countUnsent(now)).toBe(0);
  });

  it("an app whose space the engine cannot tell: no alert for anyone, and its charts stay", async () => {
    store.saveChannels(TOKO, telegram("1"));
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    down = new Set([4302]);
    apps[2] = app("kedai", null, 4302);
    await minutes(monitor, 4);
    expect(openKeys()).toEqual([]);
    expect(sent).toEqual([]);
    expect(metrics.lastAppSamples("kedai", 9)).toHaveLength(1);
    expect(logs).toEqual(["[monitor] ruang aplikasi kedai tidak diketahui"]);
  });

  it("neither for an app without a space on a shared server, nor for a domain that two spaces claim", async () => {
    for (const space of [TOKO, BLOG]) store.saveChannels(space, telegram("1"));
    apps = [
      { ...app("kedai", TOKO, 4302), space: undefined } as unknown as App,
      app("warta", BLOG, 4303, { domains: ["sama.example.com"] }),
      app("toko", TOKO, 4304, { domains: ["sama.example.com"] }),
    ];
    down = new Set([4302]);
    badCerts.add("sama.example.com").add("kedai.example.com");
    await minutes(makeMonitor(), 4);
    expect(openKeys()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("messages that wait for one channel do not hold back the address for another", async () => {
    store.saveChannels(TOKO, telegram("1"));
    broken.add("9");
    stats.disk.availableBytes = 10;
    host = "a.trycloudflare.com";
    await minutes(makeMonitor(), 1);
    expect(sentTo("1")).toEqual(["🔗 Alamat panel: https://a.trycloudflare.com"]);
    broken = new Set(["1"]);
    down = new Set([4302]);
    host = "b.trycloudflare.com";
    await minutes(makeMonitor(), 3);
    broken.clear();
    metrics.enqueue("telegram", "antre", now, TOKO);
    for (let i = 0; i < 5; i += 1) metrics.enqueue("telegram", `antre ${i}`, now, TOKO);
    await minutes(makeMonitor(), 1);
    // More waits than one round sends: the address comes after it.
    expect(sentTo("1").at(-1)).toBe("antre 2");
    await minutes(makeMonitor(), 1);
    expect(sentTo("1").at(-1)).toBe("🔗 Alamat panel berganti: https://b.trycloudflare.com");
  });

  it("a new panel address reaches every space once, also when two of them share a chat", async () => {
    store.saveChannels(TOKO, telegram("1"));
    store.saveChannels(BLOG, telegram("1"));
    host = "a.trycloudflare.com";
    await minutes(makeMonitor(), 2);
    await minutes(makeMonitor(), 1);
    const first = "🔗 Alamat panel: https://a.trycloudflare.com";
    expect([sentTo("9"), sentTo("1")]).toEqual([[first], [first]]);
    host = "b.trycloudflare.com";
    await minutes(makeMonitor(), 2);
    const changed = "🔗 Alamat panel berganti: https://b.trycloudflare.com";
    expect([sentTo("9"), sentTo("1")]).toEqual([
      [first, changed],
      [first, changed],
    ]);
  });

  it("the tunnel being down is told to the managers only", async () => {
    store.saveChannels(TOKO, telegram("1"));
    host = "a.trycloudflare.com";
    let ready = true;
    const monitor = makeMonitor({ tunnel: async () => ({ host, ready }) });
    await minutes(monitor, 1);
    ready = false;
    await minutes(monitor, 3);
    ready = true;
    await minutes(monitor, 2);
    expect(sentTo("9")).toHaveLength(3);
    expect(sentTo("1")).toEqual(["🔗 Alamat panel: https://a.trycloudflare.com"]);
  });
});

describe("quota", () => {
  const LIMITS = { memoryMb: 500, diskMb: 1000 };
  const use = (
    memoryMb: number | null,
    diskMb: number | null,
    limits: Usage["limits"] = LIMITS,
  ) => {
    usage = [
      { space: "main", memoryMb: 9999, diskMb: 9999, limits: null },
      { space: TOKO, memoryMb, diskMb, limits },
    ];
  };

  it("from 90%: the space and the manager; closes below 85%", async () => {
    store.saveChannels(TOKO, telegram("1"));
    const monitor = makeMonitor();
    use(449, 899);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    use(450, 950);
    await minutes(monitor, 2);
    const title = (what: string) => `🟠 Jatah ${what} ruang Toko Budi hampir habis`;
    for (const chat of ["1", "9"]) expect(sentTo(chat)).toEqual([title("RAM"), title("disk")]);
    expect(texts[0]).toContain("Terpakai 450 MB dari jatah 500 MB (90%)");
    expect(texts.filter((text) => text.includes(REFUSED_AT_FULL))).toHaveLength(2);
    // Each to a page they can open.
    expect(texts.filter((text) => text.includes(`${ORIGIN}/usage`))).toHaveLength(2);
    expect(texts.filter((text) => text.includes(`${ORIGIN}/spaces/${TOKO}`))).toHaveLength(2);
    use(425, 850);
    await minutes(monitor, 1);
    expect(sent).toHaveLength(4);
    use(424, 849);
    await minutes(monitor, 1);
    for (const chat of ["1", "9"]) expect(sentTo(chat)).toHaveLength(4);
    expect(openKeys()).toEqual([]);
  });

  it("a space that uses the same chat as the managers gets one message, not two", async () => {
    store.saveChannels(TOKO, telegram("9"));
    use(490, 1);
    await minutes(makeMonitor(), 2);
    expect(sentTo("9")).toEqual(["🟠 Jatah RAM ruang Toko Budi hampir habis"]);
  });

  it("main on the server's channels gets one message, not two", async () => {
    usage = [{ space: "main", memoryMb: 499, diskMb: 1, limits: LIMITS }];
    await minutes(makeMonitor(), 2);
    expect(sentTo("9")).toEqual(["🟠 Jatah RAM ruang Utama hampir habis"]);
  });

  it("disk not measured yet changes nothing; without a limit or the space the alert closes silently", async () => {
    store.saveChannels(TOKO, telegram("1"));
    const monitor = makeMonitor();
    use(null, 990);
    await minutes(monitor, 1);
    use(null, null);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([["quota-disk:s1toko", TOKO]]);
    use(null, 990, null);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    use(490, 990);
    await minutes(monitor, 1);
    expect(openKeys()).toHaveLength(2);
    usage = [];
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    expect(sentTo("1").some((text) => text.startsWith("✅"))).toBe(false);
  });

  it("an engine without the operation: the rest goes on, and it is logged once", async () => {
    usage = new Error("operasi tidak dikenal");
    store.saveChannels(TOKO, telegram("1"));
    down = new Set([4302]);
    await minutes(makeMonitor(), 4);
    expect(sentTo("1")).toEqual(["🔴 kedai tidak sehat"]);
    expect(logs.filter((line) => line.includes("operasi tidak dikenal"))).toHaveLength(1);
  });
});

describe("one failing channel", () => {
  it("one space's broken bot token does not delay the others, and the token is not logged", async () => {
    store.saveChannels(TOKO, telegram("1"));
    store.saveChannels(BLOG, telegram("2"));
    broken.add("1");
    down = new Set([4301, 4302, 4303]);
    await minutes(makeMonitor(), 3);
    expect(sentTo("2")).toEqual(["🔴 warta tidak sehat"]);
    expect(sentTo("9")).toEqual(["🔴 portal tidak sehat"]);
    expect(metrics.countUnsent(now)).toBe(1);
    expect(metrics.countUnsent(now, [BLOG, null])).toBe(0);
    expect(logs.join("\n")).toContain(TOKO);
    expect(logs.join("\n")).not.toContain(token("1"));
  });

  // Each in turn, so that the order in which channels are served does not matter.
  it.each(["1", "2", "9"])(
    "chat %s does not answer: only its own messages wait",
    async (silent) => {
      store.saveChannels(TOKO, telegram("1"));
      store.saveChannels(BLOG, telegram("2"));
      hanging.add(silent);
      down = new Set([4302, 4303, 4301]);
      const monitor = makeMonitor();
      await minutes(monitor, 2);
      void monitor.tick();
      const others = ["1", "2", "9"].filter((chat) => chat !== silent);
      await expect.poll(() => others.map((chat) => sentTo(chat).length)).toEqual([1, 1]);
    },
  );
});

describe("an app or domain changes hands", () => {
  beforeEach(() => {
    store.saveChannels(TOKO, telegram("1"));
    store.saveChannels(BLOG, telegram("2"));
  });

  it("removed and registered again by another space: empty charts, no open alerts, no message; a fresh alert if it persists", async () => {
    const monitor = makeMonitor();
    down = new Set([4302]);
    badCerts.add("kedai.example.com");
    apps[2] = app("kedai", TOKO, 4302, {
      backup: {
        enabled: true,
        lastAt: "2026-12-23T00:00:00.000Z",
        ok: false,
        bytes: null,
        error: "rahasia toko",
        lastSuccessAt: null,
      },
    });
    await minutes(monitor, 3);
    expect(openKeys().map(([key]) => key)).toEqual([
      "app:kedai",
      "backup:kedai",
      "cert:kedai.example.com",
    ]);
    expect(sentTo("1")).toHaveLength(3);

    // Between two rounds, so the monitor never saw it missing.
    apps[2] = app("kedai", BLOG, 4302);
    await minutes(monitor, 1);
    expect(metrics.lastAppSamples("kedai", 9)).toHaveLength(1);
    // The certificate is looked at again at once, not after 12 hours.
    expect(openKeys()).toEqual([["cert:kedai.example.com", BLOG]]);
    await minutes(monitor, 2);
    expect(openKeys()).toEqual([
      ["app:kedai", BLOG],
      ["cert:kedai.example.com", BLOG],
    ]);
    expect(sentTo("1")).toHaveLength(3);
    expect(sentTo("2").sort()).toEqual([
      "🔴 Sertifikat kedai.example.com bermasalah",
      "🔴 kedai tidak sehat",
    ]);
    expect(texts.filter((text) => text.includes("rahasia toko"))).toHaveLength(1);
  });

  it("a deployment that failed before the move is not told to the new owner; a later one is", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    const failed = (minute: number, error: string) => ({
      lastDeploy: { ...release, at: `2026-12-23T10:0${minute}:00.000Z`, result: "failed", error },
    });
    // Failed and moved between two rounds.
    apps[2] = app("kedai", BLOG, 4302, failed(1, "rahasia toko"));
    await minutes(monitor, 2);
    expect(sent).toEqual([]);
    apps[2] = app("kedai", BLOG, 4302, failed(5, "npm ci"));
    await minutes(monitor, 1);
    expect(sentTo("2")).toEqual([expect.stringMatching(/^🔴 Deployment kedai gagal/)]);
    expect(texts.join()).not.toContain("rahasia toko");
  });

  describe("explained failures", () => {
    const failure = (id: string, minute: number, title: string, manager = false) => ({
      failure: {
        id,
        at: new Date(START + minute * MINUTE).toISOString(),
        sha: "abcdef1234",
        title,
        fix: "Jalankan ulang build-nya.",
        known: true,
        step: null,
        action: { kind: "runtime", value: null, manager },
      },
    });
    const kedai = (space: string, extra: object) => {
      apps[2] = app("kedai", space, 4302, extra);
    };

    it("go to the channels of the app's space only", async () => {
      apps = apps.map((each) => ({ ...each, failure: null }));
      const monitor = makeMonitor();
      await minutes(monitor, 1);
      kedai(TOKO, failure("a", 1, "Tes gagal"));
      await minutes(monitor, 2);
      expect(sent).toEqual([["1", "🔴 Deployment kedai gagal (abcdef1)"]]);
    });

    it("from before a move are not told to the new owner, also when they are found later", async () => {
      kedai(TOKO, { failure: null });
      const monitor = makeMonitor();
      await minutes(monitor, 5);
      kedai(BLOG, failure("a", 3, "rahasia toko"));
      await minutes(monitor, 1);
      kedai(BLOG, failure("b", 4, "rahasia toko"));
      await minutes(monitor, 1);
      expect(sent).toEqual([]);
      kedai(BLOG, failure("c", 7, "Tes gagal"));
      await minutes(monitor, 1);
      expect(sent).toEqual([["2", "🔴 Deployment kedai gagal (abcdef1)"]]);
      expect(texts.join()).not.toContain("rahasia toko");
    });

    it("the same cause again after a move is told to the new owner, who does not know it yet", async () => {
      kedai(TOKO, { failure: null });
      const monitor = makeMonitor();
      await minutes(monitor, 1);
      kedai(TOKO, failure("a", 1, "Tes gagal"));
      await minutes(monitor, 2);
      kedai(BLOG, failure("a", 1, "Tes gagal"));
      await minutes(monitor, 2);
      expect(sent.splice(0)).toEqual([["1", "🔴 Deployment kedai gagal (abcdef1)"]]);
      for (const minute of [6, 7]) {
        kedai(BLOG, failure("a", minute, "Tes gagal"));
        await minutes(monitor, 1);
      }
      expect(sent).toEqual([["2", "🔴 Deployment kedai gagal (abcdef1)"]]);
    });

    it("what only the manager of the server can do is said in the channel of a space", async () => {
      apps = apps.map((each) => ({ ...each, failure: null }));
      const monitor = makeMonitor();
      await minutes(monitor, 1);
      const told = async (extra: object, name = "kedai", space = TOKO) => {
        texts = [];
        apps = [app(name, space, 4302, { failure: null, ...extra })];
        await minutes(monitor, 1);
        return texts;
      };
      const only = "Langkah ini hanya dapat dilakukan oleh pengelola server.";
      const [text] = await told(failure("a", 1, "Runtime belum ada", true));
      expect(text).toContain(`belum ada. Jalankan ulang build-nya. ${only} Versi sebelumnya`);
      const [other] = await told(failure("b", 2, "Tes gagal"));
      expect(other).toContain("Tes gagal. Jalankan ulang build-nya. Versi sebelumnya");
      // The members can do a part of it themselves, and the advice already names the manager.
      const full = failure("d", 3, "Jatah disk penuh", true);
      const fix = "Hapus data yang tidak dipakai lagi, atau minta pengelola server menambah jatah.";
      const [quota] = await told({ failure: { ...full.failure, fix } });
      expect(quota).toContain(`${fix} Versi sebelumnya`);
      expect(quota).not.toContain(only);
      // The channel of the server is the manager's.
      const [own] = await told(failure("c", 3, "Runtime belum ada", true), "portal", "main");
      expect(own).toContain("belum ada. Jalankan ulang build-nya. Versi sebelumnya");
    });

    it("from a time in which the space was frozen are old news", async () => {
      kedai(TOKO, { failure: null });
      const monitor = makeMonitor();
      await minutes(monitor, 1);
      const freeze = (frozen: boolean) => {
        spaces = spaces.map((space) => (space.id === TOKO ? { ...space, frozen } : space));
        store.syncSpaces(spaces.map((space) => ({ frozen: false, ...space })));
      };
      freeze(true);
      await minutes(monitor, 5);
      kedai(TOKO, failure("a", 5, "Tes gagal"));
      await minutes(monitor, 4);
      freeze(false);
      kedai(TOKO, failure("a", 5, "Tes gagal"));
      await minutes(monitor, 2);
      expect(sent).toEqual([]);
      // Also with the same cause as in that time.
      kedai(TOKO, failure("a", 12, "Tes gagal"));
      await minutes(monitor, 1);
      expect(sentTo("1")).toEqual(["🔴 Deployment kedai gagal (abcdef1)"]);
    });
  });

  it("the problems of builds on GitHub are logged with their space", async () => {
    const problems = [
      { space: TOKO, problem: "akses ditolak" },
      { space: BLOG, problem: null },
    ];
    const agent = {
      async call<T>({ op }: AgentRequest): Promise<T> {
        if (op === "builds-watch") return problems as T;
        if (op === "db-health") return { backups: [] } as T;
        return (op === "list" ? structuredClone(apps) : []) as T;
      },
    };
    await minutes(makeMonitor({ agent }), 7);
    expect(logs).toEqual([`[monitor] build di GitHub, ruang ${TOKO}: akses ditolak`]);
    expect(sent).toEqual([]);
  });

  it("when the owners cannot be followed, nothing about apps is done in that round; the rest goes on", async () => {
    const heartbeat = vi.fn(async () => {});
    const monitor = makeMonitor({ heartbeat });
    vi.spyOn(metrics, "syncSampledApps").mockImplementation(() => {
      throw new Error("database terkunci");
    });
    usage = [{ space: TOKO, memoryMb: 495, diskMb: 1, limits: { memoryMb: 500, diskMb: 1000 } }];
    badCerts.add("kedai.example.com");
    stats.disk.availableBytes = 10;
    await minutes(monitor, 1);
    expect(metrics.lastAppSamples("kedai", 9)).toEqual([]);
    expect(openKeys()).toEqual([["disk", null]]);
    expect(sentTo("9")).toEqual(["🟠 Disk hampir penuh"]);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    vi.mocked(metrics.syncSampledApps).mockRestore();
    await minutes(monitor, 1);
    expect(openKeys()).toContainEqual(["cert:kedai.example.com", TOKO]);
  });

  it("the daily summary waits for a round with owners", async () => {
    now = Date.UTC(2026, 11, 23, 1, 0, 0);
    const monitor = makeMonitor();
    vi.spyOn(metrics, "syncSampledApps").mockImplementationOnce(() => {
      throw new Error("database terkunci");
    });
    await minutes(monitor, 1);
    expect(texts).toEqual([]);
    await minutes(monitor, 1);
    expect(texts).toEqual([expect.stringContaining("kedai 100%")]);
  });

  it("a domain whose owner was unknown when certificates were checked is checked as soon as it is known", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    now += 12 * 60 * MINUTE;
    apps[2] = app("kedai", null, 4302);
    badCerts.add("kedai.example.com");
    await minutes(monitor, 1);
    expect(sent).toEqual([]);
    apps[2] = app("kedai", TOKO, 4302);
    await minutes(monitor, 1);
    expect(sentTo("1")).toEqual(["🔴 Sertifikat kedai.example.com bermasalah"]);
  });

  it("an app that disappears: its alerts close without a message and its charts are removed", async () => {
    const monitor = makeMonitor();
    down = new Set([4302]);
    badCerts.add("kedai.example.com");
    await minutes(monitor, 3);
    apps.splice(2, 1);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    expect(sentTo("1")).toHaveLength(2);
    expect(metrics.lastAppSamples("kedai", 9)).toEqual([]);
    expect(metrics.lastAppSamples("portal", 9)).toHaveLength(4);
  });

  it("samples from before the panel kept owners: they stay with one space, not on a shared server", async () => {
    const sample = (name: string) => ({
      ts: now - 5 * MINUTE,
      app: name,
      up: true,
      status: 200,
      ms: 1,
      active: null,
      memory: null,
      restarts: null,
    });
    metrics.insertAppSamples([sample("kedai")]);
    await minutes(makeMonitor(), 1);
    expect(metrics.lastAppSamples("kedai", 9)).toHaveLength(1);

    store = openStore(":memory:", () => new Date(now));
    metrics = createMonitorStore(store.db, store.everShared);
    metrics.insertAppSamples([sample("portal")]);
    spaces = [{ id: "main", name: "Utama" }];
    apps = [app("portal", "main", 4301)];
    await minutes(makeMonitor(), 1);
    expect(metrics.lastAppSamples("portal", 9)).toHaveLength(2);
  });

  it("a domain that moves between two apps of one space keeps its open alert", async () => {
    apps.push(app("toko", TOKO, 4304, { domains: [] }));
    badCerts.add("kedai.example.com");
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    const [before] = metrics.listOpenAlerts();
    apps[2] = app("kedai", TOKO, 4302, { domains: [] });
    apps[4] = app("toko", TOKO, 4304, { domains: ["kedai.example.com"] });
    await minutes(monitor, 1);
    expect(metrics.listOpenAlerts()).toEqual([before]);
    expect(metrics.listVisibleAlerts({ spaces: [TOKO], manager: false }, { open: true })).toEqual([
      before,
    ]);
    expect(sentTo("1")).toHaveLength(1);
  });
});

describe("frozen space", () => {
  const freeze = (frozen: boolean) => {
    spaces[1] = { id: TOKO, name: "Toko Budi", frozen };
    store.syncSpaces(spaces.map((space) => ({ frozen: false, ...space })));
  };
  const backup = {
    enabled: true,
    lastAt: "2026-12-23T00:00:00.000Z",
    ok: false,
    bytes: null,
    error: "ditolak",
    lastSuccessAt: null,
  };
  const kedai = (extra = {}, restarts = 0) =>
    app("kedai", TOKO, 4302, {
      unit: { active: "active", sub: "running", restarts, memoryBytes: 1 },
      ...extra,
    });
  beforeEach(() => {
    store.saveChannels(TOKO, telegram("1"));
  });

  it("open alerts close silently, no new ones open; the server's go on", async () => {
    const monitor = makeMonitor();
    down = new Set([4302, 4303]);
    badCerts.add("kedai.example.com");
    apps[2] = kedai({ backup });
    usage = [{ space: TOKO, memoryMb: 495, diskMb: 990, limits: { memoryMb: 500, diskMb: 1000 } }];
    await minutes(monitor, 3);
    expect(openKeys().filter(([, space]) => space === TOKO)).toHaveLength(5);
    const before = sent.length;

    freeze(true);
    const failed = { ...release, at: "2026-12-23T11:00:00.000Z", result: "failed", error: "x" };
    apps[2] = kedai({ backup, lastDeploy: failed }, 4);
    // Also when the question about use fails.
    usage = new Error("sibuk");
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([["app:warta", BLOG]]);
    usage = [{ space: TOKO, memoryMb: 495, diskMb: 990, limits: { memoryMb: 500, diskMb: 1000 } }];
    stats.disk.availableBytes = 10;
    now += 12 * 60 * MINUTE;
    await minutes(monitor, 5);
    expect(openKeys()).toEqual([
      ["app:warta", BLOG],
      ["disk", null],
    ]);
    expect(sent.slice(before)).toEqual([["9", "🟠 Disk hampir penuh"]]);

    // The failed deployment from before is old news; what is still wrong is told again.
    freeze(false);
    down = new Set();
    usage = [];
    await minutes(monitor, 2);
    expect(sentTo("1").slice(-2).sort()).toEqual([
      "🔴 Cadangan kedai gagal",
      "🔴 Sertifikat kedai.example.com bermasalah",
    ]);
    expect(texts.join()).not.toContain("Deployment kedai");
  });

  it("after it: apps that are starting give no alarm, one that stays down does after three minutes", async () => {
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    down = new Set([4302]);
    // Stopped before the panel knew of the freeze, which is short.
    await minutes(monitor, 2);
    freeze(true);
    await minutes(monitor, 1);
    freeze(false);
    usage = [{ space: TOKO, memoryMb: 495, diskMb: 1, limits: { memoryMb: 500, diskMb: 1000 } }];
    apps[2] = kedai({}, 1);
    await minutes(monitor, 1);
    apps[2] = kedai({}, 2);
    await minutes(monitor, 1);
    expect(sent).toEqual([]);
    await minutes(monitor, 1);
    expect(sentTo("1").sort()).toEqual([
      "🔴 kedai tidak sehat",
      "🟠 Jatah RAM ruang Toko Budi hampir habis",
    ]);
    apps[2] = kedai({}, 3);
    await minutes(monitor, 1);
    expect(sentTo("1")).toContainEqual(expect.stringMatching(/^🟠 kedai berhenti mendadak/));
  });

  it("a bad certificate from before a short freeze is looked at again right after it", async () => {
    const monitor = makeMonitor();
    badCerts.add("kedai.example.com");
    await minutes(monitor, 1);
    freeze(true);
    await minutes(monitor, 2);
    expect(openKeys()).toEqual([]);
    freeze(false);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([["cert:kedai.example.com", TOKO]]);
  });

  it("the daily summary for managers names its apps as frozen", async () => {
    freeze(true);
    now = Date.UTC(2026, 11, 23, 1, 0, 0);
    await minutes(makeMonitor(), 1);
    const summary = texts.find((text) => text.startsWith("📋"));
    expect(summary).toContain("kedai dibekukan");
    expect(summary).toContain("warta 100%");
  });
});

describe("own channels of main", () => {
  it("messages that wait for them go to the server's channels when the last one is removed", async () => {
    store.saveChannels("main", { ...telegram("5"), discordWebhookUrl: webhook("utama") });
    broken.add("5").add("utama");
    down = new Set([4301]);
    const monitor = makeMonitor();
    await minutes(monitor, 3);
    expect(metrics.countUnsent(now, ["main"])).toBe(2);
    store.saveChannels("main", telegram("5"));
    await minutes(monitor, 1);
    expect(sentTo("9")).toEqual([]);
    store.saveChannels("main", { telegram: null, discordWebhookUrl: null });
    await minutes(monitor, 1);
    expect(sentTo("9")).toEqual(["🔴 portal tidak sehat"]);
    expect(metrics.countUnsent(now, ["main"])).toBe(0);
  });
});

describe("daily summary", () => {
  it("one, to the server's channels, with only names and status of the apps of other spaces", async () => {
    store.saveChannels(TOKO, telegram("1"));
    badCerts.add("kedai.example.com");
    const failed = {
      enabled: true,
      lastAt: "2026-12-23T00:00:00.000Z",
      ok: false,
      bytes: null,
      error: "ditolak",
      lastSuccessAt: null,
    };
    apps[2] = app("kedai", TOKO, 4302, { backup: failed });
    usage = [{ space: TOKO, memoryMb: 495, diskMb: 1, limits: { memoryMb: 500, diskMb: 1000 } }];
    now = Date.UTC(2026, 11, 23, 1, 0, 0);
    await minutes(makeMonitor(), 2);
    const summaries = texts.filter((text) => text.startsWith("📋"));
    expect(summaries).toHaveLength(1);
    expect(sentTo("9")).toContainEqual(expect.stringMatching(/^📋/));
    expect(summaries[0]).toContain("kedai 100%");
    expect(summaries[0]).toContain("Jatah RAM ruang Toko Budi hampir habis");
    for (const detail of ["kedai.example.com", "Cadangan", "Sertifikat bermasalah"])
      expect(summaries[0]).not.toContain(detail);
    expect(summaries[0]).toContain("Sertifikat terdekat: panel.example.com");
  });
});

describe("notices from the panel", () => {
  it("go to the channels of the named spaces only, each chat once", async () => {
    store.saveChannels(TOKO, telegram("1"));
    store.saveChannels(BLOG, telegram("2"));
    const monitor = makeMonitor();
    monitor.tell([TOKO, "main"], "budi diatur ulang");
    await minutes(monitor, 1);
    expect(sent).toEqual([
      ["9", "budi diatur ulang"],
      ["1", "budi diatur ulang"],
    ]);
  });

  it("a runtime update tells every space whose apps are restarted, with only its own app names", async () => {
    store.saveChannels(TOKO, telegram("1"));
    const monitor = makeMonitor();
    monitor.runtimeUpdate(
      "node 24",
      new Map([
        [TOKO, ["kedai"]],
        [BLOG, ["warta", "majalah"]],
        ["main", []],
      ]),
    );
    await minutes(monitor, 1);
    expect(sent).toEqual([["1", "🔵 Pembaruan runtime node 24 dimulai"]]);
    expect(texts[0]).toContain("kedai");
    expect(texts[0]).not.toMatch(/warta|majalah/);
    // Without channels it is still in the panel, for that space only.
    const seen = (space: string) =>
      metrics
        .listVisibleAlerts({ spaces: [space], manager: true }, { limit: 9 })
        .map(({ detail }) => detail);
    expect(seen(BLOG)).toEqual([expect.stringContaining("warta, majalah")]);
    expect(seen("main")).toEqual([]);
  });

  it("the test message names the space", async () => {
    const monitor = makeMonitor();
    const channels = createChannelsFor([], () => telegram("1"), fetchFn)(TOKO);
    await monitor.sendTest("budi", "telegram", channels, "Toko Budi");
    expect(texts[0]).toContain("Peringatan ruang Toko Budi akan dikirim ke Telegram ini");
  });
});

describe("one space, as in 0.5", () => {
  beforeEach(() => {
    spaces = [{ id: "main", name: "Utama" }];
    apps = [app("panel", "panel", 4600), app("portal", "main", 4301)];
  });

  it("same messages, also when an app is removed; no question about usage and no notices", async () => {
    const monitor = makeMonitor();
    down = new Set([4301]);
    await minutes(monitor, 3);
    monitor.tell(["main"], "tidak dikirim");
    monitor.runtimeUpdate("node 24", new Map([["main", ["portal"]]]));
    apps.pop();
    await minutes(monitor, 1);
    expect(sentTo("9")).toEqual([
      "🔴 portal tidak sehat",
      expect.stringMatching(/^✅ Pulih: portal tidak sehat/),
    ]);
    expect(calls.some(({ op }) => op === "space-usage")).toBe(false);
    const rows = store.db.prepare("SELECT DISTINCT space FROM outbox").all();
    expect(rows).toEqual([{ space: null }]);
  });

  it("a certificate alert of the panel's domain from 0.5 becomes one of the server; one about the backup of a removed app closes", async () => {
    metrics.openAlert("cert:panel.example.com", "critical", "lama", null, now, "main");
    metrics.openAlert("backup:hilang", "critical", "lama", null, now, "main");
    badCerts.add("panel.example.com");
    await minutes(makeMonitor(), 1);
    expect(openKeys()).toEqual([["cert:panel.example.com", "panel"]]);
    expect(sent).toEqual([]);
  });

  it("an engine that does not name spaces yet: everything is of main", async () => {
    apps = [{ ...app("portal", "main", 4301), space: undefined } as unknown as App];
    down = new Set([4301]);
    await minutes(makeMonitor(), 3);
    expect(openKeys()).toEqual([["app:portal", "main"]]);
  });
});

describe("database of panel 0.5", () => {
  const old = () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, kind TEXT NOT NULL,
        level TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, opened_at INTEGER NOT NULL, resolved_at INTEGER);
      CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL DEFAULT 'telegram',
        created_at INTEGER NOT NULL, text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER,
        last_error TEXT);
    `);
    // The statements of panel 0.5, as they were.
    const insert = () => {
      for (const key of ["app:portal", "app:panel", "cert:a.example.com", "disk"])
        db.prepare(
          "INSERT INTO alerts (key, kind, level, title, detail, opened_at) VALUES (?, 'state', ?, ?, ?, ?)",
        ).run(key, "warning", key, null, START);
      db.prepare("INSERT INTO outbox (channel, created_at, text) VALUES (?, ?, ?)").run(
        "telegram",
        START,
        "lama",
      );
    };
    return { db, insert };
  };

  it("its alerts become those of main, its messages those of the server; 0.5 can still write", () => {
    const { db, insert } = old();
    insert();
    const migrated = createMonitorStore(db);
    const spaceOf = (key: string) => migrated.findOpenAlert(key)?.space;
    expect(["app:portal", "app:panel", "cert:a.example.com", "disk"].map(spaceOf)).toEqual([
      "main",
      "panel",
      "main",
      null,
    ]);
    expect(migrated.pendingMessages("telegram", START, 9)).toHaveLength(1);
    db.exec("DELETE FROM alerts");
    expect(insert).not.toThrow();
  });

  it("alerts written by 0.5 on a server that was shared are given to nobody", () => {
    const { db, insert } = old();
    createMonitorStore(db);
    insert();
    const migrated = createMonitorStore(db, () => true);
    expect(migrated.listOpenAlerts().map(({ space }) => space)).toEqual([null, null, null, null]);
    const seen = migrated.listVisibleAlerts({ spaces: ["main"], manager: true }, { open: true });
    expect(seen.map(({ key }) => key)).toEqual(["disk"]);
  });
});

describe("alerts in the panel", () => {
  it("only those of the space, and for managers those of the server and all quotas; fast among 26,000 of others", () => {
    const at = START;
    const add = (key: string, space: string | null) => {
      metrics.recordEvent(key, "warning", key, null, at, space);
    };
    add("crash:kedai", TOKO);
    add("app:panel", "panel");
    add("disk", null);
    add("quota-ram:s1toko", TOKO);
    store.db.exec("BEGIN");
    for (let i = 0; i < 26_000; i += 1) add("crash:warta", BLOG);
    store.db.exec("COMMIT");
    const keys = (spaceIds: string[], manager: boolean) =>
      metrics
        .listVisibleAlerts({ spaces: spaceIds, manager }, { limit: 100 })
        .map(({ key }) => key)
        .sort();
    const started = performance.now();
    expect(keys([TOKO], false)).toEqual(["crash:kedai", "quota-ram:s1toko"]);
    expect(keys(["main"], true)).toEqual(["app:panel", "disk", "quota-ram:s1toko"]);
    expect(keys(["main"], false)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
    expect(keys([BLOG], false)).toHaveLength(100);
  });
});

describe("database backups", () => {
  const failed = (space: string, id: string, name: string) => ({
    space,
    id,
    name,
    ok: false,
    at: "2026-12-23T00:00:00.000Z",
    lastSuccessAt: null,
    error: "ditolak",
  });

  it("goes to its space only, keeps its alert between rounds, and names no other space", async () => {
    store.saveChannels(TOKO, telegram("1"));
    store.saveChannels(BLOG, { telegram: null, discordWebhookUrl: webhook("blog") });
    databaseBackups = [failed(TOKO, "dtoko0001", "toko"), failed(BLOG, "dblog0001", "warta")];
    const monitor = makeMonitor();
    await minutes(monitor, 3);
    expect(sentTo("1")).toEqual(["🔴 Cadangan database toko gagal"]);
    expect(sentTo("blog")).toEqual(["🔴 Cadangan database warta gagal"]);
    expect(sentTo("9")).toEqual([]);
    const toko = texts.find((text) => text.includes("database toko")) ?? "";
    expect(toko).toContain(`${ORIGIN}/databases/dtoko0001`);
    expect(toko).not.toMatch(/Blog Siti|warta|s2blog/);
    expect(openKeys()).toEqual([
      ["db-backup:dblog0001", BLOG],
      ["db-backup:dtoko0001", TOKO],
    ]);
  });

  it("closes without a message while its space is frozen", async () => {
    store.saveChannels(TOKO, telegram("1"));
    databaseBackups = [failed(TOKO, "dtoko0001", "toko")];
    const monitor = makeMonitor();
    await minutes(monitor, 1);
    spaces = spaces.map((space) => ({ ...space, frozen: space.id === TOKO }));
    store.syncSpaces(spaces.map((space) => ({ frozen: false, ...space })));
    await minutes(monitor, 2);
    expect(openKeys()).toEqual([]);
    expect(sentTo("1")).toHaveLength(1);
  });
});

describe("database services and connections", () => {
  type Service = { running: boolean; oomKills: number; restarts: number };
  const service = (extra: Partial<Service> = {}, engine = "postgres") => ({
    engine,
    running: true,
    memoryBytes: 1,
    oomKills: 0,
    restarts: 0,
    ...extra,
  });
  const created = (space: string, id: string, name: string, connections: number | null = 1) => ({
    id,
    space,
    name,
    origin: "created",
    engine: "postgres",
    reachable: null,
    connections,
    limit: connections === null ? null : 20,
  });
  const connected = (reachable: boolean | null) => ({
    ...created(TOKO, "dluar0001", "gudang", null),
    origin: "connected",
    reachable,
  });
  const freeze = (id: string | null) => {
    spaces = spaces.map((space) => ({ ...space, frozen: space.id === id }));
    store.syncSpaces(spaces.map((space) => ({ frozen: false, ...space })));
  };
  const textTo = (part: string) => texts.filter((text) => text.includes(part));

  beforeEach(() => {
    store.saveChannels(TOKO, telegram("1"));
    store.saveChannels(BLOG, { telegram: null, discordWebhookUrl: webhook("blog") });
  });

  it("a service that is down: the managers and the spaces that use it, each about its own; ends by itself", async () => {
    const databases = [
      created(TOKO, "dtoko0001", "toko", null),
      { ...created(BLOG, "dblog0001", "warta", null), engine: "mariadb" },
    ];
    databaseHealth = {
      services: [service({ running: false }), service({}, "mariadb")],
      databases,
    };
    const monitor = makeMonitor();
    // One round is not enough: it may just be starting again.
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    await minutes(monitor, 3);
    expect(sentTo("9")).toEqual(["🔴 Layanan PostgreSQL mati"]);
    expect(sentTo("1")).toEqual(["🔴 Layanan PostgreSQL mati"]);
    expect(sentTo("blog")).toEqual([]);
    expect(openKeys()).toEqual([
      ["db-service:postgres", "panel"],
      [`db-service:postgres:${TOKO}`, TOKO],
    ]);
    const forSpace = textTo("database toko");
    expect(forSpace).toHaveLength(1);
    expect(forSpace[0]).not.toMatch(/warta|Blog|s2blog|MariaDB/);
    // A space sees its own, a manager only the one for managers.
    const keys = (spaceIds: string[], manager: boolean) =>
      metrics
        .listVisibleAlerts({ spaces: spaceIds, manager }, { open: true })
        .map(({ key }) => key);
    expect(keys([TOKO], false)).toEqual([`db-service:postgres:${TOKO}`]);
    expect(keys([TOKO], true)).toEqual(["db-service:postgres"]);
    expect(keys([BLOG], false)).toEqual([]);

    databaseHealth = { services: [service()], databases };
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    const solved = "✅ Pulih: Layanan PostgreSQL mati (setelah 3 menit)";
    expect(sentTo("9").at(-1)).toBe(solved);
    expect(sentTo("1").at(-1)).toBe(solved);
  });

  it("one chat for the server and the space gets one message", async () => {
    store.saveChannels(TOKO, telegram("9"));
    databaseHealth = {
      services: [service({ running: false })],
      databases: [created(TOKO, "dtoko0001", "toko", null)],
    };
    const monitor = makeMonitor();
    await minutes(monitor, 3);
    databaseHealth = { services: [service()], databases: [] };
    await minutes(monitor, 1);
    expect(sentTo("9")).toEqual([
      "🔴 Layanan PostgreSQL mati",
      "✅ Pulih: Layanan PostgreSQL mati (setelah 2 menit)",
    ]);
  });

  it("a removed service closes its alert without a message", async () => {
    databaseHealth = { services: [service({ running: false })], databases: [] };
    const monitor = makeMonitor();
    await minutes(monitor, 2);
    databaseHealth = { services: [], databases: [] };
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    expect(sentTo("9")).toHaveLength(1);
  });

  it("killed for lack of memory, or started again by systemd: told once, also across a restart of the panel", async () => {
    const databases = [created(TOKO, "dtoko0001", "toko")];
    databaseHealth = { services: [service({ oomKills: 4, restarts: 2 })], databases };
    await minutes(makeMonitor(), 2);
    // What happened before the first look is not news.
    expect(sent).toEqual([]);
    databaseHealth = { services: [service({ oomKills: 5, restarts: 3 })], databases };
    await minutes(makeMonitor(), 3);
    expect(sentTo("9")).toEqual(["🟠 Layanan PostgreSQL kehabisan RAM"]);
    expect(sentTo("1")).toEqual(["🟠 Layanan PostgreSQL kehabisan RAM"]);
    now += 60 * MINUTE;
    databaseHealth = { services: [service({ oomKills: 5, restarts: 4 })], databases };
    await minutes(makeMonitor(), 1);
    expect(sentTo("9").at(-1)).toBe("🟠 Layanan PostgreSQL berhenti mendadak dan dimulai ulang");
    // The server was started again: the counters are too, each on its own.
    now += 60 * MINUTE;
    databaseHealth = { services: [service({ oomKills: 0, restarts: 0 })], databases };
    await minutes(makeMonitor(), 1);
    expect(sentTo("9")).toHaveLength(2);
    databaseHealth = { services: [service({ oomKills: 0, restarts: 3 })], databases };
    await minutes(makeMonitor(), 1);
    expect(sentTo("9")).toHaveLength(3);
    now += 60 * MINUTE;
    databaseHealth = { services: [service({ oomKills: 1, restarts: 1 })], databases };
    await minutes(makeMonitor(), 1);
    expect(sentTo("9").at(-1)).toBe("🟠 Layanan PostgreSQL kehabisan RAM");
    expect(openKeys()).toEqual([]);
  });

  it("killed every minute: one message, then at most one per hour with the count", async () => {
    let kills = 0;
    const databases = [created(TOKO, "dtoko0001", "toko"), created(BLOG, "dblog0001", "warta")];
    const see = () => {
      databaseHealth = { services: [service({ oomKills: kills, restarts: kills })], databases };
    };
    const monitor = makeMonitor();
    see();
    await minutes(monitor, 1);
    for (kills = 1; kills <= 125; kills += 1) {
      see();
      await minutes(monitor, 1);
    }
    kills = 125;
    const title = "🟠 Layanan PostgreSQL kehabisan RAM";
    const told = [title, `${title} (60 kali)`, `${title} (60 kali)`];
    for (const chat of ["9", "1", "blog"]) expect(sentTo(chat)).toEqual(told);
    expect(textTo("Terjadi 60 kali sejak pemberitahuan sebelumnya.")).toHaveLength(6);
    // What came after the last message is told when its hour is over, also when it has stopped.
    see();
    await minutes(monitor, 120);
    expect(sentTo("9")).toEqual([...told, `${title} (4 kali)`]);
  });

  it("connections at 80% of the limit for 5 minutes: only its space; ends below 70%", async () => {
    const using = (connections: number | null) => {
      const database = { ...created(TOKO, "dtoko0001", "toko", connections), limit: 20 };
      databaseHealth = { services: [service()], databases: [database] };
    };
    using(16);
    const monitor = makeMonitor();
    await minutes(monitor, 4);
    expect(sent).toEqual([]);
    await minutes(monitor, 2);
    expect(sentTo("1")).toEqual(["🟠 Koneksi database toko hampir habis"]);
    expect(texts[0]).toContain("16 dari 20 koneksi");
    expect(texts[0]).toContain(`${ORIGIN}/databases/dtoko0001`);
    expect(sentTo("9")).toEqual([]);
    for (const [connections, open] of [
      [15, true],
      [null, true],
      [13, false],
    ] as const) {
      using(connections);
      await minutes(monitor, 1);
      expect(openKeys()).toHaveLength(open ? 1 : 0);
    }
    expect(sentTo("1").at(-1)).toMatch(/^✅ Pulih: Koneksi database toko hampir habis/);
    // A short peak is not a problem.
    using(20);
    await minutes(monitor, 4);
    using(15);
    await minutes(monitor, 1);
    using(20);
    await minutes(monitor, 4);
    expect(openKeys()).toEqual([]);
  });

  it("a connected database that cannot be reached for 5 minutes, with a round without an answer in between", async () => {
    const see = (reachable: boolean | null) => {
      databaseHealth = { services: [], databases: [connected(reachable)] };
    };
    see(false);
    await minutes(makeMonitor(), 2);
    see(null);
    await minutes(makeMonitor(), 1);
    see(false);
    // The panel was started again in between.
    const monitor = makeMonitor();
    await minutes(monitor, 2);
    expect(openKeys()).toEqual([]);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([["db-unreachable:dluar0001", TOKO]]);
    expect(sentTo("1")).toEqual(["🔴 Database gudang tidak dapat dihubungi"]);
    expect(sentTo("9")).toEqual([]);
    // Not known is not solved.
    see(null);
    await minutes(monitor, 10);
    expect(openKeys()).toHaveLength(1);
    see(true);
    await minutes(monitor, 4);
    expect(openKeys()).toHaveLength(1);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    expect(sentTo("1")).toHaveLength(2);
  });

  it("a connected database whose address is known only every 4th round is told as well", async () => {
    const monitor = makeMonitor();
    for (let i = 0; i < 5; i += 1) {
      databaseHealth = { services: [], databases: [connected(false)] };
      await minutes(monitor, 1);
      expect(openKeys()).toHaveLength(i < 4 ? 0 : 1);
      databaseHealth = { services: [], databases: [connected(null)] };
      await minutes(monitor, 3);
    }
    // Longer without an answer: nobody knows what happened in between.
    expect(sentTo("1")).toHaveLength(1);
  });

  it("a connected database that comes and goes is one alert, which ends after 5 good minutes", async () => {
    const see = (reachable: boolean | null) => {
      databaseHealth = { services: [], databases: [connected(reachable)] };
    };
    const monitor = makeMonitor();
    for (let i = 0; i < 10; i += 1) {
      see(false);
      await minutes(monitor, 5);
      see(true);
      await minutes(monitor, 1);
    }
    expect(sentTo("1")).toEqual(["🔴 Database gudang tidak dapat dihubungi"]);
    await minutes(monitor, 2);
    see(null);
    await minutes(monitor, 1);
    see(true);
    await minutes(monitor, 1);
    expect(openKeys()).toHaveLength(1);
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    expect(sentTo("1")).toHaveLength(2);
  });

  it("a service whose only space cannot be read stays an open alert, also for the managers", async () => {
    const down = {
      services: [service({ running: false })],
      databases: [created(TOKO, "dtoko0001", "toko", null)],
    };
    databaseHealth = down;
    const monitor = makeMonitor();
    await minutes(monitor, 3);
    databaseHealth = { services: [], databases: [] };
    unreadable = [TOKO];
    await minutes(monitor, 5);
    expect(openKeys()).toHaveLength(2);
    databaseHealth = down;
    unreadable = [];
    await minutes(monitor, 3);
    expect(sentTo("9")).toEqual(["🔴 Layanan PostgreSQL mati"]);
    expect(sentTo("1")).toEqual(["🔴 Layanan PostgreSQL mati"]);
  });

  it("minutes of long ago do not count", async () => {
    databaseHealth = { services: [], databases: [connected(false)] };
    const monitor = makeMonitor();
    await minutes(monitor, 4);
    now += 30 * MINUTE;
    await minutes(monitor, 4);
    expect(openKeys()).toEqual([]);
    await minutes(monitor, 1);
    expect(openKeys()).toHaveLength(1);
  });

  it("a space whose list cannot be read keeps its alerts; a removed database does not", async () => {
    databaseHealth = { services: [], databases: [connected(false)] };
    const monitor = makeMonitor();
    await minutes(monitor, 5);
    databaseHealth = { services: [], databases: [] };
    unreadable = [TOKO];
    await minutes(monitor, 2);
    expect(openKeys()).toHaveLength(1);
    unreadable = [];
    await minutes(monitor, 1);
    expect(openKeys()).toEqual([]);
    expect(sentTo("1")).toHaveLength(1);
  });

  it("says nothing about a frozen space, also not that something is solved", async () => {
    const databases = [created(TOKO, "dtoko0001", "toko", null), connected(false)];
    databaseHealth = { services: [service({ running: false })], databases };
    const monitor = makeMonitor();
    await minutes(monitor, 6);
    expect(openKeys()).toHaveLength(3);
    freeze(TOKO);
    await minutes(monitor, 6);
    expect(openKeys()).toEqual([["db-service:postgres", "panel"]]);
    expect(sentTo("1")).toHaveLength(2);
  });

  it("an engine without these numbers: nothing is watched, and what was open closes without a message", async () => {
    databaseHealth = { services: [service({ running: false })], databases: [connected(false)] };
    const monitor = makeMonitor();
    await minutes(monitor, 5);
    expect(openKeys()).toHaveLength(2);
    const before = sent.length;
    databaseHealth = {};
    await minutes(monitor, 2);
    expect(openKeys()).toEqual([]);
    expect(sent).toHaveLength(before);
    expect(logs).toEqual([]);
  });

  it("the daily summary names a service that is down once", async () => {
    databaseHealth = {
      services: [service({ running: false })],
      databases: [created("main", "dmain0001", "portal", null)],
    };
    now = Date.UTC(2026, 11, 23, 0, 57, 0);
    await minutes(makeMonitor(), 5);
    const [summary = ""] = texts.filter((text) => text.startsWith("📋"));
    expect(summary.split("Layanan PostgreSQL mati")).toHaveLength(2);
  });
});
