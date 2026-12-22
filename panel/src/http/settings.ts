import type { ServerResponse } from "node:http";
import { finished } from "node:stream";
import { z } from "zod";
import { USERNAME_RE } from "../auth/setup-code.js";
import { ConfigError, NOTIFICATION_KEYS, withNotifications } from "../config.js";
import {
  BAD_USERNAME,
  codeOf,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  REFUSED,
  readBody,
  reservedNameProblem,
  type Tools,
} from "./context.js";
import { createLastSave } from "./last-save.js";

// Pengaturan: pengguna panel dan saluran notifikasi.

const NO_USER = "Pengguna tidak ditemukan.";
const valuesSchema = z.partialRecord(
  z.enum(NOTIFICATION_KEYS),
  z
    .string()
    .trim()
    .max(2048)
    .refine((value) => !/[\r\n\0]/.test(value)),
);
const testSchema = z.object({ channel: z.enum(["telegram", "discord"]), values: valuesSchema });
const saveSchema = z.object({ values: valuesSchema });

/** Jalankan setelah jawaban selesai dikirim (atau koneksinya putus). */
function afterResponse(c: PanelContext, run: () => void): void {
  const { outgoing } = (c.env ?? {}) as { outgoing?: ServerResponse };
  if (outgoing) finished(outgoing, () => run());
  else setImmediate(run);
}

export function mountSettings(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { store, startedAt } = deps;
  const { audit, changeEnv, refuseCode, connectionTests } = tools;
  const lastSave = createLastSave(deps);

  app.get("/api/users", (c) => c.json(store.listUsers()));

  // Dari pemeriksaan pengguna sampai perubahan tidak ada `await`, jadi dua permintaan bersamaan tidak dapat
  // menghapus dua pengguna terakhir sekaligus.
  const findUser = (id: string) => store.listUsers().find((user) => String(user.id) === id);

  app.post("/api/users", async (c) => {
    const body = await readBody(c);
    const username = (body as { username?: unknown } | null)?.username;
    if (typeof username !== "string" || !USERNAME_RE.test(username))
      return c.json({ error: BAD_USERNAME }, 400);
    if (store.findUser(username)) return c.json({ error: `Pengguna ${username} sudah ada.` }, 409);
    const denied = refuseCode(c, "user-add", username, codeOf(body));
    if (denied) return denied;
    const created = store.createSetupCode("add", username, "panel");
    audit(c, "user-add", username, true);
    return c.json(created);
  });

  app.post("/api/users/:id/reset", async (c) => {
    const body = await readBody(c);
    const user = findUser(c.req.param("id"));
    if (!user) return c.json({ error: NO_USER }, 404);
    const denied = refuseCode(c, "user-reset", user.username, codeOf(body));
    if (denied) return denied;
    const created = store.createSetupCode("reset", user.username, "panel");
    audit(c, "user-reset", user.username, true);
    return c.json(created);
  });

  app.delete("/api/users/:id", async (c) => {
    const body = await readBody(c);
    const user = findUser(c.req.param("id"));
    if (!user) return c.json({ error: NO_USER }, 404);
    if (store.countUsers() <= 1)
      return c.json({ error: "Pengguna terakhir tidak dapat dihapus." }, 409);
    if (user.id === c.get("user").id)
      return c.json({ error: "Anda tidak dapat menghapus akun Anda sendiri." }, 409);
    const denied = refuseCode(c, "user-remove", user.username, codeOf(body));
    if (denied) return denied;
    store.deleteUser(user.id);
    audit(c, "user-remove", user.username, true);
    return c.json({ ok: true });
  });

  app.get("/api/notifications", (c) => {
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

  app.post("/api/notifications/test", async (c) => {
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
    if (!ready)
      return c.json(
        {
          error:
            channel === "telegram"
              ? "Isi token bot dan chat ID Telegram."
              : "Isi URL webhook Discord.",
        },
        400,
      );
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

  /** Simpan ke .env panel. Agent memulai ulang panel, jadi biasanya proses ini berhenti sebelum jawabannya tiba. */
  const save = async (c: PanelContext, values: Record<string, string>) => {
    let problem: string | null = null;
    try {
      const restart = await changeEnv(c, { op: "env-set-many", name: "panel", values });
      if (!restart.ok) problem = restart.error ?? "Panel gagal dimulai ulang.";
    } catch (error) {
      problem = error instanceof Error ? error.message : "gagal";
    }
    lastSave.finish(problem);
    if (problem !== null) audit(c, "notifications", null, false, problem);
  };

  app.put("/api/notifications", async (c) => {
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
      connectionTests.clear("telegram");
    if ("DISCORD_WEBHOOK_URL" in values) connectionTests.clear("discord");
    afterResponse(c, () => void save(c, values));
    return c.json({ startedAt }, 202);
  });
}
