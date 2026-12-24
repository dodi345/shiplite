import { isIPv4 } from "node:net";
import { z } from "zod";
import {
  AgentError,
  type AgentRequest,
  domainCheckSchema,
  domainModes,
  panelDoorsSchema,
} from "../agent.js";
import { isValidDomain } from "../doors.js";
import {
  appNameOf,
  BAD_APP_NAME,
  codeOf,
  domainDnsList,
  NO_APP,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  parseAnswer,
  readBody,
  type Tools,
} from "./context.js";
import { route } from "./scopes.js";
import { parseStorage } from "./storage-fields.js";

// Domain (DNS), cadangan, runtime, dan pemeriksaan server.

const FILE_KEY_BYTES = 32;
const BAD_DOMAIN = "Domain tidak valid.";
const BAD_BACKUP = "Berkas cadangan atau kuncinya tidak valid.";

const dnsSetupSchema = z.object({
  token: z.string().trim().max(512).regex(/^\S+$/),
  originIp: z.string().trim().refine(isIPv4).nullish(),
});
const domainModeBody = z.object({ mode: domainModes });
const domainModesBody = z.object({ modes: domainDnsList });
const dnsOriginSchema = z.object({ confirm: z.literal("PINDAH"), force: z.boolean() });
/** base64url dari tepat 32 byte, dalam bentuk bakunya. */
export const fileKeySchema = z
  .string()
  .length(43)
  .refine((value) => {
    const bytes = Buffer.from(value, "base64url");
    return bytes.length === FILE_KEY_BYTES && bytes.toString("base64url") === value;
  });
const verifySchema = z.object({ key: z.string(), fileKey: fileKeySchema });
const restoreSchema = verifySchema.extend({ withEnv: z.boolean(), confirm: z.string() });
const runtimeSchema = z.object({
  action: z.enum(["add", "update", "remove"]),
  lang: z.enum(["node", "php", "python", "go"]),
  version: z.unknown().optional(),
});
/** Sama dengan engine (lib/runtime.js); Go tidak memiliki versi. */
const RUNTIMES = {
  node: { label: "Node", version: /^\d{1,3}$/, example: "24" },
  php: { label: "PHP", version: /^\d{1,3}\.\d{1,3}$/, example: "8.6" },
  python: { label: "Python", version: /^\d{1,3}\.\d{1,3}$/, example: "3.13" },
  go: null,
};
/** Python bawaan Ubuntu. */
const SYSTEM_PYTHON = "3.12";

/** Aturan yang sama dengan parseRuntime, updateRuntime, dan removeRuntime di engine; tests/infra.test.ts membandingkannya. */
function parseRuntime(body: unknown) {
  const parsed = runtimeSchema.safeParse(body);
  if (!parsed.success) return { error: "Aksi atau bahasa runtime tidak valid." };
  const { action, lang } = parsed.data;
  const version = parsed.data.version ?? null;
  const rule = RUNTIMES[lang];
  if (rule === null) {
    if (version !== null) return { error: "Go dipasang dan dihapus tanpa versi." };
    if (action === "update")
      return { error: "Go tidak memiliki runtime di server, sehingga tidak ada yang diperbarui." };
    return { action, args: { lang, version }, label: lang };
  }
  if (typeof version !== "string" || !rule.version.test(version))
    return { error: `Versi ${rule.label} tidak valid. Contoh: ${rule.example}.` };
  if (lang === "python" && action === "update")
    return { error: "Python diperbarui melalui apt di terminal server (sudo apt upgrade)." };
  if (lang === "python" && action === "remove" && version === SYSTEM_PYTHON)
    return { error: `Python ${version} adalah bawaan Ubuntu dan tidak dapat dihapus.` };
  return { action, args: { lang, version }, label: `${lang} ${version}` };
}

/** Berkas cadangan milik aplikasi ini (apps/<nama>/<waktu>.tar.gz.spb). */
const isBackupKey = (name: string, key: string) =>
  key.startsWith(`apps/${name}/`) && /^[A-Za-z0-9._/-]{1,200}$/.test(key) && !key.includes("..");

type Named = Record<string, unknown>;
const isList = (value: unknown): value is Named[] => Array.isArray(value);
const textsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
/** `null` = the entry names no app. */
const appOf = (entry: Named, field: string): string | null =>
  typeof entry[field] === "string" ? entry[field] : null;

