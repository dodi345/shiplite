import { type Agent, AgentError, type AgentRequest } from "../src/agent.js";
import { codeAt, generateSecret } from "../src/auth/totp.js";
import { parseConfig } from "../src/config.js";
import { CLOSED_DOORS } from "../src/doors.js";
import { createApp } from "../src/http/app.js";
import { type PanelDeps, SESSION_COOKIE } from "../src/http/context.js";
import { createMonitorStore } from "../src/monitor/store.js";
import { openStore } from "../src/store.js";

// Panel dengan agent palsu, dipakai tes rute. Permintaan masuk lewat pintu lokal (terowongan SSH).

const ORIGIN = "http://localhost:4600";
export const STARTED_AT = "2026-12-22T00:00:00.000Z";

export type Answer = { status: number; body: Record<string, unknown> };

export function makePanel(overrides: Partial<PanelDeps> = {}) {
  const state = {
    now: 1_795_600_000_000,
    calls: [] as AgentRequest[],
    /** Jawaban agent per operasi: nilai, atau fungsi dari permintaannya. */
    answers: {} as Record<string, unknown>,
    failures: {} as Record<string, string>,
  };
  // Store yang sama di dua panel = panel yang dimulai ulang.
  const store = overrides.store ?? openStore(":memory:", () => new Date(state.now));
  const secrets: Record<string, string> = {};
  const addUser = (username: string) => {
    secrets[username] = generateSecret();
    store.upsertUser(username, "hash", secrets[username]);
  };
  addUser("admin");

  const agent: Agent = {
    async call<T>(request: AgentRequest): Promise<T> {
      state.calls.push(request);
      const failure = state.failures[request.op];
      if (failure) throw new AgentError(failure);
      const answer = state.answers[request.op];
      return (typeof answer === "function" ? await answer(request) : (answer ?? {})) as T;
    },
  };
  const app = createApp({
    config: parseConfig({}),
    store,
    agent,
    doors: () => CLOSED_DOORS,
    tunnel: {
      read: async () => ({ host: null, ready: false }),
      hostFor: async () => null,
      cached: () => null,
    },
    accessVerifier: () => async () => ({ email: "admin@example.com" }),
    resolve4: async () => [],
    readStats: () => {
      throw new Error("tidak dipakai");
    },
    checkHealth: async () => ({ status: 200, ms: 1 }),
    metrics: createMonitorStore(store.db),
    alerts: {
      telegram: "off",
      discord: "off",
      heartbeat: false,
      sendTest: async () => {},
      lastTickAt: () => null,
    },
    startedAt: STARTED_AT,
    now: () => state.now,
    webRoot: null,
    log: () => {},
    ...overrides,
  });

  const signIn = (username = "admin") =>
    store.createSession(store.findUser(username)?.id ?? 0, 12).token;
  const token = signIn();

  return {
    app,
    state,
    store,
    token,
    addUser,
    signIn,
    /** Kode 2FA yang belum pernah dipakai (jam maju satu langkah TOTP). */
    code(username = "admin") {
      state.now += 30_000;
      return codeAt(secrets[username] ?? "", Math.floor(state.now / 30_000));
    },
    wrongCode(username = "admin") {
      const near = [-1, 0, 1, 2].map((offset) =>
        codeAt(secrets[username] ?? "", Math.floor(state.now / 30_000) + offset),
      );
      return ["000000", "111111", "222222", "333333", "444444"].find(
        (c) => !near.includes(c),
      ) as string;
    },
    async send(method: string, path: string, body?: unknown, session = token): Promise<Answer> {
      const res = await app.request(path, {
        method,
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session}`,
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    ops: () => state.calls.map((call) => call.op),
    /** Audit terbaru dulu. */
    audits: (action?: string) =>
      store.listAudit(500).filter((entry) => action === undefined || entry.action === action),
  };
}

export type Panel = ReturnType<typeof makePanel>;

export const jobView = (extra: Record<string, unknown> = {}) => ({
  id: "20261222100000-abc123",
  type: "app-remove",
  target: "tools",
  actor: "admin",
  startedAt: STARTED_AT,
  finishedAt: null,
  status: "running",
  error: null,
  ...extra,
});
