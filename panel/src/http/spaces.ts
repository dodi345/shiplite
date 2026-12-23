import { z } from "zod";
import {
  AgentError,
  movePlanSchema,
  type RequestSpaces,
  type SpaceView,
  savedSpaceSchema,
  spaceUsageSchema,
} from "../agent.js";
import { USERNAME_RE } from "../auth/setup-code.js";
import { isValidDomain } from "../doors.js";
import { memberText } from "../monitor/messages.js";
import { MAIN_SPACE, type Role } from "../store.js";
import {
  BAD_USERNAME,
  codeOf,
  isNotFound,
  NO_SPACE,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  parseAnswer,
  Refused,
  readBody,
  type Tools,
  withoutPlaceholder,
} from "./context.js";
import type { createTickets } from "./github.js";
import { route } from "./scopes.js";

// Spaces, their members and quotas (managers), the usage of the active space, and moving an app to another space.
// Spaces and quotas are stored by the engine; roles and memberships only here.

const MAX_LIMIT_MB = 100_000_000;
const BAD_NAME = "Nama ruang terdiri dari 1–40 karakter.";
const MAIN_STAYS = "Ruang utama tidak dapat dibekukan atau dihapus.";
const NO_TARGET = "Pilih ruang tujuan.";
const NOT_FROZEN = "Pengelola hanya dapat memindahkan aplikasi dari ruang yang dibekukan.";
const LAST_OF_MAIN = "Anggota terakhir ruang utama tidak dapat dikeluarkan.";
const OTHERS_REMAIN = "Ruang ini masih memiliki anggota lain, jadi tidak dibekukan.";
const LAST_MANAGER = "Pengelola terakhir tidak dapat diturunkan.";
const BAD_LIMITS = "Jatah RAM dan disk harus berupa bilangan bulat dalam MB.";

const nameSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((text) => !/\p{Cc}/u.test(text)),
});
const megabytes = z.number().int().min(1).max(MAX_LIMIT_MB);
/** null = no limit. */
const limitsSchema = z.object({ memoryMb: megabytes, diskMb: megabytes }).nullable();
const limitsBySpace = z
  .record(z.string(), limitsSchema)
  .refine((limits) => Object.keys(limits).length > 0);
/** `limitsOf` = the quota of spaces that exist already, changed with the same code. */
const createSchema = z.object({
  limits: limitsSchema.optional(),
  limitsOf: limitsBySpace.optional(),
});
const allLimitsSchema = z.object({ limits: limitsBySpace });
const usernameSchema = z.string().regex(USERNAME_RE);
const memberSchema = z.object({
  username: usernameSchema,
  /** The role is of the account, not of one space. Not sent = "member" for a new account, unchanged for another. */
  role: z.enum(["manager", "member"]).optional(),
});
const roleSchema = z.object({ role: z.enum(["manager", "member"]), code: z.unknown() });
const domainSchema = z.object({
  domain: z.string().trim().toLowerCase().refine(isValidDomain),
});
const jobSchema = z.object({ withoutBackup: z.boolean().default(false) });

const ROLE_WORDS: Record<Role, string> = { manager: "pengelola server", member: "anggota" };