/** Entries of `answer.<list>` and what they name; the agent decides the rest of their shape. */
function* namedApps(answer: Named): Generator<string> {
  const lists: [unknown, string][] = [
    [answer.apps, "name"],
    [answer.outside, "app"],
    [answer.manual, "app"],
    ...(isList(answer.zones) ? answer.zones.map((zone) => [zone.domains, "app"] as const) : []),
  ].map(([list, field]) => [list, String(field)]);
  for (const [list, field] of lists)
    if (isList(list))
      for (const entry of list) {
        const name = appOf(entry, field);
        if (name !== null) yield name;
      }
}

/** The same answer without entries about apps for which `sees` is false. */
function withoutForeign(answer: Named, sees: (app: string) => boolean): Named {
  const keep = (list: unknown, field: string) =>
    isList(list) ? list.filter((entry) => sees(appOf(entry, field) ?? "")) : list;
  const cut = { ...answer };
  for (const [key, field] of [
    ["apps", "name"],
    ["outside", "app"],
    ["manual", "app"],
  ] as const)
    if (key in cut) cut[key] = keep(cut[key], field);
  if (isList(cut.zones))
    cut.zones = cut.zones.map((zone) =>
      "domains" in zone ? { ...zone, domains: keep(zone.domains, "app") } : zone,
    );
  return cut;
}

/** What members see of `runtime-list`: which runtimes there are, and which of their own apps use them. */
export const runtimesSchema = z.object({
  installed: z.array(
    z.object({
      lang: z.string(),
      version: z.string().nullable(),
      full: z.string().nullable().default(null),
      apps: z.array(z.string()).default([]),
      latest: z.string().nullable().default(null),
    }),
  ),
  available: z.array(z.object({ lang: z.string(), version: z.string().nullable() })),
});

