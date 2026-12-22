import type { NotificationKey, NotificationValues } from "../api";

// Rules for the values of a notification channel, checked before the test message and before saving. The formats are the
// same as in config.ts on the server.

type Rule = { key: NotificationKey; rule: RegExp; problem: string };

const RULES = {
  discord: [
    {
      key: "DISCORD_WEBHOOK_URL",
      rule: /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/,
      problem: "Isi URL webhook dari Discord, diawali https://discord.com/api/webhooks/.",
    },
  ],
  telegram: [
    {
      key: "TELEGRAM_BOT_TOKEN",
      rule: /^\d{5,}:[A-Za-z0-9_-]{30,}$/,
      problem: "Token bot terdiri dari angka, titik dua, lalu huruf dan angka.",
    },
    {
      key: "TELEGRAM_CHAT_ID",
      rule: /^-?\d{1,20}$/,
      problem: "Chat ID hanya terdiri dari angka. ID grup diawali tanda minus.",
    },
  ],
  heartbeat: [
    {
      key: "HEALTHCHECKS_PING_URL",
      rule: /^https:\/\/[^\s/]+\/\S+$/,
      problem: "Isi alamat lengkap yang diawali https://.",
    },
  ],
} satisfies Record<string, Rule[]>;

/** The first value that cannot be right; null = ready to be tested or saved. */
export function valuesProblem(
  what: keyof typeof RULES,
  values: NotificationValues,
): { key: NotificationKey; text: string } | null {
  const wrong = RULES[what].find(({ key, rule }) => !rule.test(values[key] ?? ""));
  if (wrong) return { key: wrong.key, text: wrong.problem };
  // The number before ":" is the bot's own ID, and a bot cannot write to itself.
  if (what === "telegram" && values.TELEGRAM_BOT_TOKEN?.split(":")[0] === values.TELEGRAM_CHAT_ID)
    return {
      key: "TELEGRAM_CHAT_ID",
      text: "Angka ini adalah ID bot, bukan ID akun Anda. Kirim pesan ke @userinfobot untuk melihat ID akun Anda.",
    };
  return null;
}
