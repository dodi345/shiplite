import { z } from "zod";
import { type AgentApp, appCertificatesSchema, isServiceType } from "../agent.js";
import {
  appNameOf,
  BAD_APP_NAME,
  codeOf,
  domainDns,
  domainDnsList,
  NO_APP,
  type PanelApp,
  type PanelContext,
  type PanelDeps,
  parseAnswer,
  type Restart,
  readBody,
  reservedNameProblem,
  type Tools,
} from "./context.js";
import { route } from "./scopes.js";

// Aplikasi: daftar, kunci deployment, hapus, variabel lingkungan, perintah, log, mulai ulang, dan rollback.

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORKER_RE = /^[a-z][a-z0-9-]{0,20}$/;
/** Bahasa atau framework (daftarnya di engine/lib/registry.js). */
const ORIGIN_RE = /^[a-z][a-z0-9-]{0,30}$/;
const MAX_ENV_NAMES = 200;
const MAX_ENV_BYTES = 32 * 1024;
const MAX_ENV_VALUE = 8192;
const MAX_COMMAND = 2000;
const PANEL_ENV = "Ubah di Sambungan › Notifikasi.";

/** Kolom aplikasi yang dibaca rute (dari operasi `list`/`status`). */
export type AppSummary = Pick<AgentApp, "name" | "type" | "port" | "health">;

const registerSchema = z.object({
  port: z.number().int().min(1024).max(65535).nullish(),
  /** false = jalur GitHub: nama dan port dipesan, kuncinya dibuat oleh `github-setup`. */
  key: z.boolean().optional(),
  /** Modes of the app's domains, stored with the same 2FA code. One domain may be sent without a list. */
  dns: z.union([domainDns.transform((dns) => [dns]), domainDnsList]).optional(),
  origin: z
    .object({
      language: z.string().regex(ORIGIN_RE).nullish(),
      framework: z.string().regex(ORIGIN_RE).nullish(),
      repo: z
        .object({
          id: z.number().int().positive(),
          fullName: z
            .string()
            .max(200)
            .regex(/^[\w.-]+\/[\w.-]+$/),
          /** The app gets files of its own beside other apps of the repository. */
          separate: z.boolean().optional(),
        })
        .nullish(),
    })
    .optional(),
});
/** Kunci deployment dan isian secret-nya. Aplikasi yang terikat ke repositori dijawab tanpa privateKey. */
export const deployKeySchema = z.object({
  name: z.string(),
  privateKey: z.string().optional(),
  hostKey: z.string().nullish(),
  host: z.string().nullish(),
  port: z.number().nullish(),
});
const removeSchema = z.object({
  confirm: z.string(),
  purge: z.boolean(),
  /** Hapus juga secret DEPLOY_* di repositori yang terikat. */
  removeSecrets: z.boolean().default(false),
});
const confirmSchema = z.object({ confirm: z.string() });
const commandSchema = z.object({
  command: z
    .string()
    .max(MAX_COMMAND)
    .refine((text) => text.trim() !== "" && !text.includes("\0")),
});

/** Teks audit untuk hasil mulai ulang setelah variabel berubah. */
export function restartText(restart: Restart): string {
  if (restart.skipped) return "dipakai pada deployment pertama";
  if (restart.ok) return "aplikasi sehat";
  return `mulai ulang gagal${restart.reverted ? ", nilai lama dikembalikan" : ""}: ${restart.error ?? "tidak ada keterangan"}`;
}

/** Nilai yang sah, atau pesan kesalahan yang hanya menyebut nama variabelnya. */
function parseValues(input: unknown): { values: Record<string, string> } | { problem: string } {
  const reserved = reservedNameProblem(input);
  if (reserved !== null) return { problem: reserved };
  const parsed = z.record(z.string(), z.string()).safeParse(input);
  if (!parsed.success) return { problem: "Setiap variabel harus berisi teks." };
  const entries = Object.entries(parsed.data);
  if (entries.length < 1 || entries.length > MAX_ENV_NAMES)
    return { problem: `Isi 1 sampai ${MAX_ENV_NAMES} variabel.` };
  let bytes = 0;
  for (const [key, value] of entries) {
    if (!ENV_KEY_RE.test(key))
      return {
        problem: "Nama variabel hanya boleh berisi huruf, angka, dan _, serta tidak diawali angka.",
      };
    if (/[\r\n\0]/.test(value)) return { problem: `${key}: nilai harus satu baris.` };
    if (value.length > MAX_ENV_VALUE)
      return { problem: `${key}: nilai paling panjang ${MAX_ENV_VALUE} karakter.` };
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
  }
  if (bytes > MAX_ENV_BYTES) return { problem: "Jumlah seluruh variabel paling besar 32 KB." };
  return { values: parsed.data };
}

