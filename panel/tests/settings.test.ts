import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { SESSION_COOKIE } from "../src/http/context.js";
import type { Store } from "../src/store.js";
import { makePanel, type Panel, STARTED_AT } from "./panel.js";

const TOKEN = `123456:${"x".repeat(35)}`;
const WEBHOOK = "https://discord.com/api/webhooks/123/token-webhook";

describe("pengguna", () => {
  it("daftar, tambah, dan atur ulang (juga diri sendiri) menghasilkan kode penyiapan", async () => {
    const panel = makePanel();
    const added = await panel.send("POST", "/api/users", { username: "budi", code: panel.code() });
    expect(added.status).toBe(200);
    expect(added.body).toEqual({
      code: expect.stringMatching(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/),
      expiresAt: new Date(panel.state.now + 3_600_000).toISOString(),
    });
    expect(panel.store.findSetupCode(String(added.body.code))).toMatchObject({
      purpose: "add",
      username: "budi",
    });
    const reset = await panel.send("POST", "/api/users/1/reset", { code: panel.code() });
    expect(panel.store.findSetupCode(String(reset.body.code))).toMatchObject({
      purpose: "reset",
      username: "admin",
    });
    expect((await panel.send("GET", "/api/users")).body).toEqual([
      { id: 1, username: "admin", createdAt: expect.any(String) },
    ]);
    expect(panel.audits()).toMatchObject([
      { action: "user-reset", target: "admin", ok: true },
      { action: "user-add", target: "budi", ok: true },
    ]);
    const audit = JSON.stringify(panel.audits());
    for (const { body } of [added, reset]) expect(audit).not.toContain(String(body.code));
  });

  it("nama yang sudah ada 409 dan pengguna yang tidak ada 404, tanpa menghabiskan kode", async () => {
    const panel = makePanel();
    const code = panel.code();
    expect(await panel.send("POST", "/api/users", { username: "ADMIN", code })).toEqual({
      status: 409,
      body: { error: "Pengguna ADMIN sudah ada." },
    });
    for (const [method, path] of [
      ["POST", "/api/users/9/reset"],
      ["DELETE", "/api/users/9"],
      ["DELETE", "/api/users/x"],
    ] as const)
      expect((await panel.send(method, path, { code })).status).toBe(404);
    expect((await panel.send("POST", "/api/users/1/reset", { code })).status).toBe(200);
  });

  it("pengguna terakhir dan diri sendiri tidak dapat dihapus", async () => {
    const panel = makePanel();
    const code = panel.code();
    expect(await panel.send("DELETE", "/api/users/1", { code })).toEqual({
      status: 409,
      body: { error: "Pengguna terakhir tidak dapat dihapus." },
    });
    panel.addUser("wati");
    expect(await panel.send("DELETE", "/api/users/1", { code })).toEqual({
      status: 409,
      body: { error: "Anda tidak dapat menghapus akun Anda sendiri." },
    });
    expect(panel.store.countUsers()).toBe(2);
  });

  it("menghapus pengguna mengeluarkan sesinya dan menghapus kodenya serta semua kode yang dibuat dari panel", async () => {
    const panel = makePanel();
    panel.addUser("wati");
    const wati = panel.signIn("wati");
    const own = panel.store.createSetupCode("reset", "WATI").code;
    const terminal = panel.store.createSetupCode("add", "budi").code;
    // Kode yang dibuat admin yang akan dihapus, untuk nama lain dan untuk admin lain.
    const made = [];
    for (const [path, body] of [
      ["/api/users", { username: "titipan" }],
      ["/api/users/1/reset", {}],
    ] as const) {
      const res = await panel.send("POST", path, { ...body, code: panel.code("wati") }, wati);
      expect(res.status).toBe(200);
      made.push(String(res.body.code));
    }
    const res = await panel.send("DELETE", "/api/users/2", { code: panel.code() });
    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect((await panel.send("GET", "/api/users", undefined, wati)).status).toBe(401);
    for (const code of [own, ...made]) expect(panel.store.findSetupCode(code)).toBeNull();
    expect(panel.store.findSetupCode(terminal)).not.toBeNull();
    expect(panel.audits()[0]).toMatchObject({ action: "user-remove", target: "wati", ok: true });
  });

  it("dua pengguna yang saling menghapus bersamaan: tepat satu tersisa", async () => {
    const panel = makePanel();
    panel.addUser("wati");
    const wati = panel.signIn("wati");
    const code = panel.code();
    const watiCode = panel.code("wati");
    const results = await Promise.all([
      panel.send("DELETE", "/api/users/2", { code }),
      panel.send("DELETE", "/api/users/1", { code: watiCode }, wati),
    ]);
    expect(results.filter((res) => res.status === 200)).toHaveLength(1);
    expect(panel.store.countUsers()).toBe(1);
  });
});

