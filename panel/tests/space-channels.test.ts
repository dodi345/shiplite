import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentError, type AgentRequest } from "../src/agent.js";
import { codeAt } from "../src/auth/totp.js";
import { type PanelDeps, SESSION_COOKIE } from "../src/http/context.js";
import { createMonitorStore } from "../src/monitor/store.js";
import { openStore } from "../src/store.js";
import { BLOG, makePanel, makeSharedPanel, TOKO } from "./panel.js";

// A space's own Telegram and Discord, what they are told about members, and which alerts the panel shows.

type Shared = ReturnType<typeof makeSharedPanel>;
const TOKEN = `123456:${"x".repeat(35)}`;
const WEBHOOK = "https://discord.com/api/webhooks/123/rahasia-webhook";
const CHAT = "-1001234567890";
const URL = "/api/notifications/space";
const idOf = (panel: Shared, username: string) => panel.store.findUser(username)?.id ?? 0;

function withAlerts(alerts: Partial<PanelDeps["alerts"]> = {}) {
  const sendTest = vi.fn(async (..._args: unknown[]) => {});
  const tell = vi.fn((_spaces: string[], _text: string) => {});
  const runtimeUpdate = vi.fn((_label: string, _apps: Map<string, string[]>) => {});
  const panel = makeSharedPanel({
    alerts: {
      telegram: "off",
      discord: "off",
      heartbeat: false,
      sendTest,
      tell,
      runtimeUpdate,
      lastTickAt: () => null,
      ...alerts,
    },
  });
  const save = (values: unknown, session = panel.budi, by = "budi", space?: string) =>
    panel.send("PUT", URL, { values, code: panel.code(by) }, session, space);
  return { ...panel, sendTest, tell, runtimeUpdate, save };
}

