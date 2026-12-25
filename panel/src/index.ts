import dns from "node:dns";
import type { Server } from "node:http";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createAgent } from "./agent.js";
import { type AccessVerifier, createAccessVerifier } from "./auth/cf-access.js";
import { type Config, ConfigError, parseConfig } from "./config.js";
import { type Access, createDoorsReader, panelUrl } from "./doors.js";
import { createApp } from "./http/app.js";
import { webRootIfBuilt } from "./http/static.js";
import { createUploads } from "./http/uploads.js";
import { createMonitor } from "./monitor/monitor.js";
import { createMonitorStore } from "./monitor/store.js";
import { allowSlowConnect, createChannels, createChannelsFor, createHeartbeat } from "./notify.js";
import { checkCert, checkHealth, probeSite, readCpuTimes } from "./probe.js";
import { limitSlowBodies } from "./slow-requests.js";
import { createMonitorAgent } from "./space-sync.js";
import { openStore } from "./store.js";
import { readServerStats } from "./system.js";
import { createTunnelReader } from "./tunnel.js";

allowSlowConnect();

let config: Config;
try {
  config = parseConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}

const readDoors = createDoorsReader(config.doorsFile, (message) =>
  console.warn(`[panel] ${message}`),
);
const tunnel = createTunnelReader({
  metricsUrl: () => readDoors().tunnelMetrics,
  fetch,
  // Jam monoton: jam server yang dimundurkan tidak boleh menahan penyegaran alamat.
  now: () => performance.now(),
});
const verifiers = new Map<string, AccessVerifier>();
const accessVerifier = (access: Access): AccessVerifier => {
  const key = `${access.teamDomain}|${access.aud}`;
  let verifier = verifiers.get(key);
  if (!verifier) {
    verifier = createAccessVerifier(access);
    verifiers.set(key, verifier);
  }
  return verifier;
};

const store = openStore(config.databasePath);
const metrics = createMonitorStore(store.db, store.everShared);
const agent = createAgent(config.agentSocket);
const telegram = config.telegram;
const channels = createChannels(config);

const monitor = createMonitor({
  store: metrics,
  // Monitor hanya membaca daftar app: agent yang macet harus cepat ketahuan, tidak menunggu 300 detik.
  agent: createMonitorAgent(createAgent(config.agentSocket, 120_000), store),
  readStats: readServerStats,
  readCpu: readCpuTimes,
  checkHealth: (port, path) => checkHealth(port, path),
  probeSite: (domain, path) => probeSite(domain, path),
  checkCert: (domain) => checkCert(domain),
  channels,
  spaces: {
    everShared: store.everShared,
    listSpaces: store.listSpaces,
    channelsFor: createChannelsFor(channels, store.channelsOf),
  },
  heartbeat: config.heartbeatUrl ? createHeartbeat(config.heartbeatUrl) : null,
  now: () => Date.now(),
  panelUrl: () => panelUrl(readDoors(), tunnel.cached()),
  tunnel: async () => (readDoors().tunnel ? tunnel.read() : null),
  timeZone: config.timezone,
  summaryTime: config.summaryTime,
  log: (message) => console.log(message),
});

const uploads = createUploads({ dir: path.resolve(config.uploadsPath), now: () => Date.now() });
setInterval(uploads.prune, 3_600_000).unref();

const app = createApp({
  config,
  store,
  agent,
  doors: readDoors,
  tunnel,
  accessVerifier,
  resolve4: (domain) => dns.promises.resolve4(domain),
  readStats: readServerStats,
  checkHealth: (port, path) => checkHealth(port, path),
  metrics,
  alerts: {
    telegram: telegram === null ? "off" : telegram.chatId === null ? "no-chat" : "on",
    discord: config.discordWebhookUrl === null ? "off" : "on",
    heartbeat: config.heartbeatUrl !== null,
    sendTest: (username, channel, unsaved, space) =>
      monitor.sendTest(username, channel, unsaved && createChannels(unsaved), space),
    tell: monitor.tell,
    runtimeUpdate: monitor.runtimeUpdate,
    lastTickAt: () => monitor.lastTickAt(),
  },
  startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  now: () => Date.now(),
  uploads,
  webRoot: webRootIfBuilt(fileURLToPath(new URL("./web", import.meta.url))),
});

const telegramState = channels.some((c) => c.name === "telegram")
  ? "aktif"
  : telegram
    ? "token ada, TELEGRAM_CHAT_ID belum diisi"
    : "mati";
console.log(
  `[panel] monitor ${hostname()}: Telegram ${telegramState}, Discord ${config.discordWebhookUrl ? "aktif" : "mati"}, heartbeat ${config.heartbeatUrl ? "aktif" : "mati"}`,
);

const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
    // 100 MB over a slow line takes longer than the 5 minutes of Node, which limitSlowBodies keeps for all other routes.
    serverOptions: { requestTimeout: 30 * 60_000 },
  },
  (info) => {
    console.log(`[panel] mendengarkan di http://${config.host}:${info.port}`);
  },
);

limitSlowBodies(server as Server);

// Putaran monitor: sekali 5 detik setelah start, lalu tiap menit (2 detik setelah pergantian menit).
let timer: NodeJS.Timeout | undefined;
const runAndSchedule = () => {
  void monitor.tick().finally(() => {
    timer = setTimeout(runAndSchedule, 60_000 - (Date.now() % 60_000) + 2_000);
  });
};
timer = setTimeout(runAndSchedule, 5_000);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearTimeout(timer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
    // Permintaan yang masih menunggu agent (sampai 300 detik) tidak boleh menahan restart panel.
    setTimeout(() => {
      if ("closeAllConnections" in server) server.closeAllConnections();
    }, 2_000);
  });
}
