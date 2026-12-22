import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, type Connections, type GithubStatus } from "../../web/src/api";
import { connectionWords, testText } from "../../web/src/lib/connection-words";
import { firstSteps } from "../../web/src/lib/first-steps";
import { createGithubReturn, takeFromAddress } from "../../web/src/lib/github-return";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const NONE = { state: "none", problem: null, lastTest: null } as const;
const connections = (extra: object = {}): Connections => ({
  github: { ...NONE, app: null, repos: 0 },
  cloudflare: NONE,
  storage: NONE,
  telegram: NONE,
  discord: NONE,
  healthchecks: NONE,
  access: NONE,
  steps: { closed: false, skipped: [] },
  ...extra,
});
const tested = (ok: boolean) => ({ at: new Date(NOW - 2 * 3_600_000).toISOString(), ok });
const APP = { name: "Shiplite vm", url: "https://github.com/apps/shiplite-vm", owner: "budi" };

// ---- Words in each row -------------------------------------------------------------------------

it("Cloudflare and storage: stored is never called connected without a test that passed", () => {
  for (const kind of ["cloudflare", "storage"] as const) {
    const saved = { state: "ok", problem: null, lastTest: null } as const;
    expect(connectionWords(kind, saved)).toEqual({
      status: "off",
      label: "Tersimpan",
      text: "Belum pernah dites.",
    });
    expect(connectionWords(kind, { ...saved, lastTest: tested(true) })).toEqual({
      status: "ok",
      label: "Terhubung",
      text: "Tes terakhir berhasil 2 jam yang lalu.",
    });
    expect(connectionWords(kind, { ...saved, lastTest: tested(false) })).toEqual({
      status: "bad",
      label: "Tes gagal",
      text: "Tes terakhir gagal 2 jam yang lalu.",
    });
  }
});

it("the reason of a test that just failed is shown, and only for a failed test", () => {
  const failed = { state: "ok", problem: null, lastTest: tested(false) } as const;
  expect(connectionWords("cloudflare", failed, "token ditolak").text).toBe(
    "Tes terakhir gagal 2 jam yang lalu: token ditolak.",
  );
  expect(testText(tested(true), "alasan lama")).toBe("Tes terakhir berhasil 2 jam yang lalu.");
});

it("an account that is not connected tells what it is for and what happens without it", () => {
  for (const kind of ["github", "cloudflare", "storage", "access"] as const) {
    const words = connectionWords(kind, connections()[kind]);
    expect(words).toMatchObject({ status: "off", label: "Belum terhubung" });
    expect(words.text).toMatch(/\. Tanpa /);
  }
});

it("GitHub: its state is asked live, so an old failed test does not hide it", () => {
  const github = (extra: object) =>
    connectionWords("github", {
      state: "ok",
      problem: null,
      lastTest: null,
      app: APP,
      repos: 3,
      ...extra,
    } as Connections["github"]);
  expect(github({})).toMatchObject({ status: "ok", label: "Terhubung" });
  expect(github({}).text).toBe("Akun budi, 3 repositori dapat digunakan.");
  expect(github({ lastTest: tested(false) })).toMatchObject({ status: "ok" });
  expect(github({ lastTest: tested(false) }).text).not.toContain("gagal");
  expect(github({ repos: 0 }).text).toContain("belum ada repositori yang diizinkan");
  expect(github({ state: "not-installed", repos: 0 })).toMatchObject({
    status: "warn",
    label: "Belum selesai",
  });
  expect(github({ state: "broken", problem: "App tidak ditemukan di GitHub" })).toMatchObject({
    status: "bad",
    label: "Bermasalah",
    text: "App tidak ditemukan di GitHub.",
  });
});

// ---- First steps -------------------------------------------------------------------------------

const states = (extra: object = {}) =>
  firstSteps(connections(extra)).map(({ id, state }) => `${id}:${state}`);

it("first steps: the state comes from the server", () => {
  expect(states()).toEqual([
    "github:todo",
    "domain:todo",
    "backup:todo",
    "notifications:todo",
    "app:todo",
  ]);
  const ok = { state: "ok", problem: null, lastTest: null };
  expect(
    states({
      github: { ...ok, app: APP, repos: 1 },
      cloudflare: ok,
      storage: ok,
      discord: ok,
    }),
  ).toEqual(["github:done", "domain:done", "backup:done", "notifications:done", "app:todo"]);
});

it("first steps: an old failed GitHub test no longer counts once GitHub has just answered", () => {
  const github = { state: "ok", problem: null, lastTest: tested(false), app: APP, repos: 1 };
  expect(states({ github })[0]).toBe("github:done");
});

