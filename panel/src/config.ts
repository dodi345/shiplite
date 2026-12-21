import { z } from "zod";

// Satu-satunya tempat membaca process.env. Pesan error hanya menyebut nama variabel.

const optional = z
  .string()
  .trim()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

const schema = z.object({
  PANEL_ORIGIN: z
    .string()
    .trim()
    .pipe(z.url())
    .refine((v) => /^https?:\/\/[^/]+$/.test(v), "origin tanpa path"),
  WEB_HOST: z.string().trim().default("127.0.0.1"),
  WEB_PORT: z.coerce.number().int().min(1).max(65535).default(4600),
  DATABASE_PATH: z.string().trim().min(1).default("data/panel.db"),
  AGENT_SOCKET: z.string().trim().min(1).default("/run/shiplite/agent.sock"),
  // Cloudflare Access: tim (mis. "admin" atau "admin.cloudflareaccess.com") dan Application Audience (AUD) tag.
  CF_ACCESS_TEAM_DOMAIN: optional,
  CF_ACCESS_AUD: optional,
  SESSION_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  // Hanya untuk development di localhost: tanpa Cloudflare Access.
  PANEL_INSECURE_DEV: optional,
  // Peringatan Telegram (opsional). Token saja = boleh (untuk mencari chat ID lewat CLI), belum mengirim.
  TELEGRAM_BOT_TOKEN: optional,
  TELEGRAM_CHAT_ID: optional,
  // Peringatan ke Discord (opsional): URL webhook channel (Server Settings → Integrations → Webhooks).
  DISCORD_WEBHOOK_URL: optional,
  // Heartbeat ke Healthchecks.io (opsional): URL ping, mis. https://hc-ping.com/<uuid>.
  HEALTHCHECKS_PING_URL: optional,
  // Kosong = default (Asia/Jakarta, 08:00). Jam ringkasan harian HH:MM di zona ini, "off" = mati.
  ALERT_TIMEZONE: optional,
  DAILY_SUMMARY_TIME: optional,
});

export type Config = {
  origin: string;
  host: string;
  port: number;
  databasePath: string;
  agentSocket: string;
  /** null = tanpa Cloudflare Access (hanya development di localhost). */
  access: { teamDomain: string; aud: string } | null;
  sessionHours: number;
  /** null = tanpa Telegram; chatId null = token sudah ada, chat belum diatur (belum mengirim). */
  telegram: { token: string; chatId: string | null } | null;
  /** URL webhook Discord (rahasia: berisi token webhook); null = tanpa Discord. */
  discordWebhookUrl: string | null;
  heartbeatUrl: string | null;
  timezone: string;
  /** "HH:MM" atau null (ringkasan harian mati). */
  summaryTime: string | null;
};

export class ConfigError extends Error {}

export function parseConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      `Konfigurasi tidak valid: ${result.error.issues.map((i) => i.path.join(".") || "(env)").join(", ")}`,
    );
  }
  const e = result.data;
  const team = e.CF_ACCESS_TEAM_DOMAIN?.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  let access: Config["access"] = null;
  if (team && e.CF_ACCESS_AUD) {
    const host = team.includes(".") ? team : `${team}.cloudflareaccess.com`;
    if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(host))
      throw new ConfigError("CF_ACCESS_TEAM_DOMAIN tidak valid");
    access = { teamDomain: host.toLowerCase(), aud: e.CF_ACCESS_AUD };
  } else {
    const localhost = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(e.PANEL_ORIGIN);
    if (e.PANEL_INSECURE_DEV !== "true" || !localhost) {
      throw new ConfigError(
        "CF_ACCESS_TEAM_DOMAIN dan CF_ACCESS_AUD wajib diisi (tanpa Cloudflare Access panel tidak mau jalan)",
      );
    }
  }
  if (e.TELEGRAM_BOT_TOKEN && !/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(e.TELEGRAM_BOT_TOKEN))
    throw new ConfigError("TELEGRAM_BOT_TOKEN tidak valid (format dari @BotFather: angka:huruf)");
  if (e.TELEGRAM_CHAT_ID && !/^-?\d{1,20}$/.test(e.TELEGRAM_CHAT_ID))
    throw new ConfigError("TELEGRAM_CHAT_ID harus angka");
  if (e.TELEGRAM_CHAT_ID && !e.TELEGRAM_BOT_TOKEN)
    throw new ConfigError("TELEGRAM_CHAT_ID diisi tanpa TELEGRAM_BOT_TOKEN");
  if (
    e.DISCORD_WEBHOOK_URL &&
    !/^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(
      e.DISCORD_WEBHOOK_URL,
    )
  )
    throw new ConfigError(
      "DISCORD_WEBHOOK_URL harus URL webhook Discord (https://discord.com/api/webhooks/…)",
    );
  if (e.HEALTHCHECKS_PING_URL && !/^https:\/\/[^\s/]+\/\S+$/.test(e.HEALTHCHECKS_PING_URL))
    throw new ConfigError("HEALTHCHECKS_PING_URL harus URL https");
  const timezone = e.ALERT_TIMEZONE ?? "Asia/Jakarta";
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new ConfigError("ALERT_TIMEZONE tidak dikenal (contoh: Asia/Jakarta)");
  }
  const summaryTime = e.DAILY_SUMMARY_TIME ?? "08:00";
  const summaryOff = summaryTime === "off";
  if (!summaryOff && !/^([01]\d|2[0-3]):[0-5]\d$/.test(summaryTime))
    throw new ConfigError('DAILY_SUMMARY_TIME harus HH:MM (mis. 08:00) atau "off"');

  return {
    origin: e.PANEL_ORIGIN,
    host: e.WEB_HOST,
    port: e.WEB_PORT,
    databasePath: e.DATABASE_PATH,
    agentSocket: e.AGENT_SOCKET,
    access,
    sessionHours: e.SESSION_HOURS,
    telegram: e.TELEGRAM_BOT_TOKEN
      ? { token: e.TELEGRAM_BOT_TOKEN, chatId: e.TELEGRAM_CHAT_ID ?? null }
      : null,
    discordWebhookUrl: e.DISCORD_WEBHOOK_URL ?? null,
    heartbeatUrl: e.HEALTHCHECKS_PING_URL ?? null,
    timezone,
    summaryTime: summaryOff ? null : summaryTime,
  };
}
