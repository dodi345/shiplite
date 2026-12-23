import { z } from "zod";
import {
  AgentError,
  backupDisconnectSchema,
  connectionTestSchema,
  dnsDisconnectSchema,
  githubDisconnectSchema,
  githubStatusSchema,
} from "../agent.js";
import { MAIN_SPACE } from "../store.js";
import {
  codeOf,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  parseAnswer,
  readBody,
  type Tools,
} from "./context.js";
import { createTestLimiter, TOO_MANY_TESTS } from "./limits.js";
import { route } from "./scopes.js";
import { activeChannels, usesServer } from "./settings.js";

// Sambungan page: state of every outside account, connection test, disconnect and first steps. Credentials exist only in
// the engine. Notification channels are tested and saved through their own routes (settings.ts, app.ts); here only their
// state.

const NO_KIND = "Jenis sambungan tidak dikenal.";

/** The part of `dns-status` and `backup-status` that is read here. */
export const configuredSchema = z.object({ configured: z.boolean() });

/** Connections that can be tested and disconnected here. */
const DISCONNECT = {
  github: { op: "github-disconnect", schema: githubDisconnectSchema, detail: null },
  cloudflare: {
    op: "dns-disconnect",
    schema: dnsDisconnectSchema,
    detail: "domain otomatis menjadi manual",
  },
  storage: {
    op: "backup-disconnect",
    schema: backupDisconnectSchema,
    detail: "cadangan yang tersimpan tidak dihapus",
  },
} as const;
type Kind = keyof typeof DISCONNECT;
const kindOf = (value: string): Kind | null =>
  Object.hasOwn(DISCONNECT, value) ? (value as Kind) : null;

/** First steps on the Aplikasi page that can be skipped; the first app is not one of them. */
const STEPS = ["github", "domain", "backup", "notifications"] as const;
const STEPS_KEY = "first-steps";
const stepsSchema = z.object({ closed: z.boolean(), skipped: z.array(z.enum(STEPS)) });
const stepsChangeSchema = stepsSchema
  .partial()
  .refine(({ closed, skipped }) => closed !== undefined || skipped !== undefined);

type State = "none" | "not-installed" | "no-chat" | "ok" | "broken";

