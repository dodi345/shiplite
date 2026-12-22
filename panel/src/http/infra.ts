import { isIPv4 } from "node:net";
import { z } from "zod";
import { type AgentRequest, domainCheckSchema, domainModes } from "../agent.js";
import { isValidDomain } from "../doors.js";
import {
  appNameOf,
  BAD_APP_NAME,
  codeOf,
  domainDnsList,
  type PanelApp,
  type PanelContext,
  parseAnswer,
  readBody,
  type Tools,
} from "./context.js";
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
const fileKeySchema = z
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

export function mountInfra(app: PanelApp, tools: Tools): void {
  const { act, agentCall, refuseCode, editableApp, startJob, connections, connectionTests } = tools;
  const pass = (path: string, op: string) =>
    app.get(path, async (c) => c.json(await agentCall(c, { op })));

  pass("/api/dns", "dns-status");
  pass("/api/dns/origin", "dns-origin-plan");
  pass("/api/backup", "backup-status");
  pass("/api/runtimes", "runtime-list");
  pass("/api/checks", "checks");
  pass("/api/version", "version");

  /** Pekerjaan untuk satu aplikasi (`app` di body) atau semuanya. */
  const jobForApps = async (c: PanelContext, type: "dns-sync" | "backup-now") => {
    const wanted = ((await readBody(c)) as { app?: unknown } | null)?.app ?? null;
    const name = appNameOf(wanted);
    if (wanted !== null && name === null) return c.json({ error: BAD_APP_NAME }, 400);
    return c.json({ job: await startJob(c, {}, { type, ...(name === null ? {} : { name }) }) });
  };
  app.post("/api/dns/sync", (c) => jobForApps(c, "dns-sync"));
  app.post("/api/backup/now", (c) => jobForApps(c, "backup-now"));

  app.post("/api/dns/setup", async (c) => {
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
    connectionTests.record("cloudflare", true);
    return c.json(answer);
  });

  app.put("/api/domains/:domain/mode", async (c) => {
    const domain = c.req.param("domain");
    if (!isValidDomain(domain)) return c.json({ error: BAD_DOMAIN }, 400);
    const body = await readBody(c);
    const parsed = domainModeBody.safeParse(body);
    if (!parsed.success) return c.json({ error: "Mode domain harus auto atau manual." }, 400);
    const { mode } = parsed.data;
    const denied = refuseCode(c, "domain-mode", domain, codeOf(body));
    if (denied) return denied;
    return c.json(await tools.setDomainMode(c, { domain, mode }));
  });

  /** Modes of the domains of one app, with one code. */
  app.put("/api/domains/modes", async (c) => {
    const body = await readBody(c);
    const parsed = domainModesBody.safeParse(body);
    if (!parsed.success) return c.json({ error: "Domain atau modenya tidak valid." }, 400);
    const { modes } = parsed.data;
    const target = modes.map(({ domain }) => domain).join(", ");
    const denied = refuseCode(c, "domain-mode", target, codeOf(body));
    if (denied) return denied;
    await tools.setDomainModes(c, modes);
    return c.json({ ok: true });
  });

  app.post("/api/domains/:domain/check", async (c) => {
    const domain = c.req.param("domain");
    if (!isValidDomain(domain)) return c.json({ error: BAD_DOMAIN }, 400);
    const answer = await agentCall(c, { op: "domain-check", domain });
    return c.json(parseAnswer(domainCheckSchema, answer));
  });

  app.post("/api/dns/origin", async (c) => {
    const body = await readBody(c);
    const parsed = dnsOriginSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Ketik PINDAH untuk mengonfirmasi." }, 400);
    const denied = refuseCode(c, "dns-origin", null, codeOf(body));
    if (denied) return denied;
    const { force } = parsed.data;
    const detail = force ? "termasuk yang belum siap di server ini" : null;
    return c.json({ job: await startJob(c, { detail }, { type: "dns-origin", args: { force } }) });
  });

  app.get("/api/backup/:name", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    return c.json(await agentCall(c, { op: "backup-list", name }));
  });

  app.get("/api/backup/:name/header", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const key = c.req.query("key") ?? "";
    if (!isBackupKey(name, key)) return c.json({ error: BAD_BACKUP }, 400);
    return c.json(await agentCall(c, { op: "backup-header", name, key }));
  });

  app.post("/api/backup/:name/verify", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const parsed = verifySchema.safeParse(await readBody(c));
    if (!parsed.success || !isBackupKey(name, parsed.data.key))
      return c.json({ error: BAD_BACKUP }, 400);
    const { key, fileKey } = parsed.data;
    const job = { type: "backup-verify", name, args: { key }, fileKey };
    return c.json({ job: await startJob(c, { detail: key }, job) });
  });

  app.post("/api/backup/:name/restore", async (c) => {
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

  app.put("/api/backup/storage", async (c) => {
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
    connectionTests.record("storage", true);
    return c.json(answer);
  });

  app.post("/api/runtimes", async (c) => {
    const runtime = parseRuntime(await readBody(c));
    if (runtime.error !== undefined) return c.json({ error: runtime.error }, 400);
    const { action, args, label } = runtime;
    // Memperbarui Node memulai ulang panel.
    const entry = { detail: label, mayStopPanel: action === "update" };
    const job = await startJob(c, entry, { type: `runtime-${action}`, args });
    return c.json({ job });
  });
}
