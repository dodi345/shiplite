import { createHash } from "node:crypto";
import net from "node:net";
import type { Config } from "./config.js";
import { MAIN_SPACE, PANEL_SPACE } from "./store.js";

// Pengiriman keluar: pesan Telegram (Bot API) dan heartbeat ke Healthchecks.io.
// Token bot dan URL ping tidak pernah masuk ke pesan error atau log.

export class NotifyError extends Error {}

type FetchFn = typeof fetch;

/** Node memutus setiap percobaan sambungan setelah 250 ms, terlalu singkat untuk server yang jauh dari tujuannya. */
export const allowSlowConnect = () => net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

/** `fetch` hanya mengatakan "fetch failed"; sebabnya ada di `cause`. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? `${error.message} (${code})` : error.message;
}

/** Penolakan Telegram yang dapat diperbaiki sendiri oleh pengguna. */
const TELEGRAM_HELP: [RegExp, string][] = [
  [
    /chat not found/i,
    "Telegram tidak menemukan chat ID itu. Buka bot Anda di Telegram, tekan Start, lalu periksa chat ID-nya.",
  ],
  [/^unauthorized$/i, "Telegram menolak token bot. Salin ulang token dari @BotFather."],
];

export type Notifier = { send(text: string): Promise<void> };
export type ChannelName = "telegram" | "discord";
export type Channel = {
  name: ChannelName;
  /** Sidik jari tujuannya (bot + chat, atau webhook): berganti = saluran baru yang belum tahu alamat panel. */
  fingerprint: string;
  notifier: Notifier;
};
export type TelegramChat = { id: string; type: string; name: string };

export function hide(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) if (secret) out = out.split(secret).join("<rahasia>");
  return out;
}

export function createTelegram(token: string, fetchFn: FetchFn = fetch, timeoutMs = 15_000) {
  const call = async (method: string, body: Record<string, unknown>): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new NotifyError(`Telegram tidak dapat dihubungi: ${hide(reasonOf(error), [token])}`);
    }
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      description?: string;
      result?: unknown;
    } | null;
    if (!res.ok || !data?.ok) {
      const description = data?.description ?? `HTTP ${res.status}`;
      const help = TELEGRAM_HELP.find(([pattern]) => pattern.test(description))?.[1];
      throw new NotifyError(help ?? `Telegram menolak: ${hide(description, [token])}`);
    }
    return data.result;
  };

  return {
    /** Kirim teks biasa (tanpa format) ke satu chat. */
    async sendTo(chatId: string, text: string): Promise<void> {
      await call("sendMessage", {
        chat_id: chatId,
        text: text.slice(0, 4000),
        link_preview_options: { is_disabled: true },
      });
    },

    /** Chat yang baru-baru ini mengirim pesan ke bot (untuk mencari TELEGRAM_CHAT_ID). */
    async recentChats(): Promise<TelegramChat[]> {
      const result = await call("getUpdates", { limit: 100, timeout: 0 });
      const chats = new Map<string, TelegramChat>();
      for (const update of Array.isArray(result) ? result : []) {
        const message = (update as { message?: unknown; my_chat_member?: unknown }).message;
        const chat = (message as { chat?: Record<string, unknown> } | undefined)?.chat;
        if (!chat || (typeof chat.id !== "number" && typeof chat.id !== "string")) continue;
        const name =
          [chat.title, chat.first_name, chat.last_name]
            .filter((v) => typeof v === "string")
            .join(" ") || (typeof chat.username === "string" ? `@${chat.username}` : "-");
        chats.set(String(chat.id), { id: String(chat.id), type: String(chat.type ?? "?"), name });
      }
      return [...chats.values()];
    },
  };
}

export function createTelegramNotifier(
  token: string,
  chatId: string,
  fetchFn: FetchFn = fetch,
): Notifier {
  const telegram = createTelegram(token, fetchFn);
  return { send: (text) => telegram.sendTo(chatId, text) };
}

/** Teks biasa → aman untuk Discord: karakter markdown di-escape (kecuali di dalam URL). */
export function discordText(text: string): string {
  return text
    .split(/(https?:\/\/[^\s<>[\]]+)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/([\\*_~`|>[\]])/g, "\\$1")))
    .join("")
    .slice(0, 2000);
}

/**
 * Webhook Discord: tanpa mention (@everyone tidak pernah aktif) dan tanpa pratinjau link
 * (flags 4 = SUPPRESS_EMBEDS; link panel ada di balik Cloudflare Access).
 */
export function createDiscordNotifier(
  webhookUrl: string,
  fetchFn: FetchFn = fetch,
  timeoutMs = 15_000,
): Notifier {
  const secrets = [webhookUrl, webhookUrl.split("/").at(-1) ?? ""];
  return {
    async send(text) {
      let res: Response;
      try {
        res = await fetchFn(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            content: discordText(text),
            allowed_mentions: { parse: [] },
            flags: 4,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new NotifyError(`Discord tidak dapat dihubungi: ${hide(reasonOf(error), secrets)}`);
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new NotifyError(
          `Discord menolak: ${hide(data?.message ?? `HTTP ${res.status}`, secrets)}`,
        );
      }
      await res.body?.cancel();
    },
  };
}

const fingerprint = (...parts: string[]) =>
  createHash("sha256").update(parts.join("\n")).digest("hex");

/** Telegram and Discord of the server or of one space. The values are secrets. */
export type ChannelSettings = Pick<Config, "telegram" | "discordWebhookUrl">;

/** Saluran yang siap mengirim menurut pengaturan; token tanpa chat ID belum mengirim. */
export function createChannels(config: ChannelSettings, fetchFn: FetchFn = fetch): Channel[] {
  const channels: Channel[] = [];
  const { telegram, discordWebhookUrl } = config;
  if (telegram !== null && telegram.chatId !== null)
    channels.push({
      name: "telegram",
      fingerprint: fingerprint(telegram.token, telegram.chatId),
      notifier: createTelegramNotifier(telegram.token, telegram.chatId, fetchFn),
    });
  if (discordWebhookUrl !== null)
    channels.push({
      name: "discord",
      fingerprint: fingerprint(discordWebhookUrl),
      notifier: createDiscordNotifier(discordWebhookUrl, fetchFn),
    });
  return channels;
}

/**
 * Where messages for a space go; null and the panel app = the server. The main space uses the server's channels until it
 * has its own. No other space does. `saved` is read each time, so a change needs no restart.
 */
export const createChannelsFor =
  (server: Channel[], saved: (space: string) => ChannelSettings, fetchFn: FetchFn = fetch) =>
  (space: string | null): Channel[] => {
    if (space === null || space === PANEL_SPACE) return server;
    const own = createChannels(saved(space), fetchFn);
    return own.length === 0 && space === MAIN_SPACE ? server : own;
  };

/** Ping Healthchecks.io: kalau ping berhenti datang, Healthchecks.io yang memberi tahu. */
export function createHeartbeat(url: string, fetchFn: FetchFn = fetch, timeoutMs = 10_000) {
  return async (): Promise<void> => {
    let res: Response;
    try {
      res = await fetchFn(url, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
      await res.body?.cancel();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new NotifyError(`heartbeat gagal: ${hide(reason, [url])}`);
    }
    if (!res.ok) throw new NotifyError(`heartbeat ditolak: HTTP ${res.status}`);
  };
}
