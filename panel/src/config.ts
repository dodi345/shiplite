import { z } from "zod";

// Satu-satunya tempat membaca process.env. Pesan error hanya menyebut nama variabel.

const optional = z
  .string()
  .trim()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

const schema = z.object({
  WEB_HOST: z.string().trim().default("127.0.0.1"),
  WEB_PORT: z.coerce.number().int().min(1).max(65535).default(4600),
  DATABASE_PATH: z.string().trim().min(1).default("data/panel.db"),
  // SQL files for an import; the engine reads them there (shared/uploads of the panel app).
  UPLOADS_PATH: z.string().trim().min(1).default("uploads"),
  AGENT_SOCKET: z.string().trim().min(1).default("/run/shiplite/admin.sock"),
  // Status pintu masuk, ditulis engine (sudo shiplite panel-*). Hilang/rusak = semua pintu tertutup
  // (terowongan SSH tetap bisa masuk).
  PANEL_DOORS_FILE: z.string().trim().min(1).default("data/doors.json"),
  // Hanya development: origin dev server Vite yang boleh memanggil API lewat pintu lokal.
  PANEL_DEV_ORIGIN: optional,
  SESSION_HOURS: z.coerce.number().int().min(1).max(72).default(12),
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
  host: string;
  port: number;
  databasePath: string;
  uploadsPath: string;
  agentSocket: string;
  doorsFile: string;
  /** Origin dev server (http://localhost:<port>); null = tidak ada. */
  devOrigin: string | null;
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
  if (e.PANEL_DEV_ORIGIN && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(e.PANEL_DEV_ORIGIN))
    throw new ConfigError(
      "PANEL_DEV_ORIGIN harus http://localhost:<port> atau http://127.0.0.1:<port>",
    );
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
    throw new ConfigError('DAILY_SUMMARY_TIME harus HH:MM (misalnya 08:00) atau "off"');

  return {
    host: e.WEB_HOST,
    port: e.WEB_PORT,
    databasePath: e.DATABASE_PATH,
    uploadsPath: e.UPLOADS_PATH,
    agentSocket: e.AGENT_SOCKET,
    doorsFile: e.PANEL_DOORS_FILE,
    devOrigin: e.PANEL_DEV_ORIGIN ?? null,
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

/** Pengaturan notifikasi yang boleh diubah dari panel; daftarnya sama dengan PANEL_ENV_KEYS di engine. */
export const NOTIFICATION_KEYS = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "DISCORD_WEBHOOK_URL",
  "HEALTHCHECKS_PING_URL",
  "ALERT_TIMEZONE",
  "DAILY_SUMMARY_TIME",
] as const;
export type NotificationValues = Partial<Record<(typeof NOTIFICATION_KEYS)[number], string>>;
export type NotificationConfig = Pick<
  Config,
  "telegram" | "discordWebhookUrl" | "heartbeatUrl" | "timezone" | "summaryTime"
>;

/** Pengaturan notifikasi kembali ke bentuk variabelnya; "" = tidak diisi. */
export const notificationValues = (config: NotificationConfig): NotificationValues => ({
  TELEGRAM_BOT_TOKEN: config.telegram?.token ?? "",
  TELEGRAM_CHAT_ID: config.telegram?.chatId ?? "",
  DISCORD_WEBHOOK_URL: config.discordWebhookUrl ?? "",
  HEALTHCHECKS_PING_URL: config.heartbeatUrl ?? "",
  ALERT_TIMEZONE: config.timezone,
  DAILY_SUMMARY_TIME: config.summaryTime ?? "off",
});

/**
 * Pengaturan notifikasi `saved` (null = kosong) setelah diganti `values`; "" = dihapus. Aturannya sama dengan saat
 * panel menyala, jadi nilai yang lolos di sini tidak menghentikan panel. Melempar ConfigError.
 */
export function withNotifications(
  saved: NotificationConfig | null,
  values: NotificationValues,
): NotificationConfig {
  return parseConfig({ ...(saved ? notificationValues(saved) : {}), ...values });
}