export const withHealth = async <T extends AppSummary>(deps: PanelDeps, app: T) => ({
  ...app,
  healthCheck:
    isServiceType(app.type) && app.port !== null
      ? await deps.checkHealth(app.port, app.health ?? "/")
      : null,
});

export function mountApps(app: PanelApp, deps: PanelDeps, tools: Tools): void {
  const { audit, agentCall, act, refuseCode, refuseLocked, editableApp, startJob } = tools;

  route(app, "app", "POST", "/api/unlock", async (c) => {
    const body = await readBody(c);
    const { name, refused } = editableApp(c, (body as { app?: unknown } | null)?.app);
    if (refused) return refused;
    // The app is in the body, so the scope could not check it.
    if (!(await tools.reachApp(c, name))) return c.json({ error: NO_APP }, 404);
    const denied = refuseCode(c, "unlock", name, codeOf(body));
    if (denied) return denied;
    const until = deps.store.unlock(c.get("sessionToken"), name);
    audit(c, "unlock", name, true);
    return c.json({ until });
  });

  route(app, "space", "POST", "/api/manifest/check", async (c) => {
    // Diteruskan mentah (tanpa zod), supaya kunci yang aneh dilaporkan pemeriksa manifest dan tidak hilang di sini.
    const manifest = ((await readBody(c)) as { manifest?: unknown } | null)?.manifest;
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest))
      return c.json({ error: "Isi deploy.json harus berupa objek JSON." }, 400);
    return c.json(await agentCall(c, { op: "manifest-check", manifest }));
  });

  route(app, "space", "POST", "/api/apps", async (c) => {
    const body = await readBody(c);
    const { name, refused } = editableApp(c, (body as { name?: unknown } | null)?.name);
    if (refused) return refused;
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      const wrong = new Set(parsed.error.issues.map((issue) => issue.path[0]));
      const error = wrong.has("port")
        ? "Port harus bilangan bulat dari 1024 sampai 65535."
        : wrong.has("dns")
          ? "Domain atau modenya tidak valid."
          : "Keterangan asal aplikasi tidak valid.";
      return c.json({ error }, 400);
    }
    const { key, origin, dns } = parsed.data;
    const domains = dns?.map(({ domain }) => domain) ?? [];
    const foreign = tools.refuseForeignDomains(c, domains);
    if (foreign) return foreign;
    const denied = refuseCode(c, "app-register", name, codeOf(body));
    if (denied) return denied;
    const port = parsed.data.port ?? undefined;
    // Before registering: if this fails, no app and no key exist yet. A mode left without an app changes nothing.
    if (dns) await tools.setDomainModes(c, dns);
    const answer = await act(
      c,
      { action: "app-register", target: name },
      {
        op: "app-register",
        name,
        ...(port === undefined ? {} : { port }),
        ...(key === false ? { key } : {}),
        ...(origin === undefined ? {} : { origin }),
      },
    );
    deps.store.claimApp(name, c.get("space"), domains);
    deps.store.unlock(c.get("sessionToken"), name);
    const { privateKey, ...registered } = parseAnswer(deployKeySchema, answer);
    return c.json(key === false ? registered : { ...registered, privateKey });
  });

  route(app, "app", "POST", "/api/apps/:name/key", async (c) => {
    const { name, refused } = editableApp(c, c.req.param("name"));
    if (refused) return refused;
    const denied = refuseCode(c, "app-rotate-key", name, codeOf(await readBody(c)));
    if (denied) return denied;
    const entry = { action: "app-rotate-key", target: name };
    const answer = await act(c, entry, { op: "app-rotate-key", name });
    return c.json(parseAnswer(deployKeySchema, answer));
  });

  route(app, "app", "POST", "/api/apps/:name/remove", async (c) => {
    const { name, refused } = editableApp(c, c.req.param("name"));
    if (refused) return refused;
    const body = await readBody(c);
    const parsed = removeSchema.safeParse(body);
    if (!parsed.success || parsed.data.confirm !== name)
      return c.json({ error: "Ketik nama aplikasi untuk mengonfirmasi." }, 400);
    const denied = refuseCode(c, "app-remove", name, codeOf(body));
    if (denied) return denied;
    const { purge, removeSecrets } = parsed.data;
    const detail = [
      purge ? "beserta datanya" : "data disimpan",
      ...(removeSecrets ? ["secret di repositori dihapus"] : []),
    ].join(", ");
    // Hanya dikirim jika diminta: engine lama menolak argumen yang tidak dikenalnya.
    const args = { purge, ...(removeSecrets ? { removeSecrets } : {}) };
    const job = await startJob(c, { detail }, { type: "app-remove", name, args });
    return c.json({ job });
  });

  route(app, "app", "GET", "/api/apps/:name", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    return c.json(await withHealth(deps, await agentCall<AppSummary>(c, { op: "status", name })));
  });

  route(app, "app", "GET", "/api/apps/:name/certificates", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const answer = await agentCall(c, { op: "app-certificates", name });
    return c.json(parseAnswer(appCertificatesSchema, answer));
  });

  route(app, "app", "GET", "/api/apps/:name/build", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    return c.json(await tools.appBuild(c, name));
  });

  route(app, "app", "GET", "/api/apps/:name/logs", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const worker = c.req.query("worker") || undefined;
    if (worker !== undefined && !WORKER_RE.test(worker))
      return c.json({ error: "Nama worker tidak valid." }, 400);
    const wanted = Number(c.req.query("lines") ?? 200);
    const lines = Number.isInteger(wanted) ? wanted : 200;
    return c.json(
      await agentCall(c, { op: "logs", name, lines, ...(worker === undefined ? {} : { worker }) }),
    );
  });

  route(app, "app", "GET", "/api/apps/:name/env", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    return c.json(await agentCall(c, { op: "env-keys", name }));
  });

  /** Ubah variabel; agent yang memulai ulang aplikasi dan mengembalikan nilai lama jika gagal. */
  const changeEnv = async (
    c: PanelContext,
    action: "env-set" | "env-unset",
    name: string,
    keys: string[],
    request: Parameters<Tools["agentCall"]>[1],
  ) => {
    const names = keys.join(", ");
    let restart: Restart;
    try {
      restart = await tools.changeEnv(c, request);
    } catch (error) {
      audit(c, action, name, false, `${names}: ${error instanceof Error ? error.message : ""}`);
      throw error;
    }
    audit(c, action, name, restart.ok, `${names}: ${restartText(restart)}`);
    return c.json({ restart });
  };

  route(app, "app", "PUT", "/api/apps/:name/env", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    if (name === "panel") return c.json({ error: PANEL_ENV }, 400);
    const body = (await readBody(c)) as { values?: unknown } | null;
    const locked = refuseLocked(c, name);
    if (locked) return locked;
    const parsed = parseValues(body?.values);
    if ("problem" in parsed) return c.json({ error: parsed.problem }, 400);
    const { values } = parsed;
    return changeEnv(c, "env-set", name, Object.keys(values), { op: "env-set-many", name, values });
  });

  route(app, "app", "DELETE", "/api/apps/:name/env/:key", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    if (name === "panel") return c.json({ error: PANEL_ENV }, 400);
    const locked = refuseLocked(c, name);
    if (locked) return locked;
    const key = c.req.param("key") ?? "";
    if (!ENV_KEY_RE.test(key)) return c.json({ error: "Nama variabel tidak valid." }, 400);
    return changeEnv(c, "env-unset", name, [key], { op: "env-unset", name, key, restart: true });
  });

  route(app, "app", "POST", "/api/apps/:name/exec", async (c) => {
    const { name, refused } = editableApp(c, c.req.param("name"));
    if (refused) return refused;
    const parsed = commandSchema.safeParse(await readBody(c));
    const locked = refuseLocked(c, name);
    if (locked) return locked;
    if (!parsed.success)
      return c.json({ error: `Isi perintah, paling panjang ${MAX_COMMAND} karakter.` }, 400);
    const { command } = parsed.data;
    const args = { command };
    const job = await startJob(c, { detail: command }, { type: "app-exec", name, args });
    deps.store.rememberExecJob(c.get("sessionToken"), job.id, c.get("appSpace"));
    return c.json({ job });
  });

  route(app, "app", "POST", "/api/apps/:name/restart", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const entry = { action: "restart", target: name, mayStopPanel: name === "panel" };
    await act(c, entry, { op: "restart", name });
    return c.json({ ok: true });
  });

  route(app, "app", "POST", "/api/apps/:name/rollback", async (c) => {
    const name = appNameOf(c.req.param("name"));
    if (!name) return c.json({ error: BAD_APP_NAME }, 400);
    const parsed = confirmSchema.safeParse(await readBody(c));
    if (!parsed.success || parsed.data.confirm !== name)
      return c.json({ error: "Ketik nama aplikasi untuk mengonfirmasi." }, 400);
    const entry = { action: "rollback", target: name, mayStopPanel: name === "panel" };
    await act(c, entry, { op: "rollback", name });
    return c.json({ ok: true });
  });
}