export function mountInfra(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { act, agentCall, refuseCode, editableApp, startJob, connections, connectionTests } = tools;

  /** The agent answers for one space only; what it says about other apps would be a mistake, and stops here. */
  const ownOnly = async (c: PanelContext, op: string) => {
    const answer = await agentCall<Named>(c, { op });
    return withoutForeign(answer, await tools.reachable(c, [...namedApps(answer)]));
  };
  /**
   * The address that a DNS record made by hand must have; every member may know it, but nothing else about the doors.
   * null = not known. The page is useful without it, so a failure here does not fail the page.
   */
  const serverIp = async (c: PanelContext): Promise<string | null> => {
    try {
      const doors = await agentCall(c, { op: "panel-doors" }, "*");
      return panelDoorsSchema.safeParse(doors).data?.ip ?? null;
    } catch (error) {
      if (error instanceof AgentError) return null;
      throw error;
    }
  };
  route(app, "space", "GET", "/api/dns", async (c) => {
    const [answer, ip] = await Promise.all([ownOnly(c, "dns-status"), serverIp(c)]);
    return c.json({ ...answer, serverIp: ip });
  });
  route(app, "space", "GET", "/api/backup", async (c) => c.json(await ownOnly(c, "backup-status")));
  route(app, "space", "GET", "/api/dns/origin", async (c) => {
    const answer = await agentCall<Named>(c, { op: "dns-origin-plan" });
    const moves = isList(answer.moves) ? answer.moves : [];
    const names = [...moves.flatMap((move) => textsOf(move.apps)), ...textsOf(answer.notHere)];
    const sees = await tools.reachable(c, names);
    const cut = { ...answer };
    if ("moves" in cut)
      cut.moves = moves.map((move) => ({ ...move, apps: textsOf(move.apps).filter(sees) }));
    if ("missingCertificates" in cut)
      cut.missingCertificates = textsOf(cut.missingCertificates).filter((domain) =>
        tools.seesDomain(c, domain),
      );
    if ("notHere" in cut) cut.notHere = textsOf(cut.notHere).filter(sees);
    return c.json(cut);
  });
  route(app, "manager", "GET", "/api/checks", async (c) =>
    c.json(await agentCall(c, { op: "checks" })),
  );
  route(app, "manager", "GET", "/api/version", async (c) =>
    c.json(await agentCall(c, { op: "version" })),
  );

  // Members need it to add an app; managers decide about the runtimes and see every app that uses them.
  route(app, "self", "GET", "/api/runtimes", async (c) => {
    const request = { op: "runtime-list" };
    if (tools.isManager(c)) return c.json(await agentCall(c, request, "*"));
    // The agent has one answer, for the server; members get it without the apps of others.
    const answer = parseAnswer(runtimesSchema, await agentCall(c, request, "*"));
    // An app that only its previous release needs is listed as "nama (sebelumnya)".
    const nameOf = (text: string) => text.split(" ")[0] ?? "";
    const names = answer.installed.flatMap(({ apps }) => apps.map(nameOf));
    const sees = await tools.reachable(c, names);
    const installed = answer.installed.map((runtime) => ({
      ...runtime,
      apps: runtime.apps.filter((text) => sees(nameOf(text))),
    }));
    return c.json({ ...answer, installed });
  });

  /** Pekerjaan untuk satu aplikasi (`app` di body) atau semuanya. */
  const jobForApps = async (c: PanelContext, type: "dns-sync" | "backup-now") => {
    const wanted = ((await readBody(c)) as { app?: unknown } | null)?.app ?? null;
    const name = appNameOf(wanted);
    if (wanted !== null && name === null) return c.json({ error: BAD_APP_NAME }, 400);
    if (name !== null && !(await tools.reachable(c, [name]))(name))
      return c.json({ error: NO_APP }, 404);
    return c.json({ job: await startJob(c, {}, { type, ...(name === null ? {} : { name }) }) });
  };
  route(app, "space", "POST", "/api/dns/sync", (c) => jobForApps(c, "dns-sync"));
  route(app, "space", "POST", "/api/backup/now", (c) => jobForApps(c, "backup-now"));

  route(app, "space", "POST", "/api/dns/setup", async (c) => {
    const body = await readBody(c);
    const parsed = dnsSetupSchema.safeParse(body);
    if (!parsed.success)
      return c.json({ error: "Isi token Cloudflare. Alamat server harus berupa IPv4." }, 400);
    const { token } = parsed.data;
    const originIp = parsed.data.originIp ?? null;
    const denied = refuseCode(c, "dns-setup", originIp, codeOf(body));
    if (denied) return denied;
    const request: AgentRequest = { op: "dns-setup", token };
    if (originIp !== null) request.originIp = originIp;
    const setup = act(c, { action: "dns-setup", target: originIp }, request);
    const answer = await setup.finally(connections.drop);
    // Engine menguji token sebelum menyimpannya.
    connectionTests.record(c, "cloudflare", true);
    return c.json(answer);
  });

  route(app, "space", "PUT", "/api/domains/:domain/mode", async (c) => {
    const domain = c.req.param("domain") ?? "";
    if (!isValidDomain(domain)) return c.json({ error: BAD_DOMAIN }, 400);
    const body = await readBody(c);
    const parsed = domainModeBody.safeParse(body);
    if (!parsed.success) return c.json({ error: "Mode domain harus auto atau manual." }, 400);
    const { mode } = parsed.data;
    const foreign = await tools.refuseDomains(c, [domain]);
    if (foreign) return foreign;
    const denied = refuseCode(c, "domain-mode", domain, codeOf(body));
    if (denied) return denied;
    return c.json(await tools.setDomainMode(c, { domain, mode }));
  });

  /** Modes of the domains of one app, with one code. */
  route(app, "space", "PUT", "/api/domains/modes", async (c) => {
    const body = await readBody(c);
    const parsed = domainModesBody.safeParse(body);
    if (!parsed.success) return c.json({ error: "Domain atau modenya tidak valid." }, 400);
    const { modes } = parsed.data;
    const domains = modes.map(({ domain }) => domain);
    // With `app`, one of the active space: domains it is going to have after its next deployment, which nobody has yet.
    const wanted = (body as { app?: unknown }).app;
    const name = appNameOf(wanted);
    if (wanted !== undefined && name === null) return c.json({ error: BAD_APP_NAME }, 400);
    if (name !== null && !(await tools.reachable(c, [name]))(name))
      return c.json({ error: NO_APP }, 404);
    const foreign =
      name === null
        ? await tools.refuseDomains(c, domains)
        : tools.refuseForeignDomains(c, domains);
    if (foreign) return foreign;
    const target = domains.join(", ");
    const denied = refuseCode(c, "domain-mode", target, codeOf(body));
    if (denied) return denied;
    // One at a time: a domain that the agent refuses must not be held for this app.
    for (const dns of modes) {
      await tools.setDomainMode(c, dns);
      if (name !== null) deps.store.declareDomains(name, [dns.domain]);
    }
    return c.json({ ok: true });
  });

  route(app, "space", "POST", "/api/domains/:domain/check", async (c) => {
    const domain = c.req.param("domain") ?? "";
    if (!isValidDomain(domain)) return c.json({ error: BAD_DOMAIN }, 400);
    // Only looks: also for a domain that is not in use yet.
    const foreign = tools.refuseForeignDomains(c, [domain]);
    if (foreign) return foreign;
    const answer = await agentCall(c, { op: "domain-check", domain });
    return c.json(parseAnswer(domainCheckSchema, answer));
  });

  route(app, "space", "POST", "/api/dns/origin", async (c) => {
    const body = await readBody(c);
    const parsed = dnsOriginSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Ketik PINDAH untuk mengonfirmasi." }, 400);
    const denied = refuseCode(c, "dns-origin", null, codeOf(body));
    if (denied) return denied;
    const { force } = parsed.data;
    const detail = force ? "termasuk yang belum siap di server ini" : null;
    return c.json({ job: await startJob(c, { detail }, { type: "dns-origin", args: { force } }) });
  });

  route(app, "app", "GET", "/api/backup/:name", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    return c.json(await agentCall(c, { op: "backup-list", name }));
  });

  route(app, "app", "GET", "/api/backup/:name/header", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const key = c.req.query("key") ?? "";
    if (!isBackupKey(name, key)) return c.json({ error: BAD_BACKUP }, 400);
    return c.json(await agentCall(c, { op: "backup-header", name, key }));
  });

  route(app, "app", "POST", "/api/backup/:name/verify", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const parsed = verifySchema.safeParse(await readBody(c));
    if (!parsed.success || !isBackupKey(name, parsed.data.key))
      return c.json({ error: BAD_BACKUP }, 400);
    const { key, fileKey } = parsed.data;
    const job = { type: "backup-verify", name, args: { key }, fileKey };
    return c.json({ job: await startJob(c, { detail: key }, job) });
  });

  route(app, "app", "POST", "/api/backup/:name/restore", async (c) => {
    const { name, refused } = editableApp(c, c.req.param("name"));
    if (refused) return refused;
    const body = await readBody(c);
    const parsed = restoreSchema.safeParse(body);
    if (!parsed.success || !isBackupKey(name, parsed.data.key))
      return c.json({ error: BAD_BACKUP }, 400);
    const { key, fileKey, withEnv, confirm } = parsed.data;
    if (confirm !== name) return c.json({ error: "Ketik nama aplikasi untuk mengonfirmasi." }, 400);
    const denied = refuseCode(c, "backup-restore", name, codeOf(body));
    if (denied) return denied;
    const job = { type: "backup-restore", name, args: { key, withEnv }, fileKey };
    const detail = withEnv ? `${key}, dengan .env` : key;
    return c.json({ job: await startJob(c, { detail }, job) });
  });

  route(app, "space", "PUT", "/api/backup/storage", async (c) => {
    const body = await readBody(c);
    const parsed = parseStorage(body);
    if ("problem" in parsed) return c.json({ error: parsed.problem }, 400);
    const { storage, publicKey } = parsed;
    const denied = refuseCode(c, "backup-setup", storage.bucket, codeOf(body));
    if (denied) return denied;
    const entry = { action: "backup-setup", target: storage.bucket };
    const setup = act(c, entry, { op: "backup-setup", storage, publicKey });
    const answer = await setup.finally(connections.drop);
    // Engine menguji penyimpanan sebelum menyimpannya.
    connectionTests.record(c, "storage", true);
    return c.json(answer);
  });

  /** Active apps that this update restarts, per space; empty if the agent cannot tell. */
  const restartedApps = async (c: PanelContext, lang: string, version: unknown) => {
    const answers = [agentCall(c, { op: "runtime-list" }), tools.readSpaces(c)] as const;
    const [list, spaces] = await Promise.all(answers).catch((error) => {
      if (error instanceof AgentError) return [null, []] as const;
      throw error;
    });
    const { installed } = runtimesSchema.safeParse(list).data ?? { installed: [] };
    // An app that only its previous release needs is listed as "nama (sebelumnya)", so it does not match.
    const users = installed.find((one) => one.lang === lang && one.version === version)?.apps ?? [];
    // The apps of a frozen space are stopped and stay so.
    const active = spaces.filter(({ frozen }) => !frozen);
    const own = active.map(
      ({ id, apps }) =>
        [id, apps.map(({ name }) => name).filter((n) => users.includes(n))] as const,
    );
    return new Map(own.filter(([, names]) => names.length > 0));
  };

  route(app, "manager", "POST", "/api/runtimes", async (c) => {
    const runtime = parseRuntime(await readBody(c));
    if (runtime.error !== undefined) return c.json({ error: runtime.error }, 400);
    const { action, args, label } = runtime;
    // Memperbarui Node memulai ulang panel.
    const entry = { detail: label, mayStopPanel: action === "update" };
    const tells = action === "update" && deps.store.listSpaces().length > 1;
    const restarted = tells ? await restartedApps(c, args.lang, args.version) : new Map();
    const job = await startJob(c, entry, { type: `runtime-${action}`, args });
    if (restarted.size > 0) deps.alerts.runtimeUpdate?.(label, restarted);
    return c.json({ job });
  });
}