export function mountSpaces(
  app: PanelApp,
  deps: PanelDeps,
  tools: Tools,
  tickets: ReturnType<typeof createTickets>,
): void {
  const { store } = deps;
  const { act, agentCall, audit, editableApp, readSpaces, refuseCode, startJob } = tools;

  const findSpace = async (c: PanelContext): Promise<SpaceView> => {
    const space = (await readSpaces(c)).find(({ id }) => id === c.req.param("id"));
    if (space === undefined) throw new Refused(404, NO_SPACE);
    return space;
  };

  /** Quotas of several spaces. Call after refuseCode. */
  const setLimits = async (
    c: PanelContext,
    spaces: SpaceView[],
    limits: Record<string, z.infer<typeof limitsSchema>>,
  ): Promise<void> => {
    const target = spaces.map(({ name }) => name).join(", ");
    await act(c, { action: "space-limits", target }, { op: "space-limits", limits });
    // The activity of a space tells only about its own quota.
    for (const { id, name } of spaces)
      audit(c, "space-limits", name, true, limitText(limits[id] ?? null), undefined, id);
  };

  /**
   * Give someone access to a space: an account at once, a new name with a setup code. Call after refuseCode, without an
   * `await` since the role was checked.
   */
  const addMember = (
    c: PanelContext,
    { id, name }: { id: string; name: string },
    username: string,
    role?: Role,
  ) => {
    c.set("auditSpace", id);
    const user = store.findUser(username);
    if (user === null) {
      const grant = { role: role ?? "member", space: id };
      const setup = store.createSetupCode("add", username, "panel", grant);
      audit(c, "user-add", username, true);
      return { user: null, setup };
    }
    const now = role ?? user.role;
    if (!store.membershipsOf(user.id).includes(id)) {
      store.setMembership(user.id, id);
      audit(c, "space-member-add", user.username, true);
      deps.alerts.tell?.(
        [id],
        memberText(user.username, now === "manager", name, c.get("username")),
      );
    }
    if (now !== user.role) {
      store.setRole(user.id, now);
      audit(c, "user-role", user.username, true, ROLE_WORDS[now], undefined, null);
    }
    return { user: { id: user.id, username: user.username, role: now }, setup: null };
  };

  route(app, "space", "GET", "/api/usage", async (c) => {
    const answer = parseAnswer(spaceUsageSchema, await agentCall(c, { op: "space-usage" }));
    const usage = answer.find(({ space }) => space === c.get("space"));
    if (usage === undefined) throw new Refused(404, NO_SPACE);
    return c.json(usage);
  });

  route(app, "manager", "GET", "/api/spaces", async (c) => {
    const spaces = await readSpaces(c);
    // Without the figures the page still works: members and names matter more.
    const usage = await agentCall(c, { op: "space-usage" }).then(
      (answer) => spaceUsageSchema.safeParse(answer).data ?? [],
      (error) => {
        if (error instanceof AgentError) return [];
        throw error;
      },
    );
    const main = spaces.find(({ id }) => id === MAIN_SPACE);
    return c.json({
      server: main?.server ?? null,
      suggested: main?.suggested ?? null,
      spaces: spaces.map(({ server: _server, suggested: _suggested, ...space }) => ({
        ...space,
        members: store.membersOf(space.id),
        usage: usage.find((entry) => entry.space === space.id) ?? null,
      })),
      /** Accounts that see nothing until they are added to a space. */
      withoutSpace: store
        .listUsers()
        .filter(({ id }) => store.membershipsOf(id).length === 0)
        .map(({ id, username }) => ({ id, username, role: store.accessOf(id)?.role })),
    });
  });

  route(app, "manager", "POST", "/api/spaces", async (c) => {
    const body = await readBody(c);
    const named = nameSchema.safeParse(body);
    if (!named.success) return c.json({ error: BAD_NAME }, 400);
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: BAD_LIMITS }, 400);
    /** Its first member; not sent = nobody yet. */
    const member = (body as { member?: unknown }).member;
    if (member !== undefined && !usernameSchema.safeParse(member).success)
      return c.json({ error: BAD_USERNAME }, 400);
    const { name } = named.data;
    const { limits = null, limitsOf } = parsed.data;
    const others = Object.keys(limitsOf ?? {});
    const known = others.length === 0 ? [] : await readSpaces(c);
    const changed = known.filter(({ id }) => others.includes(id));
    if (changed.length !== others.length) return c.json({ error: NO_SPACE }, 404);
    const denied = refuseCode(c, "space-create", name, codeOf(body));
    if (denied) return denied;
    const entry = { action: "space-create", target: name };
    const answer = await act(c, entry, { op: "space-create", name, limits });
    const space = parseAnswer(savedSpaceSchema, answer);
    store.saveSpace(space);
    // The space is there now, so a refusal must not hide it: the quotas can be set again on its page.
    let limitsProblem: string | null = null;
    if (limitsOf !== undefined)
      try {
        await setLimits(c, changed, limitsOf);
      } catch (error) {
        if (!(error instanceof AgentError)) throw error;
        limitsProblem = error.message;
      }
    const added = member === undefined ? null : addMember(c, space, String(member));
    return c.json({ ...withoutPlaceholder(space), limitsProblem, member: added });
  });

  route(app, "manager", "PATCH", "/api/spaces/:id", async (c) => {
    const body = await readBody(c);
    const parsed = nameSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: BAD_NAME }, 400);
    const { name } = parsed.data;
    const { id } = await findSpace(c);
    c.set("auditSpace", id);
    const denied = refuseCode(c, "space-update", name, codeOf(body));
    if (denied) return denied;
    const entry = { action: "space-update", target: name };
    const space = parseAnswer(
      savedSpaceSchema,
      await act(c, entry, { op: "space-update", space: id, name }),
    );
    store.saveSpace(space);
    return c.json(withoutPlaceholder(space));
  });

  route(app, "manager", "PUT", "/api/spaces/limits", async (c) => {
    const body = await readBody(c);
    const parsed = allLimitsSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: BAD_LIMITS }, 400);
    const { limits } = parsed.data;
    const spaces = await readSpaces(c);
    const known = spaces.filter(({ id }) => Object.hasOwn(limits, id));
    if (known.length !== Object.keys(limits).length) return c.json({ error: NO_SPACE }, 404);
    const target = known.map(({ name }) => name).join(", ");
    const denied = refuseCode(c, "space-limits", target, codeOf(body));
    if (denied) return denied;
    await setLimits(c, known, limits);
    return c.json({ ok: true });
  });

  route(app, "manager", "POST", "/api/spaces/:id/members", async (c) => {
    const body = await readBody(c);
    const parsed = memberSchema.safeParse(body);
    if (!parsed.success) {
      const badRole = parsed.error.issues.every(({ path }) => path[0] === "role");
      return c.json({ error: badRole ? "Peran tidak valid." : BAD_USERNAME }, 400);
    }
    const { username, role } = parsed.data;
    const space = await findSpace(c);
    // From here to the change there is no `await`: two requests cannot both pass the last check.
    const user = store.findUser(username);
    const demotes = user?.role === "manager" && role === "member";
    if (demotes && store.countManagers() <= 1) return c.json({ error: LAST_MANAGER }, 409);
    c.set("auditSpace", space.id);
    const denied = refuseCode(c, "space-member-add", username, codeOf(body));
    if (denied) return denied;
    return c.json(addMember(c, space, username, role));
  });

  route(app, "manager", "DELETE", "/api/spaces/:id/members/:userId", async (c) => {
    const body = await readBody(c);
    const { id, name } = await findSpace(c);
    /** The last member leaves: the space is frozen with the same code. */
    const freeze = (body as { freeze?: unknown } | null)?.freeze === true;
    if (freeze && id === MAIN_SPACE) return c.json({ error: MAIN_STAYS }, 409);
    // From here to the change, or to the start of the job, there is no `await`: nobody can join or leave in between.
    const members = store.membersOf(id);
    const member = members.find((user) => String(user.id) === c.req.param("userId"));
    if (member === undefined) return c.json({ error: "Anggota tidak ditemukan." }, 404);
    if (freeze && members.length > 1) return c.json({ error: OTHERS_REMAIN }, 409);
    if (id === MAIN_SPACE && members.length === 1) return c.json({ error: LAST_OF_MAIN }, 409);
    c.set("auditSpace", id);
    const denied = refuseCode(c, "space-member-remove", member.username, codeOf(body));
    if (denied) return denied;
    // First, so that a refusal changes nothing.
    const args = { space: id, withoutBackup: false };
    const job = freeze ? await startJob(c, { target: name }, { type: "space-freeze", args }) : null;
    store.removeMembership(member.id, id);
    tickets.dropSpace(id);
    audit(c, "space-member-remove", member.username, true);
    return c.json({ ok: true, job });
  });

  /** The role of an account, also of one that is in no space. */
  route(app, "manager", "PUT", "/api/users/:id/role", async (c) => {
    const parsed = roleSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Peran tidak valid." }, 400);
    const { role, code } = parsed.data;
    // From here to the change there is no `await`, as for the members of a space.
    const user = store.listUsers().find(({ id }) => String(id) === c.req.param("id"));
    if (user === undefined) return c.json({ error: "Pengguna tidak ditemukan." }, 404);
    const now = store.accessOf(user.id)?.role;
    if (now === "manager" && role === "member" && store.countManagers() <= 1)
      return c.json({ error: LAST_MANAGER }, 409);
    const denied = refuseCode(c, "user-role", user.username, codeOf({ code }));
    if (denied) return denied;
    if (now !== role) {
      store.setRole(user.id, role);
      audit(c, "user-role", user.username, true, ROLE_WORDS[role], undefined, null);
    }
    return c.json({ ok: true });
  });

  /** Let a space use a domain above or below one of another space. */
  route(app, "manager", "POST", "/api/spaces/:id/domains", async (c) => {
    const body = await readBody(c);
    const parsed = domainSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Nama domain tidak valid." }, 400);
    const { domain } = parsed.data;
    const { id } = await findSpace(c);
    c.set("auditSpace", id);
    const denied = refuseCode(c, "space-domain-allow", domain, codeOf(body));
    if (denied) return denied;
    const entry = { action: "space-domain-allow", target: domain };
    await act(c, entry, { op: "space-domain-allow", domain, space: id });
    return c.json({ domain });
  });

  /** Withdraw that again. The agent refuses while the space still uses the domain. */
  route(app, "manager", "DELETE", "/api/spaces/:id/domains/:domain", async (c) => {
    const parsed = domainSchema.safeParse({ domain: c.req.param("domain") });
    if (!parsed.success) return c.json({ error: "Nama domain tidak valid." }, 400);
    const { domain } = parsed.data;
    const body = await readBody(c);
    const { id } = await findSpace(c);
    c.set("auditSpace", id);
    const denied = refuseCode(c, "space-domain-disallow", domain, codeOf(body));
    if (denied) return denied;
    const entry = { action: "space-domain-disallow", target: domain };
    await act(c, entry, { op: "space-domain-disallow", domain, space: id });
    return c.json({ ok: true });
  });

  /** Freeze, unfreeze or remove: a job that the manager follows. */
  const spaceJob = (action: "freeze" | "unfreeze" | "remove") =>
    route(app, "manager", "POST", `/api/spaces/:id/${action}`, async (c) => {
      const type = `space-${action}`;
      const body = await readBody(c);
      const parsed = jobSchema.safeParse(body);
      if (!parsed.success) return c.json({ error: "Pilihan cadangan tidak valid." }, 400);
      const space = await findSpace(c);
      if (space.id === MAIN_SPACE) return c.json({ error: MAIN_STAYS }, 409);
      if (action === "remove" && (body as { confirm?: unknown }).confirm !== space.name)
        return c.json({ error: "Ketik nama ruang untuk mengonfirmasi." }, 400);
      const withoutBackup = action === "remove" && parsed.data.withoutBackup;
      c.set("auditSpace", space.id);
      const denied = refuseCode(c, type, space.name, codeOf(body));
      if (denied) return denied;
      const entry = {
        target: space.name,
        detail: withoutBackup ? "tanpa cadangan terakhir" : null,
      };
      const args = { space: space.id, withoutBackup };
      return c.json({ job: await startJob(c, entry, { type, args }) });
    });
  spaceJob("freeze");
  spaceJob("unfreeze");
  spaceJob("remove");

  /** The spaces to ask with for moving this app; refused if the user may not move it there. */
  const spacesForMove = async (
    c: PanelContext,
    name: string,
    to: string,
  ): Promise<RequestSpaces> => {
    const from = c.get("appSpace");
    // Now, not when the request came in: its body has been waited for since.
    const own = store.accessOf(c.get("user").id)?.spaces ?? [];
    // Someone who is in both spaces moves it themselves; a manager may only empty a frozen space.
    const asMember = from !== undefined && own.includes(from) && own.includes(to);
    if (from === to) {
      // An interrupted move left the app there already. Only the agent knows, and where it came from.
      if (!tools.isManager(c)) return own;
      const inBoth = async () => {
        try {
          await agentCall(c, { op: "space-move-plan", name, to }, own);
          return true;
        } catch (error) {
          return !isNotFound(error);
        }
      };
      if (asMember && (await inBoth())) return own;
      c.set("asManager", true);
      return "*";
    }
    if (asMember) return own;
    if (!tools.isManager(c)) throw new Refused(404, NO_SPACE);
    // Checked again with the code, also for a manager who is a member of the space it leaves.
    c.set("asManager", true);
    const spaces = await readSpaces(c);
    if (!spaces.some(({ id }) => id === to)) throw new Refused(404, NO_SPACE);
    if (spaces.find(({ id }) => id === from)?.frozen !== true) throw new Refused(409, NOT_FROZEN);
    return "*";
  };

  /** What a move will change, to read before agreeing to it. */
  route(app, "app", "GET", "/api/apps/:name/move-plan", async (c) => {
    const { name, refused } = editableApp(c, c.req.param("name"));
    if (refused) return refused;
    const to = c.req.query("to");
    if (!to) return c.json({ error: NO_TARGET }, 400);
    const spaces = await spacesForMove(c, name, to);
    const answer = await agentCall(c, { op: "space-move-plan", name, to }, spaces);
    return c.json(parseAnswer(movePlanSchema, answer));
  });

  route(app, "app", "POST", "/api/apps/:name/move", async (c) => {
    const { name, refused } = editableApp(c, c.req.param("name"));
    if (refused) return refused;
    const body = await readBody(c);
    const to = (body as { to?: unknown } | null)?.to;
    if (typeof to !== "string" || to === "") return c.json({ error: NO_TARGET }, 400);
    const spaces = await spacesForMove(c, name, to);
    const denied = refuseCode(c, "app-move", name, codeOf(body));
    if (denied) return denied;
    // The name of the other space is not in the entry: members of this one may not know it.
    const job = await startJob(c, {}, { type: "app-move", name, args: { to } }, spaces);
    if (to !== c.get("appSpace")) audit(c, "app-move", name, true, null, undefined, to);
    return c.json({ job });
  });
}

const limitText = (limits: { memoryMb: number; diskMb: number } | null): string =>
  limits === null ? "tanpa batas" : `RAM ${limits.memoryMb} MB, disk ${limits.diskMb} MB`;