describe("notifikasi", () => {
  it("GET: status saluran dan waktu mulai proses, tanpa token atau webhook", async () => {
    const panel = makePanel({
      config: parseConfig({ TELEGRAM_BOT_TOKEN: TOKEN, DISCORD_WEBHOOK_URL: WEBHOOK }),
    });
    expect((await panel.send("GET", "/api/notifications")).body).toEqual({
      telegram: "off",
      discord: "off",
      heartbeat: false,
      startedAt: STARTED_AT,
      lastSave: null,
      summaryTime: "08:00",
      timezone: "Asia/Jakarta",
    });
    const custom = makePanel({
      config: parseConfig({ DAILY_SUMMARY_TIME: "off", ALERT_TIMEZONE: "Asia/Singapore" }),
    });
    expect((await custom.send("GET", "/api/notifications")).body).toMatchObject({
      summaryTime: null,
      timezone: "Asia/Singapore",
    });
  });

  it("PUT menjawab 202 dengan waktu mulai proses; nilai dirapikan, dan audit sudah ada saat agent dipanggil", async () => {
    const panel = makePanel();
    let auditDuring: unknown;
    panel.state.answers["env-set-many"] = () => {
      auditDuring = panel.audits();
      return { saved: [], restart: { ok: true } };
    };
    const values = { TELEGRAM_BOT_TOKEN: ` ${TOKEN} `, TELEGRAM_CHAT_ID: "-100123" };
    const res = await panel.send("PUT", "/api/notifications", { values, code: panel.code() });
    expect(res).toEqual({ status: 202, body: { startedAt: STARTED_AT } });
    await vi.waitFor(() => expect(panel.state.calls).toHaveLength(1));
    expect(panel.state.calls).toEqual([
      {
        op: "env-set-many",
        name: "panel",
        values: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-100123" },
        spaces: ["panel"],
        actor: "admin",
      },
    ]);
    expect(auditDuring).toMatchObject([
      { action: "notifications", ok: true, detail: "TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID" },
    ]);
  });

  it("server sungguhan: 202 utuh sampai di peramban walau agent langsung mematikan panel", async () => {
    let killPanel = () => {};
    const panel = makePanel({
      agent: {
        call: async <T>() => {
          killPanel();
          return { saved: [], restart: { ok: true } } as T;
        },
      },
    });
    const server = serve({ fetch: panel.app.fetch, hostname: "127.0.0.1", port: 0 }) as Server;
    await once(server, "listening");
    const killed = new Promise<void>((resolve) => {
      killPanel = () => {
        server.closeAllConnections();
        server.close();
        resolve();
      };
    });
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/notifications`, {
      method: "PUT",
      headers: {
        origin: "http://localhost:4600",
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${panel.token}`,
      },
      body: JSON.stringify({ values: { ALERT_TIMEZONE: "Asia/Makassar" }, code: panel.code() }),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ startedAt: STARTED_AT });
    await killed;
  });

  it("nilai tidak sah → 400 tanpa memanggil agent dan tanpa nilai di pesan; diperiksa bersama nilai yang tersimpan", async () => {
    const panel = makePanel({
      config: parseConfig({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "5" }),
    });
    const code = panel.code();
    for (const values of [
      {},
      { NODE_OPTIONS: "--require=/tmp/x" },
      { PANEL_DOORS_FILE: "/tmp/x", ALERT_TIMEZONE: "Asia/Jakarta" },
      { TELEGRAM_BOT_TOKEN: "token-ngawur" },
      { TELEGRAM_BOT_TOKEN: "" }, // chat ID yang tersimpan membuat panel tidak dapat menyala
      { TELEGRAM_CHAT_ID: "abc" },
      { DISCORD_WEBHOOK_URL: "https://jahat.example.com/api/webhooks/1/token-ngawur" },
      { HEALTHCHECKS_PING_URL: "http://hc.example.com/token-ngawur" },
      { HEALTHCHECKS_PING_URL: "https://hc.example.com/a\0b" },
      { ALERT_TIMEZONE: "Bulan/Selatan" },
      { DAILY_SUMMARY_TIME: 8 },
    ]) {
      const res = await panel.send("PUT", "/api/notifications", { values, code });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("token-ngawur");
    }
    // Chat ID saja boleh: token yang tersimpan tetap dipakai. "" menghapus.
    expect(
      (await panel.send("PUT", "/api/notifications", { values: { TELEGRAM_CHAT_ID: "" }, code }))
        .status,
    ).toBe(202);
    await vi.waitFor(() => expect(panel.state.calls).toHaveLength(1));
    expect(panel.state.calls[0]).toMatchObject({ values: { TELEGRAM_CHAT_ID: "" } });
  });

  it("kegagalan setelah 202 dicatat di audit", async () => {
    const panel = makePanel();
    const save = async () => {
      const values = { ALERT_TIMEZONE: "Asia/Jayapura" };
      await panel.send("PUT", "/api/notifications", { values, code: panel.code() });
    };
    panel.state.failures["env-set-many"] = "app sedang di-deploy; coba lagi nanti";
    await save();
    await vi.waitFor(() => expect(panel.audits()).toHaveLength(2));
    expect(panel.audits()[0]).toMatchObject({
      action: "notifications",
      ok: false,
      detail: "app sedang di-deploy; coba lagi nanti",
    });
    panel.state.failures = {};
    panel.state.answers["env-set-many"] = {
      saved: [],
      restart: { ok: false, reverted: true, error: "panel tidak sehat" },
    };
    await save();
    await vi.waitFor(() => expect(panel.audits()).toHaveLength(4));
    expect(panel.audits()[0]).toMatchObject({ ok: false });
    expect(panel.audits()[0]?.detail).toContain("panel tidak sehat");
  });

  it("tes: memakai nilai yang dikirim, tanpa kode; hanya alamat Telegram dan Discord", async () => {
    const sendTest = vi.fn(async (..._args: unknown[]) => {});
    const panel = makePanel({
      alerts: {
        telegram: "off",
        discord: "off",
        heartbeat: false,
        sendTest,
        lastTickAt: () => null,
      },
    });
    const test = (channel: unknown, values: unknown) =>
      panel.send("POST", "/api/notifications/test", { channel, values });
    expect(await test("discord", { DISCORD_WEBHOOK_URL: WEBHOOK })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(sendTest).toHaveBeenLastCalledWith(
      "admin",
      "discord",
      expect.objectContaining({ discordWebhookUrl: WEBHOOK, telegram: null }),
    );
    await test("telegram", { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "7" });
    expect(sendTest).toHaveBeenLastCalledWith(
      "admin",
      "telegram",
      expect.objectContaining({ telegram: { token: TOKEN, chatId: "7" } }),
    );
    expect(panel.audits()).toMatchObject([
      { action: "telegram-test", ok: true },
      { action: "discord-test", ok: true },
    ]);

    sendTest.mockClear();
    for (const [channel, values] of [
      ["discord", { DISCORD_WEBHOOK_URL: "https://jahat.example.com/api/webhooks/1/x" }],
      [
        "discord",
        { DISCORD_WEBHOOK_URL: "https://discord.com.jahat.example.com/api/webhooks/1/x" },
      ],
      [
        "discord",
        { DISCORD_WEBHOOK_URL: "https://discord.com@jahat.example.com/api/webhooks/1/x" },
      ],
      ["discord", {}],
      ["telegram", { TELEGRAM_BOT_TOKEN: TOKEN }],
      ["telegram", { TELEGRAM_BOT_TOKEN: "../x", TELEGRAM_CHAT_ID: "7" }],
      ["slack", {}],
    ] as const)
      expect((await test(channel, values)).status).toBe(400);
    expect(sendTest).not.toHaveBeenCalled();

    sendTest.mockRejectedValueOnce(new Error("Discord menolak: HTTP 404"));
    expect(await test("discord", { DISCORD_WEBHOOK_URL: WEBHOOK })).toEqual({
      status: 424,
      body: { error: "Discord menolak: HTTP 404" },
    });
    expect(panel.audits()[0]).toMatchObject({ action: "discord-test", ok: false });
  });
});