it("first steps: a half finished or broken account is not called done", () => {
  expect(
    states({
      github: { state: "not-installed", problem: null, lastTest: null, app: APP, repos: 0 },
      cloudflare: { state: "broken", problem: "token ditolak", lastTest: null },
      storage: { state: "ok", problem: null, lastTest: tested(false) },
      telegram: { state: "no-chat", problem: null, lastTest: null },
    }),
  ).toEqual([
    "github:attention",
    "domain:attention",
    "backup:attention",
    "notifications:attention",
    "app:todo",
  ]);
});

it("first steps: skipping does not hide a step that is done or broken", () => {
  const steps = { closed: false, skipped: ["github", "domain", "backup"] };
  expect(
    states({
      steps,
      cloudflare: { state: "ok", problem: null, lastTest: null },
      storage: { state: "broken", problem: "x", lastTest: null },
    }),
  ).toEqual([
    "github:skipped",
    "domain:done",
    "backup:attention",
    "notifications:todo",
    "app:todo",
  ]);
});

// ---- Return from GitHub ------------------------------------------------------------------------

const RETURN = { code: "kode-sekali-pakai-github", state: "state-acak-yang-panjang" };

it("code and state are read and then removed from the address, only on the return page", () => {
  const replaced: string[] = [];
  const history = {
    state: null,
    replaceState: (_: unknown, __: string, url: string) => replaced.push(url),
  };
  const search = `?code=${RETURN.code}&state=${RETURN.state}`;
  expect(takeFromAddress({ pathname: "/github/callback", search }, history)).toEqual(RETURN);
  expect(replaced).toEqual(["/github/callback"]);
  expect(takeFromAddress({ pathname: "/domains", search }, history)).toBeNull();
  expect(takeFromAddress({ pathname: "/github/callback", search: "" }, history)).toBeNull();
  expect(replaced).toHaveLength(1);
  // An incomplete pair is still sent: the server refuses it, and the address is cleaned anyway.
  expect(takeFromAddress({ pathname: "/github/callback", search: "?code=abc" }, history)).toEqual({
    code: "abc",
    state: "",
  });
  expect(replaced).toHaveLength(2);
});

const status = (state: GithubStatus["state"]): GithubStatus => ({
  state,
  app: state === "none" ? null : APP,
  repos: 0,
  problem: null,
});
const LOST = new ApiError(0, "Tidak ada jawaban dari panel.", false, true);

/** Every call takes the next answer; an Error is thrown. */
function flow(answers: { finish?: unknown[]; read?: unknown[] }, value: typeof RETURN | null) {
  const calls: string[] = [];
  const next = (name: "finish" | "read") => async () => {
    calls.push(name);
    const answer = answers[name]?.shift();
    if (answer === undefined) throw new Error(`${name} tidak diharapkan`);
    if (answer instanceof Error) throw answer;
    return answer as GithubStatus;
  };
  const back = createGithubReturn({ finish: next("finish"), read: next("read") });
  back.capture(value);
  return { back, calls };
}

it("success: connected, and the code is not sent again", async () => {
  const { back, calls } = flow(
    { finish: [status("not-installed")], read: [status("not-installed")] },
    RETURN,
  );
  // Two mounts of the page (StrictMode) share one request.
  const [first, second] = await Promise.all([back.run(), back.run()]);
  expect(first).toEqual({ at: "connected" });
  expect(second).toEqual(first);
  expect(back.waiting()).toBe(false);
  // Opened again: the real state from the server.
  expect(await back.run()).toEqual({ at: "connected" });
  expect(calls).toEqual(["finish", "read"]);
});

const UNUSED_APP = /App yang baru dibuat/;

it("wrong, expired or incomplete state: start again, and the code is dropped", async () => {
  for (const code of [400, 403, 424]) {
    const { back, calls } = flow(
      { finish: [new ApiError(code, "Alasan dari server")], read: [status("none")] },
      RETURN,
    );
    const step = await back.run();
    expect(step).toMatchObject({
      at: "problem",
      next: "restart",
      text: expect.stringContaining("Alasan dari server."),
    });
    expect(step).toMatchObject({ text: expect.stringMatching(UNUSED_APP) });
    expect(back.waiting()).toBe(false);
    expect(calls).toEqual(["finish", "read"]);
  }
});

it("a refused link while an App is stored leads to the GitHub page, never to deleting that App", async () => {
  for (const state of ["ok", "not-installed", "broken"] as const) {
    const { back, calls } = flow(
      { finish: [new ApiError(403, "Sudah kedaluwarsa")], read: [status(state)] },
      RETURN,
    );
    expect(await back.run()).toEqual({ at: "connected" });
    expect(back.waiting()).toBe(false);
    expect(calls).toEqual(["finish", "read"]);
  }
});