export function mountConnections(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { act, agentCall, refuseCode, connections, connectionTests, ownChannelTests } = tools;
  const limiter = createTestLimiter(deps.now);

  const readSteps = (c: PanelContext): z.infer<typeof stepsSchema> => {
    // A newer version may have stored steps this one does not know: after a rollback that must not break the page.
    try {
      return stepsSchema.parse(
        JSON.parse(deps.metrics.getValue(tools.spaceKey(c, STEPS_KEY)) ?? ""),
      );
    } catch {
      return { closed: false, skipped: [] };
    }
  };

  const githubStatus = async (c: PanelContext) =>
    parseAnswer(githubStatusSchema, await connections.read(c, "github-status"));

  /** "ok" = the credentials are stored and the agent does not refuse; the test result is in `lastTest`. */
  const configured = async (c: PanelContext, op: "dns-status" | "backup-status") => {
    const answer = parseAnswer(configuredSchema, await connections.read(c, op));
    return { state: answer.configured ? ("ok" as const) : ("none" as const), problem: null };
  };

  route(app, "space", "GET", "/api/connections", async (c) => {
    const answers = await Promise.allSettled([
      githubStatus(c),
      configured(c, "dns-status"),
      configured(c, "backup-status"),
    ]);
    const failed = answers.filter((answer) => answer.status === "rejected");
    // All failed = the agent is the problem, not the connections.
    const unexpected = failed.find(({ reason }) => !(reason instanceof AgentError));
    if (unexpected) throw unexpected.reason;
    if (failed.length === answers.length) throw failed[0]?.reason;

    /** A revoked token makes the agent refuse; the other connections are still shown. */
    const settled = <T>(answer: PromiseSettledResult<T>) =>
      answer.status === "fulfilled"
        ? answer.value
        : { state: "broken" as const, problem: (answer.reason as AgentError).message };
    const row = <T extends { state: State; problem: string | null }>(
      name: string,
      value: T,
      tests = connectionTests,
    ) => ({ ...value, lastTest: value.state === "none" ? null : tests.read(c, name) });

    const [github, dns, backup] = answers;
    // Healthchecks.io and Access are of the server.
    const server = c.get("space") === MAIN_SPACE && tools.isManager(c);
    const { telegram, discord } = activeChannels(deps, c.get("space"));
    const channelTests = usesServer(deps, c.get("space")) ? connectionTests : ownChannelTests;
    const heartbeat = server && deps.alerts.heartbeat;
    const heartbeatError = deps.metrics.getValue("heartbeat-error") || null;
    const simple = (state: State, problem: string | null = null) => ({ state, problem });
    return c.json({
      github: row("github", { app: null, repos: 0, ...settled(github) }),
      cloudflare: row("cloudflare", settled(dns)),
      storage: row("storage", settled(backup)),
      telegram: row(
        "telegram",
        simple(telegram === "on" ? "ok" : telegram === "off" ? "none" : "no-chat"),
        channelTests,
      ),
      discord: row("discord", simple(discord === "on" ? "ok" : "none"), channelTests),
      healthchecks: row(
        "healthchecks",
        !heartbeat
          ? simple("none")
          : simple(heartbeatError === null ? "ok" : "broken", heartbeatError),
      ),
      access: row("access", simple(server && c.get("doors").access !== null ? "ok" : "none")),
      steps: readSteps(c),
    });
  });

  // Only how the first steps are shown: no 2FA code and no audit record.
  route(app, "space", "PUT", "/api/connections/steps", async (c) => {
    const parsed = stepsChangeSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Isi langkah awal tidak valid." }, 400);
    const { closed, skipped } = { ...readSteps(c), ...parsed.data };
    const next = { closed, skipped: STEPS.filter((step) => skipped.includes(step)) };
    deps.metrics.setValue(tools.spaceKey(c, STEPS_KEY), JSON.stringify(next));
    return c.json(next);
  });

  /** GitHub has no test operation: its state is always asked from GitHub directly. */
  const testGithub = async (c: PanelContext) => {
    connections.drop();
    const { state, problem } = await githubStatus(c);
    if (state === "ok") return { ok: true, problem: null };
    const reason = {
      none: "GitHub belum dihubungkan.",
      "not-installed": "GitHub App belum dipasang di akun GitHub Anda.",
      broken: "GitHub tidak dapat digunakan.",
    }[state];
    return { ok: false, problem: problem ?? reason };
  };

  route(app, "space", "POST", "/api/connections/:kind/test", async (c) => {
    const kind = kindOf(c.req.param("kind") ?? "");
    if (kind === null) return c.json({ error: NO_KIND }, 404);
    // No `await` between the check and the count; every test counts, successful or not.
    const key = String(c.get("user").id);
    if (limiter.blocked(key)) return c.json({ error: TOO_MANY_TESTS }, 429);
    limiter.fail(key);
    const result =
      kind === "github"
        ? await testGithub(c)
        : parseAnswer(
            connectionTestSchema,
            await agentCall(c, { op: kind === "cloudflare" ? "dns-test" : "backup-test" }),
          );
    return c.json({ ...result, at: connectionTests.record(c, kind, result.ok) });
  });

  route(app, "space", "DELETE", "/api/connections/:kind", async (c) => {
    const body = await readBody(c);
    const kind = kindOf(c.req.param("kind") ?? "");
    if (kind === null) return c.json({ error: NO_KIND }, 404);
    const { op, schema, detail } = DISCONNECT[kind];
    const denied = refuseCode(c, op, null, codeOf(body));
    if (denied) return denied;
    const answer = await act(c, { action: op, target: null, detail }, { op }).finally(
      connections.drop,
    );
    connectionTests.clear(c, kind);
    return c.json(parseAnswer<object>(schema, answer));
  });
}