describe("hasil penyimpanan notifikasi (lastSave)", () => {
  const REVERTED = "Panel tidak dapat dijalankan dengan nilai baru. Nilai lama telah dikembalikan.";
  const lastSave = async (panel: Panel) =>
    (await panel.send("GET", "/api/notifications")).body.lastSave;
  const put = (panel: Panel, values: Record<string, string>, code = panel.code()) =>
    panel.send("PUT", "/api/notifications", { values, code });
  /** Agent yang belum menjawab sampai `answer` dipanggil. */
  const slowAgent = (panel: Panel) => {
    let answer: (value: unknown) => void = () => {};
    const waiting = new Promise((resolve) => {
      answer = resolve;
    });
    panel.state.answers["env-set-many"] = () => waiting;
    return (restart: unknown) => answer({ saved: [], restart });
  };
  /** Panel yang disimpan lalu mati sebelum agent menjawab; mengembalikan waktu simpannya. */
  const saveAndDie = async (values: Record<string, string>, env: Record<string, string> = {}) => {
    const panel = makePanel({ config: parseConfig(env) });
    slowAgent(panel);
    expect((await put(panel, values)).status).toBe(202);
    return {
      store: panel.store,
      at: panel.state.now,
      iso: new Date(panel.state.now).toISOString(),
    };
  };
  const restarted = (
    saved: { store: Store; at: number },
    env: Record<string, string>,
    after = 5000,
  ) => makePanel({ store: saved.store, config: parseConfig(env), now: () => saved.at + after });

  it("pending sampai agent menjawab, lalu applied; PUT kedua selama pending 409 tanpa menghabiskan kode", async () => {
    const panel = makePanel();
    const answer = slowAgent(panel);
    const values = { ALERT_TIMEZONE: "Asia/Jakarta" }; // sama dengan yang berjalan
    await put(panel, values);
    const at = new Date(panel.state.now).toISOString();
    await vi.waitFor(() => expect(panel.state.calls).toHaveLength(1));
    expect(await lastSave(panel)).toEqual({ at, state: "pending", error: null });

    const code = panel.code();
    expect(await put(panel, values, code)).toEqual({
      status: 409,
      body: { error: "Penyimpanan sebelumnya masih berjalan. Tunggu sampai selesai." },
    });
    expect(panel.state.calls).toHaveLength(1);
    answer({ ok: true });
    await vi.waitFor(async () =>
      expect(await lastSave(panel)).toEqual({ at, state: "applied", error: null }),
    );
    expect((await put(panel, values, code)).status).toBe(202);
  });

  it("agent menolak saat panel tetap hidup: failed dengan pesannya, tanpa nilai yang dikirim di jawaban, audit, dan database", async () => {
    const panel = makePanel();
    const values = { DISCORD_WEBHOOK_URL: WEBHOOK };
    panel.state.failures["env-set-many"] = `app sedang di-deploy (${WEBHOOK}, token-webhook)`;
    await put(panel, values);
    await vi.waitFor(async () =>
      expect(await lastSave(panel)).toMatchObject({
        state: "failed",
        error: expect.stringMatching(/^app sedang di-deploy/),
      }),
    );
    panel.state.failures = {};
    panel.state.answers["env-set-many"] = {
      saved: [],
      restart: { ok: false, reverted: true, error: `panel tidak sehat: ${WEBHOOK}` },
    };
    const dump = () =>
      JSON.stringify([
        panel.store.db.prepare("SELECT * FROM kv").all(),
        panel.store.db.prepare("SELECT * FROM audit").all(),
      ]);
    expect(dump()).not.toContain("token-webhook");
    await put(panel, values);
    await vi.waitFor(async () =>
      expect(await lastSave(panel)).toMatchObject({
        state: "failed",
        error: "panel tidak sehat: <rahasia>",
      }),
    );
    expect(dump()).not.toContain("token-webhook");
    expect(panel.store.db.prepare("SELECT * FROM kv").all()).toHaveLength(1);
    // Kegagalan yang sudah dicatat proses ini tidak dicatat lagi saat panel menyala.
    const before = panel.audits().length;
    expect(restarted({ store: panel.store, at: panel.state.now }, {}).audits()).toHaveLength(
      before,
    );
  });

  it("setelah dimulai ulang: nilai yang berjalan sama → applied, berbeda → failed", async () => {
    const values = { TELEGRAM_BOT_TOKEN: ` ${TOKEN} `, TELEGRAM_CHAT_ID: "7" };
    const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "7" };
    const first = await saveAndDie(values);
    expect(await lastSave(restarted(first, { ...env, ALERT_TIMEZONE: "Asia/Jayapura" }))).toEqual({
      at: first.iso,
      state: "applied",
      error: null,
    });
    const second = await saveAndDie(values);
    expect(await lastSave(restarted(second, { ...env, TELEGRAM_CHAT_ID: "8" }))).toEqual({
      at: second.iso,
      state: "failed",
      error: REVERTED,
    });
  });

  it("menghapus pengaturan dan kembali ke bawaan dikenali sebagai applied", async () => {
    const env = { DISCORD_WEBHOOK_URL: WEBHOOK, DAILY_SUMMARY_TIME: "off" };
    const values = { DISCORD_WEBHOOK_URL: "", DAILY_SUMMARY_TIME: "" };
    const saved = await saveAndDie(values, env);
    expect(await lastSave(restarted(saved, {}))).toMatchObject({ state: "applied" });
    const reverted = await saveAndDie(values, env);
    expect(await lastSave(restarted(reverted, env))).toMatchObject({ state: "failed" });
  });

  it("panel sempat hidup dengan nilai baru lalu dikembalikan engine: applied menjadi failed; perubahan lama sesudahnya tidak", async () => {
    const values = { ALERT_TIMEZONE: "Asia/Makassar" };
    const saved = await saveAndDie(values);
    expect(await lastSave(restarted(saved, values))).toMatchObject({ state: "applied" });
    expect(await lastSave(restarted(saved, {}, 60_000))).toMatchObject({
      state: "failed",
      error: REVERTED,
    });

    // Kegagalan yang baru diketahui saat panel menyala dicatat sekali, atas nama yang menyimpan.
    const again = restarted(saved, {}, 90_000);
    expect(again.audits("notifications").filter((entry) => !entry.ok)).toMatchObject([
      { username: "admin", detail: REVERTED },
    ]);

    // Pemilik mengubah .env dari terminal keesokan harinya: hasil simpanan lama tetap.
    const kept = await saveAndDie(values);
    await lastSave(restarted(kept, values));
    expect(await lastSave(restarted(kept, {}, 86_400_000))).toMatchObject({ state: "applied" });
    // Yang masih pending diselesaikan kapan pun panel hidup lagi.
    const late = await saveAndDie(values);
    expect(await lastSave(restarted(late, {}, 86_400_000))).toMatchObject({ state: "failed" });
  });
});