/** The engine already tells which App can be deleted, and where (engine/lib/github-admin.js, storeApp). */
const URL_OF_NEW = "https://github.com/settings/apps/shiplite-baru";
const NOT_STORED = `sambungan ini ditolak karena GitHub App "shiplite-lama" masih terhubung; putuskan dahulu di Sambungan › GitHub; GitHub App "shiplite-baru" sudah dibuat di GitHub dan dapat dihapus di ${URL_OF_NEW}`;

it("an unused App that the engine names is not mentioned twice, and its address stays exact", async () => {
  const source = readFileSync(
    new URL("../../../engine/lib/github-admin.js", import.meta.url),
    "utf8",
  );
  expect(source).toMatch(/sudah dibuat di GitHub dan dapat dihapus di \$\{settingsUrl\(app\)\}`/);
  const { back } = flow(
    { finish: [new ApiError(424, NOT_STORED)], read: [status("none")] },
    RETURN,
  );
  expect(await back.run()).toMatchObject({ next: "restart", text: NOT_STORED });
});

it("a new App refused because another one is connected: the message with its address is kept", async () => {
  for (const state of ["ok", "not-installed", "broken"] as const) {
    const { back } = flow(
      { finish: [new ApiError(424, NOT_STORED)], read: [status(state)] },
      RETURN,
    );
    const step = await back.run();
    expect(step).toMatchObject({ at: "problem", next: "leave", text: NOT_STORED });
    expect(step).not.toMatchObject({ title: "GitHub belum terhubung" });
    expect(back.waiting()).toBe(false);
  }
});

it("refused and the real state cannot be read: the reason stays, no App is mentioned, and only the state is read again", async () => {
  const { back, calls } = flow(
    { finish: [new ApiError(424, "GitHub tidak menjawab")], read: [LOST, status("ok")] },
    RETURN,
  );
  const step = await back.run();
  expect(step).toMatchObject({
    at: "problem",
    next: "retry",
    text: expect.stringContaining("GitHub tidak menjawab."),
  });
  expect(step).not.toMatchObject({ text: expect.stringMatching(/ App /) });
  expect(await back.run()).toEqual({ at: "connected" });
  expect(calls).toEqual(["finish", "read", "read"]);
});

it("429: the code stays in memory, and the next try sends it again", async () => {
  const { back, calls } = flow(
    { finish: [new ApiError(429, "Terlalu banyak percobaan."), status("ok")] },
    RETURN,
  );
  expect(await back.run()).toMatchObject({ at: "problem", next: "retry" });
  expect(back.waiting()).toBe(true);
  expect(await back.run()).toEqual({ at: "connected" });
  expect(calls).toEqual(["finish", "finish"]);
});

it("session ended: the code is dropped, because its state belongs to that session", async () => {
  const { back, calls } = flow(
    { finish: [new ApiError(401, "Anda belum masuk.")], read: [status("none")] },
    RETURN,
  );
  expect(await back.run()).toEqual({ at: "signed-out" });
  expect(back.waiting()).toBe(false);
  expect(await back.run()).toMatchObject({ next: "restart" });
  expect(calls).toEqual(["finish", "read"]);

  // The session had already ended when the page was opened.
  const early = flow({}, RETURN).back;
  expect(early.drop()).toBe(true);
  expect(early.waiting()).toBe(false);
  expect(early.drop()).toBe(false);
});

it("lost answer: the real state is checked before anything is said", async () => {
  const landed = flow({ finish: [LOST], read: [status("not-installed")] }, RETURN);
  expect(await landed.back.run()).toEqual({ at: "connected" });
  expect(landed.back.waiting()).toBe(false);

  // Not visible yet: can be tried again. A `state` that was already used is not a refusal: check again.
  const late = flow(
    {
      finish: [LOST, new ApiError(403, "Sudah selesai")],
      read: [status("none"), status("ok")],
    },
    RETURN,
  );
  expect(await late.back.run()).toMatchObject({ at: "problem", next: "retry" });
  expect(late.back.waiting()).toBe(true);
  expect(await late.back.run()).toEqual({ at: "connected" });
  expect(late.calls).toEqual(["finish", "read", "finish", "read"]);

  const never = flow(
    { finish: [LOST, new ApiError(403, "Sudah selesai")], read: [LOST, status("none")] },
    RETURN,
  );
  expect(await never.back.run()).toMatchObject({ next: "retry" });
  // The first request may still arrive and connect that App.
  const step = await never.back.run();
  expect(step).toMatchObject({ next: "restart" });
  expect(step).not.toMatchObject({ text: expect.stringMatching(UNUSED_APP) });
});

it("opened without a code: continue from the state on the server", async () => {
  expect(await flow({ read: [status("ok")] }, null).back.run()).toEqual({ at: "connected" });
  expect(await flow({ read: [status("none")] }, null).back.run()).toMatchObject({
    at: "problem",
    next: "restart",
  });
  expect(await flow({ read: [LOST] }, null).back.run()).toMatchObject({ next: "retry" });
});
