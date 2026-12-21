import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createAgent } from "./agent.js";
import { createAccessVerifier } from "./auth/cf-access.js";
import { type Config, ConfigError, parseConfig } from "./config.js";
import { createApp } from "./http/app.js";
import { webRootIfBuilt } from "./http/static.js";
import { type Channel, createMonitor } from "./monitor/monitor.js";
import { createMonitorStore } from "./monitor/store.js";
import { createDiscordNotifier, createHeartbeat, createTelegramNotifier } from "./notify.js";
import { checkCert, checkHealth, probeSite, readCpuTimes } from "./probe.js";
import { openStore } from "./store.js";
import { readServerStats } from "./system.js";

let config: Config;
try {
  config = parseConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}

const store = openStore(config.databasePath);
const metrics = createMonitorStore(store.db);
const agent = createAgent(config.agentSocket);
const telegram = config.telegram;
const channels: Channel[] = [];
if (telegram !== null && telegram.chatId !== null)
  channels.push({
    name: "telegram",
    notifier: createTelegramNotifier(telegram.token, telegram.chatId),
  });
if (config.discordWebhookUrl !== null)
  channels.push({ name: "discord", notifier: createDiscordNotifier(config.discordWebhookUrl) });

const monitor = createMonitor({
  store: metrics,
  agent,
  readStats: readServerStats,
  readCpu: readCpuTimes,
  checkHealth: (port, path) => checkHealth(port, path),
  probeSite: (domain, path) => probeSite(domain, path),
  checkCert: (domain) => checkCert(domain),
  channels,
  heartbeat: config.heartbeatUrl ? createHeartbeat(config.heartbeatUrl) : null,
  now: () => Date.now(),
  origin: config.origin,
  timeZone: config.timezone,
  summaryTime: config.summaryTime,
  log: (message) => console.log(message),
});

const app = createApp({
  config,
  store,
  agent,
  verifyAccess: config.access ? createAccessVerifier(config.access) : null,
  readStats: readServerStats,
  checkHealth: (port, path) => checkHealth(port, path),
  metrics,
  alerts: {
    telegram: telegram === null ? "off" : telegram.chatId === null ? "no-chat" : "on",
    discord: config.discordWebhookUrl === null ? "off" : "on",
    heartbeat: config.heartbeatUrl !== null,
    sendTest: (username, channel) => monitor.sendTest(username, channel),
    lastTickAt: () => monitor.lastTickAt(),
  },
  now: () => Date.now(),
  webRoot: webRootIfBuilt(fileURLToPath(new URL("./web", import.meta.url))),
});

if (config.access === null)
  console.warn("[panel] PERINGATAN: tanpa Cloudflare Access (hanya untuk development lokal)");
const telegramState = channels.some((c) => c.name === "telegram")
  ? "aktif"
  : telegram
    ? "token ada, TELEGRAM_CHAT_ID belum diisi"
    : "mati";
console.log(
  `[panel] monitor ${hostname()}: Telegram ${telegramState}, Discord ${config.discordWebhookUrl ? "aktif" : "mati"}, heartbeat ${config.heartbeatUrl ? "aktif" : "mati"}`,
);

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`[panel] mendengarkan di http://${config.host}:${info.port}`);
});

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
  });
}
