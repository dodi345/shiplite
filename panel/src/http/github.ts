import { randomBytes } from "node:crypto";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import {
  githubInspectionSchema,
  githubProgressSchema,
  githubReposSchema,
  githubStartSchema,
  githubStatusSchema,
} from "../agent.js";
import {
  appNameOf,
  BAD_APP_NAME,
  codeOf,
  type PanelApp,
  type PanelDeps,
  parseAnswer,
  readBody,
  SESSION_COOKIE,
  type Tools,
} from "./context.js";
import { createWindowLimiter } from "./limits.js";
import { route } from "./scopes.js";

// GitHub connection. The browser posts the manifest to GitHub through a form page served here, and GitHub returns it to
// /github/callback?code=…&state=…. That request carries no session cookie (SameSite=Strict), so the SPA there sends code
// and state itself to /api/github/finish. Neither is ever logged.

const RETURN_PATH = "/github/callback";
const TICKET_MS = 5 * 60_000;
/** Refusals of `finish` that are audited per user; a link from outside can cause them many times. */
const REFUSAL_LIMIT = 5;
const REFUSAL_WINDOW_MS = 60_000;
/** The only page with this CSP: its form goes to GitHub, and nothing else may be loaded. */
const FORM_CSP =
  "default-src 'none'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'";

/** Name of a GitHub account or organization. */
const OWNER_RE = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const startSchema = z.object({ owner: z.string().regex(OWNER_RE).nullish() });
/** `code` and `state`: long enough to always be masked in error messages (context.ts maskSecrets). */
const secretSchema = z.string().regex(/^[!-~]{16,256}$/);
const finishSchema = z.object({ code: secretSchema, state: secretSchema });
const setupSchema = z.object({
  repo: z.number().int().positive(),
  /** The app gets files of its own beside other apps; `watch` = what in the repository deploys it. */
  separate: z.boolean().optional(),
  watch: z.array(z.string().max(300)).max(50).optional(),
});

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ESCAPES[char] as string);

/** `body` must already be escaped. No styles or scripts: the CSP of the form page forbids both. */
const htmlPage = (body: string) => `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Hubungkan GitHub</title>
</head>
<body>
<main>
<h1>Hubungkan GitHub</h1>
${body}
</main>
</body>
</html>
`;

const formPage = (action: string, manifest: string) =>
  htmlPage(`<p>Anda akan membuka GitHub untuk membuat GitHub App milik Anda sendiri. Kunci App tersebut hanya disimpan di server ini.</p>
<form method="post" action="${escapeHtml(action)}">
<input type="hidden" name="manifest" value="${escapeHtml(manifest)}">
<button type="submit">Lanjutkan ke GitHub</button>
</form>`);

const EXPIRED_PAGE = htmlPage(
  `<p>Halaman ini sudah digunakan, sudah kedaluwarsa, atau dibuka dari sesi lain.</p>
<p><a href="/connections/github">Kembali ke Sambungan</a></p>`,
);

type Ticket = {
  session: string;
  /** null = not known, so the page is refused. */
  space: string | null;
  expiresAt: number;
  action: string;
  manifest: string;
};

/** Tickets for the form page. Only in memory, as they hold the real `state`: after a restart the user starts again. */
export function createTickets(now: () => number) {
  const tickets = new Map<string, Ticket>();
  const discard = (unwanted: (ticket: Ticket) => boolean) => {
    for (const [id, ticket] of tickets) if (unwanted(ticket)) tickets.delete(id);
  };
  const expired = (ticket: Ticket) => ticket.expiresAt <= now();
  const drop = (session: string) => discard((ticket) => ticket.session === session);

  return {
    /** One ticket per session: the older one holds a `state` that the engine no longer accepts. */
    create(session: string, action: string, manifest: string, space: string | null = null): string {
      discard(expired);
      drop(session);
      const id = randomBytes(32).toString("base64url");
      tickets.set(id, { session, space, expiresAt: now() + TICKET_MS, action, manifest });
      return id;
    },
    /** The ticket of this session, usable once. Another session does not use it up. */
    take(id: string, session: string): Ticket | null {
      discard(expired);
      const ticket = tickets.get(id);
      if (ticket === undefined || ticket.session !== session) return null;
      tickets.delete(id);
      return ticket;
    },
    /** The session ended. */
    drop,
    /** Someone left this space; the others simply start again. */
    dropSpace: (space: string) => discard((ticket) => ticket.space === space),
    size: () => tickets.size,
  };
}

