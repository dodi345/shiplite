import type { ServerResponse } from "node:http";
import { finished } from "node:stream";
import { z } from "zod";
import { USERNAME_RE } from "../auth/setup-code.js";
import {
  ConfigError,
  NOTIFICATION_KEYS,
  type NotificationValues,
  withNotifications,
} from "../config.js";
import { accountResetText } from "../monitor/messages.js";
import { type ChannelSettings, createChannels } from "../notify.js";
import { type Grant, MAIN_SPACE, OWNER, PANEL_SPACE } from "../store.js";
import {
  BAD_USERNAME,
  codeOf,
  NO_SPACE,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  REFUSED,
  readBody,
  reservedNameProblem,
  type Tools,
} from "./context.js";
import { createLastSave } from "./last-save.js";
import { route } from "./scopes.js";

// Pengaturan: pengguna panel dan saluran notifikasi.

const NO_USER = "Pengguna tidak ditemukan.";
const valueSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => !/[\r\n\0]/.test(value));
const valuesSchema = z.partialRecord(z.enum(NOTIFICATION_KEYS), valueSchema);
/** What a space may set: its own Telegram and Discord, so no address of its choice that the panel would call. */
const spaceValuesSchema = z.partialRecord(
  z.enum(["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "DISCORD_WEBHOOK_URL"]),
  valueSchema,
);
const testSchema = z.object({ channel: z.enum(["telegram", "discord"]), values: valuesSchema });
const spaceTestSchema = z.object({
  channel: z.enum(["telegram", "discord"]),
  values: spaceValuesSchema.default({}),
});
const INCOMPLETE = {
  telegram: "Isi token bot dan chat ID Telegram.",
  discord: "Isi URL webhook Discord.",
};
const grantSchema = z.object({ role: z.enum(["manager", "member"]), space: z.string() });
const saveSchema = z.object({ values: valuesSchema });

const channelStates = ({ telegram, discordWebhookUrl }: ChannelSettings) =>
  ({
    telegram: telegram === null ? "off" : telegram.chatId === null ? "no-chat" : "on",
    discord: discordWebhookUrl === null ? "off" : "on",
  }) as const;

/** The main space uses the server's channels until its own can send (createChannelsFor in notify.ts). */
export const usesServer = ({ store }: PanelDeps, space: string) =>
  space === MAIN_SPACE && createChannels(store.channelsOf(space)).length === 0;

/** State of the channels that messages for this space go to. */
export function activeChannels(deps: PanelDeps, space: string) {
  if (!usesServer(deps, space)) return channelStates(deps.store.channelsOf(space));
  return { telegram: deps.alerts.telegram, discord: deps.alerts.discord };
}

/** Jalankan setelah jawaban selesai dikirim (atau koneksinya putus). */
function afterResponse(c: PanelContext, run: () => void): void {
  const { outgoing } = (c.env ?? {}) as { outgoing?: ServerResponse };
  if (outgoing) finished(outgoing, () => run());
  else setImmediate(run);
}

const listFormat = new Intl.ListFormat("id", { type: "conjunction" });

export function mountSettings(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { store, startedAt } = deps;
  const { audit, changeEnv, refuseCode, connectionTests, ownChannelTests } = tools;
  const lastSave = createLastSave(deps);

  route(app, "manager", "GET", "/api/users", (c) => c.json(store.listUsers()));

  // Dari pemeriksaan pengguna sampai perubahan tidak ada `await`, jadi dua permintaan bersamaan tidak dapat
  // menghapus dua pengguna terakhir sekaligus.
  const findUser = (id = "") => store.listUsers().find((user) => String(user.id) === id);

  /**
   * Names of the spaces that would be left without anyone; what happens to such a space is chosen on its page. Not the
   * main space: there is nothing to choose for it.
   */
  const lastMemberOf = (id: number): string[] => {
    const alone = store
      .membershipsOf(id)
      .filter((space) => space !== MAIN_SPACE && store.membersOf(space).length === 1);
    return store
      .listSpaces()
      .filter((space) => alone.includes(space.id))
      .map(({ name }) => name)
      .sort((a, b) => a.localeCompare(b, "id"));
  };

  /** Also recorded in the activity of every space this user is in; without a space, for managers only. */
  const auditUser = (c: PanelContext, action: string, username: string, spaces: string[]) => {
    for (const space of spaces.length === 0 ? [null] : spaces)
      audit(c, action, username, true, null, undefined, space);
  };

  /** Role and space of a new account. A server with one space needs neither: as before, the account is a manager. */
  const readGrant = async (c: PanelContext, body: unknown): Promise<Grant | Response> => {
    const { role, space } = (body ?? {}) as { role?: unknown; space?: unknown };
    if (role === undefined && space === undefined && store.listSpaces().length === 1) return OWNER;
    const parsed = grantSchema.safeParse({ role, space });
    if (!parsed.success) return c.json({ error: "Pilih peran dan ruang pengguna ini." }, 400);
    const known = () => store.listSpaces().some(({ id }) => id === parsed.data.space);
    if (!known()) await tools.readSpaces(c);
    return known() ? parsed.data : c.json({ error: NO_SPACE }, 404);
  };

  route(app, "manager", "POST", "/api/users", async (c) => {
    const body = await readBody(c);
    const username = (body as { username?: unknown } | null)?.username;
    if (typeof username !== "string" || !USERNAME_RE.test(username))
      return c.json({ error: BAD_USERNAME }, 400);
    if (store.findUser(username)) return c.json({ error: `Pengguna ${username} sudah ada.` }, 409);
    const grant = await readGrant(c, body);
    if (grant instanceof Response) return grant;
    const denied = refuseCode(c, "user-add", username, codeOf(body));
    if (denied) return denied;
    const created = store.createSetupCode("add", username, "panel", grant);
    auditUser(c, "user-add", username, [grant.space]);
    return c.json(created);
  });

  route(app, "manager", "POST", "/api/users/:id/reset", async (c) => {
    const body = await readBody(c);
    const user = findUser(c.req.param("id"));
    if (!user) return c.json({ error: NO_USER }, 404);
    const denied = refuseCode(c, "user-reset", user.username, codeOf(body));
    if (denied) return denied;
    const created = store.createSetupCode("reset", user.username, "panel");
    const spaces = store.membershipsOf(user.id);
    auditUser(c, "user-reset", user.username, spaces);
    deps.alerts.tell?.(spaces, accountResetText(user.username, c.get("username")));
    return c.json(created);
  });

  route(app, "manager", "DELETE", "/api/users/:id", async (c) => {
    const body = await readBody(c);
    const user = findUser(c.req.param("id"));
    if (!user) return c.json({ error: NO_USER }, 404);
    if (store.countUsers() <= 1)
      return c.json({ error: "Pengguna terakhir tidak dapat dihapus." }, 409);
    if (user.id === c.get("user").id)
      return c.json({ error: "Anda tidak dapat menghapus akun Anda sendiri." }, 409);
    if (store.accessOf(user.id)?.role === "manager" && store.countManagers() <= 1)
      return c.json({ error: "Pengelola terakhir tidak dapat dihapus." }, 409);
    const alone = lastMemberOf(user.id);
    if (alone.length > 0)
      return c.json(
        {
          error: `${user.username} adalah anggota terakhir ruang ${listFormat.format(alone)}. Keluarkan ${user.username} dari halaman ruangnya lebih dahulu.`,
        },
        409,
      );
    const denied = refuseCode(c, "user-remove", user.username, codeOf(body));
    if (denied) return denied;
    const spaces = store.membershipsOf(user.id);
    store.deleteUser(user.id);
    auditUser(c, "user-remove", user.username, spaces);
    return c.json({ ok: true });
  });

  route(app, "manager", "GET", "/api/notifications", (c) => {
    const { telegram, discord, heartbeat } = deps.alerts;
    const { summaryTime, timezone } = deps.config;
    return c.json({
      telegram,
      discord,
      heartbeat,
      startedAt,
      lastSave: lastSave.view(),
      summaryTime,
      timezone,
    });
  });

  route(app, "manager", "POST", "/api/notifications/test", async (c) => {
    const body = await readBody(c);
    const reserved = reservedNameProblem((body as { values?: unknown } | null)?.values);
    if (reserved !== null) return c.json({ error: reserved }, 400);
    const parsed = testSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Isi pengaturan saluran dengan benar." }, 400);
    const { channel, values } = parsed.data;
    let unsaved: ReturnType<typeof withNotifications>;
    try {
      // Aturan config.ts hanya menerima webhook di domain Discord; Telegram selalu ke api.telegram.org.
      unsaved = withNotifications(null, values);
    } catch (error) {
      if (error instanceof ConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
    const ready = channel === "telegram" ? unsaved.telegram?.chatId : unsaved.discordWebhookUrl;
    if (!ready) return c.json({ error: INCOMPLETE[channel] }, 400);
    const tooMany = tools.refuseChannelTest(c, null);
    if (tooMany) return tooMany;
    try {
      await deps.alerts.sendTest(c.get("username"), channel, unsaved);
    } catch (error) {
      const message = error instanceof Error ? error.message : "gagal";
      audit(c, `${channel}-test`, null, false, message);
      return c.json({ error: message }, REFUSED);
    }
    audit(c, `${channel}-test`, null, true);
    return c.json({ ok: true });
  });

  // ---- Channels of a space: in the panel's database, so without a restart ------------------

  const NO_VALUES = "Isi pengaturan notifikasi dengan benar.";

  /** Whether they are set, never the values. */
  const spaceView = (space: string) => {
    const own = store.channelsOf(space);
    const chatId = own.telegram?.chatId ?? null;
    return {
      ...channelStates(own),
      chatId: chatId === null ? null : `…${chatId.length > 6 ? chatId.slice(-3) : ""}`,
      usesServer: usesServer(deps, space),
    };
  };

  /** What is saved for this space with `values` instead; a refusal, by the rules of the server's channels, as text. */
  const withSaved = (space: string, values: NotificationValues): ChannelSettings | string => {
    const { telegram, discordWebhookUrl } = store.channelsOf(space);
    try {
      return withNotifications(null, {
        TELEGRAM_BOT_TOKEN: telegram?.token ?? "",
        TELEGRAM_CHAT_ID: telegram?.chatId ?? "",
        DISCORD_WEBHOOK_URL: discordWebhookUrl ?? "",
        ...values,
      });
    } catch (error) {
      if (error instanceof ConfigError) return error.message;
      throw error;
    }
  };

  route(app, "space", "GET", "/api/notifications/space", (c) => c.json(spaceView(c.get("space"))));

  route(app, "space", "PUT", "/api/notifications/space", async (c) => {
    const body = await readBody(c);
    const reserved = reservedNameProblem((body as { values?: unknown } | null)?.values);
    if (reserved !== null) return c.json({ error: reserved }, 400);
    const parsed = z.object({ values: spaceValuesSchema }).safeParse(body);
    if (!parsed.success || Object.keys(parsed.data.values).length === 0)
      return c.json({ error: NO_VALUES }, 400);
    const { values } = parsed.data;
    const space = c.get("space");
    // From here on there is no `await`: two requests at the same time do not undo each other's values.
    const settings = withSaved(space, values);
    if (typeof settings === "string") return c.json({ error: settings }, 400);
    const denied = refuseCode(c, "notifications", null, codeOf(body));
    if (denied) return denied;
    store.saveChannels(space, settings);
    audit(c, "notifications", null, true, Object.keys(values).join(", "));
    if ("TELEGRAM_BOT_TOKEN" in values || "TELEGRAM_CHAT_ID" in values)
      ownChannelTests.clear(c, "telegram");
    if ("DISCORD_WEBHOOK_URL" in values) ownChannelTests.clear(c, "discord");
    return c.json(spaceView(space));
  });

  /** `values`: not saved yet; the saved ones fill in what is missing. */
  route(app, "space", "POST", "/api/notifications/space/test", async (c) => {
    const body = await readBody(c);
    const reserved = reservedNameProblem((body as { values?: unknown } | null)?.values);
    if (reserved !== null) return c.json({ error: reserved }, 400);
    const parsed = spaceTestSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Isi pengaturan saluran dengan benar." }, 400);
    const { channel, values } = parsed.data;
    const space = c.get("space");
    // The membership may have been lost while the body was read.
    tools.reach(c);
    const settings = withSaved(space, values);
    if (typeof settings === "string") return c.json({ error: settings }, 400);
    if (channelStates(settings)[channel] !== "on")
      return c.json({ error: INCOMPLETE[channel] }, 400);
    const tooMany = tools.refuseChannelTest(c, space);
    if (tooMany) return tooMany;
    const name = store.listSpaces().length > 1 ? store.spaceName(space) : null;
    const saved = Object.keys(values).length === 0;
    try {
      await deps.alerts.sendTest(c.get("username"), channel, settings, name);
    } catch (error) {
      const message = error instanceof Error ? error.message : "gagal";
      if (saved) ownChannelTests.record(c, channel, false);
      audit(c, `${channel}-test`, null, false, message);
      return c.json({ error: message }, REFUSED);
    }
    if (saved) ownChannelTests.record(c, channel, true);
    audit(c, `${channel}-test`, null, true);
    return c.json({ ok: true });
  });

  /** Simpan ke .env panel. Agent memulai ulang panel, jadi biasanya proses ini berhenti sebelum jawabannya tiba. */
  const save = async (c: PanelContext, values: Record<string, string>) => {
    let problem: string | null = null;
    try {
      const restart = await changeEnv(c, { op: "env-set-many", name: "panel", values }, [
        PANEL_SPACE,
      ]);
      if (!restart.ok) problem = restart.error ?? "Panel gagal dimulai ulang.";
    } catch (error) {
      problem = error instanceof Error ? error.message : "gagal";
    }
    lastSave.finish(problem);
    if (problem !== null) audit(c, "notifications", null, false, problem);
  };

  route(app, "manager", "PUT", "/api/notifications", async (c) => {
    const body = await readBody(c);
    const reserved = reservedNameProblem((body as { values?: unknown } | null)?.values);
    if (reserved !== null) return c.json({ error: reserved }, 400);
    const parsed = saveSchema.safeParse(body);
    if (!parsed.success || Object.keys(parsed.data.values).length === 0)
      return c.json({ error: "Isi pengaturan notifikasi dengan benar." }, 400);
    const values = parsed.data.values as Record<string, string>;
    try {
      // Bersama nilai yang tersimpan: gabungan yang tidak sah membuat panel tidak dapat menyala.
      withNotifications(deps.config, values);
    } catch (error) {
      if (error instanceof ConfigError) return c.json({ error: error.message }, 400);
      throw error;
    }
    // Dari sini sampai `start` tidak ada `await`: dua permintaan bersamaan tidak dapat sama-sama lolos.
    if (lastSave.pending())
      return c.json(
        { error: "Penyimpanan sebelumnya masih berjalan. Tunggu sampai selesai." },
        409,
      );
    const denied = refuseCode(c, "notifications", null, codeOf(body));
    if (denied) return denied;
    lastSave.start(values, c.get("username"));
    audit(c, "notifications", null, true, Object.keys(values).join(", "));
    if ("TELEGRAM_BOT_TOKEN" in values || "TELEGRAM_CHAT_ID" in values)
      connectionTests.clear(c, "telegram");
    if ("DISCORD_WEBHOOK_URL" in values) connectionTests.clear(c, "discord");
    afterResponse(c, () => void save(c, values));
    return c.json({ startedAt }, 202);
  });
}