describe("channels of a space", () => {
  it("saving does not restart the panel, and the token is never returned, audited or in an error", async () => {
    const panel = withAlerts();
    expect((await panel.send("GET", URL, {}, panel.budi)).body).toEqual({
      telegram: "off",
      chatId: null,
      discord: "off",
      usesServer: false,
    });
    const values = {
      TELEGRAM_BOT_TOKEN: ` ${TOKEN} `,
      TELEGRAM_CHAT_ID: CHAT,
      DISCORD_WEBHOOK_URL: WEBHOOK,
    };
    const saved = await panel.save(values);
    expect(saved).toEqual({
      status: 200,
      body: { telegram: "on", chatId: "…890", discord: "on", usesServer: false },
    });
    expect(panel.ops()).toEqual([]);
    expect(panel.store.channelsOf(TOKO)).toEqual({
      telegram: { token: TOKEN, chatId: CHAT },
      discordWebhookUrl: WEBHOOK,
    });
    expect(panel.store.channelsOf(BLOG)).toEqual({ telegram: null, discordWebhookUrl: null });
    expect(panel.audits()[0]).toMatchObject({
      action: "notifications",
      ok: true,
      space: TOKO,
      detail: "TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, DISCORD_WEBHOOK_URL",
    });
    const pages = await Promise.all(
      [URL, "/api/alerts", "/api/connections", "/api/audit"].map((page) =>
        panel.send("GET", page, {}, panel.budi),
      ),
    );
    const bad = await panel.save({ TELEGRAM_BOT_TOKEN: `${TOKEN}!` });
    expect(bad.status).toBe(400);
    const seen = JSON.stringify([saved, pages, bad, panel.audits()]);
    for (const secret of [TOKEN, "rahasia-webhook", CHAT]) expect(seen).not.toContain(secret);
    expect(pages[1]?.body).toMatchObject({ telegram: "on", discord: "on" });
    expect(pages[2]?.body).toMatchObject({ telegram: { state: "ok" }, discord: { state: "ok" } });

    // Only what is sent changes; empty = removed.
    expect((await panel.save({ TELEGRAM_CHAT_ID: "" })).body).toMatchObject({
      telegram: "no-chat",
      chatId: null,
      discord: "on",
    });
    await panel.save({ TELEGRAM_BOT_TOKEN: "", DISCORD_WEBHOOK_URL: "" });
    expect(panel.store.db.prepare("SELECT * FROM space_channels").all()).toEqual([]);
  });

  it("only the three values, with the rules of the server's channels, and with a 2FA code", async () => {
    const panel = withAlerts();
    for (const values of [
      {},
      { HEALTHCHECKS_PING_URL: "https://127.0.0.1/x" },
      { DAILY_SUMMARY_TIME: "off" },
      { DISCORD_WEBHOOK_URL: "http://discord.com/api/webhooks/1/x" },
      { DISCORD_WEBHOOK_URL: "https://127.0.0.1/api/webhooks/1/x" },
      { DISCORD_WEBHOOK_URL: "https://discord.com@10.0.0.1/api/webhooks/1/x" },
      { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x/../../../y" },
      { TELEGRAM_BOT_TOKEN: "123456:x/../../y" },
      { TELEGRAM_CHAT_ID: "7" },
      { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "@kanal" },
    ]) {
      expect((await panel.save(values)).status).toBe(400);
      const test = { channel: "discord", values };
      expect((await panel.send("POST", `${URL}/test`, test, panel.budi)).status).toBe(400);
    }
    expect(panel.sendTest).not.toHaveBeenCalled();
    const code = panel.wrongCode("budi");
    const body = { values: { DISCORD_WEBHOOK_URL: WEBHOOK }, code };
    expect((await panel.send("PUT", URL, body, panel.budi)).status).toBe(403);
    expect(panel.store.channelsOf(TOKO).discordWebhookUrl).toBeNull();
  });

  it("main shows and uses the server's channels until it has its own", async () => {
    const panel = withAlerts({ telegram: "on" });
    const read = async () => [
      (await panel.send("GET", URL)).body,
      (await panel.send("GET", "/api/alerts")).body,
    ];
    expect(await read()).toMatchObject([
      { telegram: "off", discord: "off", usesServer: true },
      { telegram: "on", discord: "off" },
    ]);
    await panel.save({ DISCORD_WEBHOOK_URL: WEBHOOK }, panel.token, "admin");
    expect(await read()).toMatchObject([
      { telegram: "off", discord: "on", usesServer: false },
      { telegram: "off", discord: "on" },
    ]);
  });

  it("the channels of a space that is removed are deleted; the database is for its owner only", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shiplite-channels-"));
    const file = path.join(dir, "panel.db");
    const store = openStore(file);
    const space = { id: TOKO, name: "Toko Budi", frozen: false };
    const main = { id: "main", name: "Utama", frozen: false };
    store.syncSpaces([main, space]);
    store.saveChannels(TOKO, { telegram: null, discordWebhookUrl: WEBHOOK });
    for (const suffix of ["", "-wal", "-shm"])
      expect(statSync(`${file}${suffix}`).mode & 0o077).toBe(0);
    const metrics = createMonitorStore(store.db, store.everShared);
    const own = ["tunnel-announced:telegram", "tunnel-announced-to:telegram", "frozen-at"];
    const gone = [`${TOKO}:connection-steps`, ...own.map((key) => `${key}:${TOKO}`)];
    // An app may have the ID of a space as its name.
    const kept = [`deploy-seen:${TOKO}`, "connection-steps", "tunnel-announced:telegram"];
    for (const key of [...gone, ...kept]) metrics.setValue(key, "1");
    store.syncSpaces([main]);
    expect(store.channelsOf(TOKO)).toEqual({ telegram: null, discordWebhookUrl: null });
    expect([...gone, ...kept].filter((key) => metrics.getValue(key) !== null)).toEqual(kept);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("test message of a space", () => {
  const test = (panel: ReturnType<typeof withAlerts>, body: object, session = panel.budi) =>
    panel.send("POST", `${URL}/test`, body, session);

  it("goes to the saved values together with those sent, and names the space", async () => {
    const panel = withAlerts({ telegram: "on" });
    expect(await test(panel, { channel: "telegram" })).toMatchObject({ status: 400 });
    await panel.save({ TELEGRAM_BOT_TOKEN: TOKEN });
    const values = { TELEGRAM_CHAT_ID: "7" };
    expect((await test(panel, { channel: "telegram", values })).status).toBe(200);
    expect(panel.sendTest).toHaveBeenLastCalledWith(
      "budi",
      "telegram",
      expect.objectContaining({ telegram: { token: TOKEN, chatId: "7" } }),
      "Toko Budi",
    );
    expect(panel.audits("telegram-test")[0]).toMatchObject({ ok: true, space: TOKO });
    expect(panel.store.channelsOf(TOKO).telegram?.chatId).toBeNull();
    panel.sendTest.mockRejectedValueOnce(new Error("Discord menolak: HTTP 404"));
    const refused = await test(panel, {
      channel: "discord",
      values: { DISCORD_WEBHOOK_URL: WEBHOOK },
    });
    expect(refused).toEqual({ status: 424, body: { error: "Discord menolak: HTTP 404" } });
  });

  it("the result is kept for the saved values only, and until they change", async () => {
    const panel = withAlerts();
    const row = async () =>
      ((await panel.send("GET", "/api/connections", {}, panel.budi)).body.discord as object) ?? {};
    const values = { DISCORD_WEBHOOK_URL: WEBHOOK };
    await panel.save(values);
    await test(panel, { channel: "discord", values });
    expect(await row()).toMatchObject({ lastTest: null });
    await test(panel, { channel: "discord" });
    expect(await row()).toMatchObject({ lastTest: { ok: true } });
    panel.sendTest.mockRejectedValueOnce(new Error("ditolak"));
    await test(panel, { channel: "discord" });
    expect(await row()).toMatchObject({ lastTest: { ok: false } });
    await panel.save({ DISCORD_WEBHOOK_URL: `${WEBHOOK}2` });
    expect(await row()).toMatchObject({ lastTest: null });
  });

  it("main's own channel and the server's have separate results", async () => {
    const panel = withAlerts({ discord: "on" });
    const lastTest = async () =>
      ((await panel.send("GET", "/api/connections")).body.discord as { lastTest: unknown })
        .lastTest;
    await panel.send("POST", "/api/alerts/test", { channel: "discord" });
    expect(await lastTest()).toMatchObject({ ok: true });
    await panel.save({ DISCORD_WEBHOOK_URL: WEBHOOK }, panel.token, "admin");
    expect(await lastTest()).toBeNull();
    panel.sendTest.mockRejectedValueOnce(new Error("ditolak"));
    await test(panel, { channel: "discord" }, panel.token);
    expect(await lastTest()).toMatchObject({ ok: false });
    await panel.save({ DISCORD_WEBHOOK_URL: "" }, panel.token, "admin");
    expect(await lastTest()).toMatchObject({ ok: true });
  });

  it("the server's channels: ten per minute for both routes together, apart from those of a space", async () => {
    const panel = withAlerts({ discord: "on" });
    const values = { DISCORD_WEBHOOK_URL: WEBHOOK };
    const server = (i: number) =>
      i % 2
        ? panel.send("POST", "/api/alerts/test", { channel: "discord" })
        : panel.send("POST", "/api/notifications/test", { channel: "discord", values });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => server(i)));
    expect(results.filter(({ status }) => status === 200)).toHaveLength(10);
    expect(results.filter(({ status }) => status === 429)).toHaveLength(2);
    expect(panel.sendTest).toHaveBeenCalledTimes(10);
    expect((await test(panel, { channel: "discord", values }, panel.token)).status).toBe(200);
    panel.state.now += 60_000;
    expect([(await server(0)).status, (await server(1)).status]).toEqual([200, 200]);
  });

  it.each([
    ["POST", "/test", { channel: "discord" }],
    ["PUT", "", { values: { DISCORD_WEBHOOK_URL: `${WEBHOOK}2` } }],
  ])(
    "not from someone who left the space while the request was read (%s)",
    async (method, path, sent) => {
      const panel = withAlerts();
      await panel.save({ DISCORD_WEBHOOK_URL: WEBHOOK });
      const saved = panel.store.channelsOf(TOKO);
      const bytes = new TextEncoder().encode(JSON.stringify(sent));
      const body = new ReadableStream({
        async start(controller) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          panel.store.removeMembership(idOf(panel, "budi"), TOKO);
          controller.enqueue(bytes);
          controller.close();
        },
      });
      const res = await panel.app.request(`${URL}${path}`, {
        method,
        headers: {
          origin: "http://localhost:4600",
          "content-type": "application/json",
          "content-length": String(bytes.length),
          cookie: `${SESSION_COOKIE}=${panel.budi}`,
        },
        body,
        duplex: "half",
      } as RequestInit);
      expect(res.status).toBe(404);
      expect(panel.sendTest).not.toHaveBeenCalled();
      expect(panel.store.channelsOf(TOKO)).toEqual(saved);
    },
  );

  it("ten per minute and space, whoever of its members sends them", async () => {
    const panel = withAlerts();
    const body = { channel: "discord", values: { DISCORD_WEBHOOK_URL: WEBHOOK } };
    const inToko = (session: string) =>
      panel.send("POST", `${URL}/test`, body, session, TOKO).then(({ status }) => status);
    const results = await Promise.all(
      Array.from({ length: 11 }, (_, i) => inToko(i % 2 ? panel.budi : panel.rina)),
    );
    expect(results.filter((status) => status === 200)).toHaveLength(10);
    expect(results.filter((status) => status === 429)).toHaveLength(1);
    expect((await test(panel, body, panel.siti)).status).toBe(200);
    panel.state.now += 60_000;
    expect(await inToko(panel.budi)).toBe(200);
  });
});

describe("what a space is told about its members", () => {
  const add = (panel: ReturnType<typeof withAlerts>, body: Record<string, unknown>) =>
    panel.send("POST", `/api/spaces/${TOKO}/members`, { ...body, code: panel.code() });

  it("a manager who joins is told to that space, once", async () => {
    const panel = withAlerts();
    expect((await add(panel, { username: "admin" })).status).toBe(200);
    expect(panel.tell.mock.calls).toEqual([
      [
        [TOKO],
        "🔵 admin (pengelola server) menjadi anggota ruang Toko Budi. Ditambahkan oleh admin.",
      ],
    ]);
    await add(panel, { username: "admin" });
    expect(panel.tell).toHaveBeenCalledTimes(1);
  });

  it("a refused request tells nothing", async () => {
    const panel = withAlerts();
    const code = panel.wrongCode();
    const url = `/api/spaces/${TOKO}/members`;
    expect((await panel.send("POST", url, { username: "admin", code })).status).toBe(403);
    expect((await panel.send("POST", "/api/users/2/reset", { code })).status).toBe(403);
    expect(panel.tell).not.toHaveBeenCalled();
  });

  it("a new account is told when it is made, not when its code is", async () => {
    const panel = withAlerts();
    const invited = await add(panel, { username: "tamu", role: "manager" });
    expect(panel.tell).not.toHaveBeenCalled();
    const { code } = invited.body.setup as { code: string };
    const { body } = await panel.send("POST", "/api/setup/check", { code });
    const finished = await panel.send("POST", "/api/setup/finish", {
      code,
      password: "kata-sandi-yang-panjang",
      totp: codeAt(String(body.secret), Math.floor(panel.state.now / 30_000)),
    });
    expect(finished.status).toBe(200);
    expect(panel.tell.mock.calls).toEqual([
      [[TOKO], "🔵 tamu (pengelola server) menjadi anggota ruang Toko Budi. Akun ini baru dibuat."],
    ]);
  });

  it("resetting a member's account is told to all of their spaces, without the code", async () => {
    const panel = withAlerts();
    const url = `/api/users/${idOf(panel, "rina")}/reset`;
    const made = await panel.send("POST", url, { code: panel.code() });
    expect(made.status).toBe(200);
    expect(panel.tell).toHaveBeenCalledTimes(1);
    const [spaces, text] = panel.tell.mock.calls[0] ?? [];
    expect([...(spaces ?? [])].sort()).toEqual([TOKO, BLOG].sort());
    expect(text).toContain("Akun rina diatur ulang oleh admin");
    expect(text).not.toContain(String(made.body.code));
  });
});

describe("runtime update", () => {
  const update = (panel: Shared, action = "update") =>
    panel.send("POST", "/api/runtimes", { action, lang: "node", version: "24" });
  const installed = (apps: string[]) => ({
    installed: [
      { lang: "node", version: "22", full: "22.1.0", latest: null, apps: ["portal"] },
      { lang: "node", version: "24", full: "24.1.0", latest: null, apps },
    ],
    available: [],
  });

  it("tells each space its own active apps, once the job has started", async () => {
    const panel = withAlerts();
    panel.state.answers["runtime-list"] = installed(["panel", "kedai", "warta (sebelumnya)"]);
    expect((await update(panel)).status).toBe(200);
    expect(panel.runtimeUpdate.mock.calls).toEqual([["node 24", new Map([[TOKO, ["kedai"]]])]]);

    // Apps of a frozen space do not run, so they are not restarted.
    panel.runtimeUpdate.mockClear();
    const list = panel.state.answers["space-list"] as (request: AgentRequest) => { id: string }[];
    panel.state.answers["space-list"] = (request: AgentRequest) =>
      list(request).map((space) => ({ ...space, frozen: space.id === TOKO }));
    await update(panel);
    expect(panel.runtimeUpdate).not.toHaveBeenCalled();
    panel.state.answers["space-list"] = list;

    await update(panel, "add");
    panel.state.answers["job-start"] = () => {
      throw new AgentError("sibuk");
    };
    expect((await update(panel)).status).toBe(424);
    expect(panel.runtimeUpdate).not.toHaveBeenCalled();
  });

  it("starts also when the list of apps cannot be read; with one space it is not asked for", async () => {
    const panel = withAlerts();
    panel.state.failures["runtime-list"] = "rusak";
    expect((await update(panel)).status).toBe(200);
    const single = makePanel();
    single.state.answers["job-start"] = panel.jobs[3];
    expect((await update(single as Shared)).status).toBe(200);
    expect(single.ops()).toEqual(["job-start"]);
  });
});

describe("alerts by the space they were opened for", () => {
  it("one opened with an earlier time than when the panel learned the owner is shown to that space only", async () => {
    const panel = withAlerts();
    const { metrics, state } = panel;
    // The round of the monitor began before it asked for the apps.
    metrics.openAlert("cert:baru.example.com", "critical", "sertifikat baru", null, 1, TOKO);
    metrics.recordEvent("crash:kedai", "warning", "kedai berhenti", null, 1, TOKO);
    state.now += 1_000;
    const read = async (session?: string) =>
      JSON.stringify([
        (await panel.send("GET", "/api/alerts", {}, session)).body,
        (await panel.send("GET", "/api/overview", {}, session)).body.openAlerts,
      ]);
    const budi = await read(panel.budi);
    expect(budi.match(/sertifikat baru/g)).toHaveLength(3);
    expect(budi).toContain("kedai berhenti");
    for (const session of [panel.siti, undefined])
      expect(await read(session)).not.toMatch(/sertifikat baru|kedai berhenti/);
  });

  it("unsent messages are counted per space", async () => {
    const panel = withAlerts();
    panel.metrics.enqueue("telegram", "a", panel.state.now, TOKO);
    panel.metrics.enqueue("telegram", "b", panel.state.now, BLOG);
    panel.metrics.enqueue("telegram", "c", panel.state.now);
    const unsent = async (session?: string) =>
      (await panel.send("GET", "/api/alerts", {}, session)).body.unsent;
    expect([await unsent(panel.budi), await unsent()]).toEqual([1, 1]);

    // A member of main: no figure of the server while main uses its channels.
    panel.store.setMembership(idOf(panel, "budi"), "main");
    const inMain = async () =>
      (await panel.send("GET", "/api/alerts", {}, panel.budi, "main")).body.unsent;
    expect(await inMain()).toBeNull();
    await panel.save({ DISCORD_WEBHOOK_URL: WEBHOOK }, panel.token, "admin");
    panel.metrics.enqueue("discord", "d", panel.state.now, "main");
    expect(await inMain()).toBe(1);
  });
});