export function mountGithub(
  app: PanelApp,
  deps: PanelDeps,
  tools: Tools,
  tickets: ReturnType<typeof createTickets>,
): void {
  const { store } = deps;
  const { audit, agentCall, act, refuseCode, editableApp, startJob, connections, githubProgress } =
    tools;
  const refusals = createWindowLimiter({
    limit: REFUSAL_LIMIT,
    windowMs: REFUSAL_WINDOW_MS,
    now: deps.now,
  });

  route(app, "space", "POST", "/api/github/start", async (c) => {
    const body = await readBody(c);
    const parsed = startSchema.safeParse(body);
    if (!parsed.success)
      return c.json({ error: "Nama akun atau organisasi GitHub tidak valid." }, 400);
    const owner = parsed.data.owner ?? null;
    const denied = refuseCode(c, "github-start", owner, codeOf(body));
    if (denied) return denied;
    // `origin` was already matched with the door in use (app.ts sameOrigin); the Host header has no say in it.
    const returnUrl = `${c.get("origin")}${RETURN_PATH}`;
    const entry = { action: "github-start", target: owner };
    const answer = await act(c, entry, { op: "github-start", owner, returnUrl });
    const { action, manifest, state } = parseAnswer(githubStartSchema, answer);
    const session = c.get("sessionToken");
    store.rememberGithubState(session, state, c.get("space"));
    const form = new URL(action);
    form.searchParams.set("state", state);
    const ticket = tickets.create(session, form.href, JSON.stringify(manifest), c.get("space"));
    return c.json({ page: `/github/start/${ticket}` });
  });

  // Outside /api, so the session is checked here. Opened from the panel itself, which is why the cookie is sent.
  app.get("/github/start/:ticket", (c) => {
    c.header("Cache-Control", "no-store");
    const session = getCookie(c, SESSION_COOKIE) ?? "";
    const ticket = tickets.take(c.req.param("ticket"), session);
    const user = store.findSession(session);
    const own = user === null ? [] : store.membershipsOf(user.userId);
    if (ticket === null || ticket.space === null || !own.includes(ticket.space))
      return c.html(EXPIRED_PAGE, 410);
    c.set("csp", FORM_CSP);
    // With "no-referrer" the browser sends Origin: null to GitHub. All that is sent here is the address of the panel,
    // which is in the manifest too.
    c.set("referrerPolicy", "strict-origin");
    return c.html(formPage(ticket.action, ticket.manifest));
  });

  route(app, "self", "POST", "/api/github/finish", async (c) => {
    const parsed = finishSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Jawaban dari GitHub tidak lengkap." }, 400);
    const { code, state } = parsed.data;
    // Removed before the agent is called: two requests at the same time cannot use the same `state`.
    // The space is the one it was started in, whatever space the browser shows now.
    const space = store.takeGithubState(c.get("sessionToken"), state);
    if (space === null || !store.membershipsOf(c.get("user").id).includes(space)) {
      // Only refusals are limited: a valid `state` is always accepted.
      const key = String(c.get("user").id);
      if (refusals.blocked(key))
        return c.json({ error: "Terlalu banyak percobaan. Coba lagi dalam satu menit." }, 429);
      refusals.fail(key);
      const error =
        "Sambungan ini dimulai dari sesi lain, sudah selesai, atau sudah kedaluwarsa. Mulai lagi dari Sambungan › GitHub.";
      audit(c, "github-finish", null, false, error);
      return c.json({ error }, 403);
    }
    c.set("space", space);
    c.set("auditSpace", space);
    const entry = { action: "github-finish", target: null };
    const finish = act(c, entry, { op: "github-finish", code, state }, [space]);
    const answer = await finish.finally(connections.drop);
    // The result of the old connection test does not apply to the new App.
    tools.connectionTests.clear(c, "github");
    return c.json(parseAnswer(githubStatusSchema, answer));
  });

  route(app, "space", "GET", "/api/github", async (c) =>
    c.json(parseAnswer(githubStatusSchema, await connections.read(c, "github-status"))),
  );

  route(app, "space", "GET", "/api/github/repos", async (c) => {
    const repos = parseAnswer(githubReposSchema, await connections.read(c, "github-repos"));
    const sees = await tools.reachable(
      c,
      repos.flatMap(({ apps }) => apps),
    );
    return c.json(repos.map((repo) => ({ ...repo, apps: repo.apps.filter(sees) })));
  });

  route(app, "space", "GET", "/api/github/repos/:id", async (c) => {
    const id = c.req.param("id") ?? "";
    const repo = Number(id);
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(repo))
      return c.json({ error: "ID repositori tidak valid." }, 400);
    const answer = await agentCall(c, { op: "github-inspect", repo });
    return c.json(parseAnswer(githubInspectionSchema, answer));
  });

  route(app, "app", "POST", "/api/apps/:name/github", async (c) => {
    const { name, refused } = editableApp(c, c.req.param("name"));
    if (refused) return refused;
    const body = await readBody(c);
    const parsed = setupSchema.safeParse(body);
    // Passed on as it is, like /api/manifest/check: the manifest check of the engine reports unknown keys.
    const manifest = (body as { manifest?: unknown } | null)?.manifest;
    if (!parsed.success) {
      const wrong = parsed.error.issues[0]?.path[0];
      const error =
        wrong === "separate" || wrong === "watch"
          ? "Keterangan folder aplikasi tidak valid."
          : "ID repositori tidak valid.";
      return c.json({ error }, 400);
    }
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest))
      return c.json({ error: "Isi deploy.json harus berupa objek JSON." }, 400);
    const denied = refuseCode(c, "github-setup", name, codeOf(body));
    if (denied) return denied;
    const { repo, separate, watch } = parsed.data;
    const detail = `ID repositori ${repo}`;
    const job = await startJob(
      c,
      { detail },
      {
        type: "github-setup",
        name,
        args: {
          repo,
          manifest,
          ...(separate === undefined ? {} : { separate }),
          ...(watch === undefined ? {} : { watch }),
        },
      },
    ).finally(connections.drop);
    return c.json({ job });
  });

  route(app, "app", "GET", "/api/apps/:name/github", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const answer = await githubProgress(c, name, c.req.query("fresh") !== undefined);
    // The time of this server, so that the page can measure from `mergedAt` without the clock of the browser.
    const now = new Date(deps.now()).toISOString();
    return c.json({ ...parseAnswer(githubProgressSchema, answer), now });
  });
}
