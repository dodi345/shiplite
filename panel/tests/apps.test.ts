import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentError, type AgentRequest } from "../src/agent.js";
import { jobView, makePanel, type Panel } from "./panel.js";

const FILE_KEY = randomBytes(32).toString("base64url");
const BACKUP_KEY = "apps/tools/2026-12-20T20-00-03Z.tar.gz.spb";
const STORAGE = {
  endpoint: "https://s3.example.com",
  bucket: "cadangan",
  accessKeyId: "AKIDCONTOH00000001",
  secretAccessKey: "SECRETaccessRAHASIA0001",
};
const PUBLIC_KEY = `spb-pub-${"A".repeat(43)}`;
const DNS_TOKEN = "token-cloudflare-rahasia";
const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY----- rahasia";
const LOCKED = {
  error: "Masukkan kode 2FA untuk membuka Variabel dan Perintah aplikasi ini.",
  locked: true,
};
const REGISTERED = {
  name: "baru",
  privateKey: PRIVATE_KEY,
  hostKey: "ssh-ed25519 AAAA",
  host: "203.0.113.10",
  port: 4500,
};

/** Agent palsu yang menerima setiap operasi. */
function acceptAll(panel: Panel) {
  Object.assign(panel.state.answers, {
    "app-register": REGISTERED,
    "app-rotate-key": { ...REGISTERED, name: "tools" },
    "job-start": (request: { type: string; name?: string }) =>
      jobView({ type: request.type, target: request.name ?? null }),
    "env-set-many": { saved: ["A"], restart: { ok: true } },
    "env-unset": { key: "A", restart: { ok: true } },
    "dns-setup": { zones: [{ name: "example.com", status: "active" }], originIp: "203.0.113.10" },
    "backup-setup": { ok: true },
    "github-start": {
      action: "https://github.com/settings/apps/new",
      manifest: {},
      state: "state-rahasia-0123456789",
    },
    "github-disconnect": { settingsUrl: null },
    "dns-disconnect": { ok: true, affected: [] },
    "backup-disconnect": { ok: true },
    "domain-mode": { domain: "toko.example.com", mode: "manual" },
  });
}

type CodeRoute = {
  method: string;
  path: string;
  body: Record<string, unknown>;
  /** Isian yang salah di kolom lain; kode tidak boleh ikut terpakai. */
  bad: Record<string, unknown>;
  action: string;
  /** null = tidak lewat agent. */
  op: string | null;
};

const CODE_ROUTES: CodeRoute[] = [
  {
    method: "POST",
    path: "/api/unlock",
    body: { app: "tools" },
    bad: { app: "Bukan Nama" },
    action: "unlock",
    op: null,
  },
  {
    method: "POST",
    path: "/api/apps",
    body: { name: "baru", port: 4500 },
    bad: { port: "4500" },
    action: "app-register",
    op: "app-register",
  },
  {
    method: "POST",
    path: "/api/apps/tools/key",
    body: {},
    bad: {},
    action: "app-rotate-key",
    op: "app-rotate-key",
  },
  {
    method: "POST",
    path: "/api/apps/tools/remove",
    body: { confirm: "tools", purge: true },
    bad: { confirm: "tool" },
    action: "app-remove",
    op: "job-start",
  },
  {
    method: "POST",
    path: "/api/dns/setup",
    body: { token: DNS_TOKEN, originIp: "203.0.113.10" },
    bad: { originIp: "bukan ip" },
    action: "dns-setup",
    op: "dns-setup",
  },
  {
    method: "POST",
    path: "/api/dns/origin",
    body: { confirm: "PINDAH", force: false },
    bad: { confirm: "pindah" },
    action: "dns-origin",
    op: "job-start",
  },
  {
    method: "POST",
    path: "/api/backup/tools/restore",
    body: { key: BACKUP_KEY, fileKey: FILE_KEY, withEnv: false, confirm: "tools" },
    bad: { confirm: "lain" },
    action: "backup-restore",
    op: "job-start",
  },
  {
    method: "PUT",
    path: "/api/backup/storage",
    body: { storage: STORAGE, publicKey: PUBLIC_KEY },
    bad: { storage: { ...STORAGE, bucket: "" } },
    action: "backup-setup",
    op: "backup-setup",
  },
  {
    method: "POST",
    path: "/api/users",
    body: { username: "budi" },
    bad: { username: "b" },
    action: "user-add",
    op: null,
  },
  {
    method: "POST",
    path: "/api/users/1/reset",
    body: {},
    bad: {},
    action: "user-reset",
    op: null,
  },
  {
    method: "DELETE",
    path: "/api/users/2",
    body: {},
    bad: {},
    action: "user-remove",
    op: null,
  },
  {
    method: "PUT",
    path: "/api/notifications",
    body: { values: { DAILY_SUMMARY_TIME: "07:30" } },
    bad: { values: { DAILY_SUMMARY_TIME: "25:00" } },
    action: "notifications",
    op: "env-set-many",
  },
  {
    method: "POST",
    path: "/api/github/start",
    body: { owner: "toko-budi" },
    bad: { owner: "toko/budi" },
    action: "github-start",
    op: "github-start",
  },
  {
    method: "POST",
    path: "/api/apps/tools/github",
    body: { repo: 42, manifest: { name: "tools" } },
    bad: { repo: -1 },
    action: "github-setup",
    op: "job-start",
  },
  {
    method: "DELETE",
    path: "/api/connections/github",
    body: {},
    bad: {},
    action: "github-disconnect",
    op: "github-disconnect",
  },
  {
    method: "DELETE",
    path: "/api/connections/cloudflare",
    body: {},
    bad: {},
    action: "dns-disconnect",
    op: "dns-disconnect",
  },
  {
    method: "DELETE",
    path: "/api/connections/storage",
    body: {},
    bad: {},
    action: "backup-disconnect",
    op: "backup-disconnect",
  },
  {
    method: "PUT",
    path: "/api/domains/toko.example.com/mode",
    body: { mode: "manual" },
    bad: { mode: "" },
    action: "domain-mode",
    op: "domain-mode",
  },
  {
    method: "PUT",
    path: "/api/domains/modes",
    body: { modes: [{ domain: "toko.example.com", mode: "manual" }] },
    bad: { modes: [{ domain: "toko", mode: "manual" }] },
    action: "domain-mode",
    op: "domain-mode",
  },
];

/** Panel dengan pengguna kedua (id 2), supaya rute hapus pengguna punya sasaran. */
function readyPanel() {
  const panel = makePanel();
  panel.addUser("wati");
  acceptAll(panel);
  return panel;
}

describe("rute bersyarat kode 2FA", () => {
  it.each(CODE_ROUTES)(
    "$method $path: tanpa kode 400 dan kode salah 403, agent tidak dipanggil, dicatat di audit",
    async ({ method, path, body, action }) => {
      const panel = readyPanel();
      expect(await panel.send(method, path, body)).toEqual({
        status: 400,
        body: { error: "Kode 2FA terdiri dari 6 angka." },
      });
      const wrong = panel.wrongCode();
      expect(await panel.send(method, path, { ...body, code: wrong })).toEqual({
        status: 403,
        body: { error: "Kode 2FA salah." },
      });
      expect(panel.state.calls).toEqual([]);
      expect(panel.audits()).toMatchObject([
        { action, ok: false, username: "admin", detail: "Kode 2FA salah." },
        { action, ok: false, username: "admin", detail: "Kode 2FA terdiri dari 6 angka." },
      ]);
      expect(JSON.stringify(panel.audits())).not.toContain(wrong);
      expect(panel.store.isUnlocked(panel.token, "tools")).toBe(false);
      expect(panel.store.listUsers()).toHaveLength(2);
      expect(panel.store.db.prepare("SELECT * FROM setup_codes").all()).toEqual([]);
    },
  );

  it.each(CODE_ROUTES)(
    "$method $path: kode benar diterima, dan salah isi kolom lain tidak menghabiskan kode",
    async ({ method, path, body, bad, op, action }) => {
      const panel = readyPanel();
      const code = panel.code();
      if (Object.keys(bad).length > 0) {
        expect((await panel.send(method, path, { ...body, ...bad, code })).status).toBe(400);
        expect(panel.state.calls).toEqual([]);
        expect(panel.audits()).toEqual([]);
      }
      const ok = await panel.send(method, path, { ...body, code });
      expect(ok.status).toBe(path === "/api/notifications" ? 202 : 200);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(panel.ops()).toEqual(op === null ? [] : [op]);
      expect(panel.audits()).toMatchObject([{ action, ok: true }]);
      // Kode hanya sekali pakai, juga untuk aksi lain.
      expect((await panel.send("POST", "/api/unlock", { app: "tools", code })).status).toBe(403);
    },
  );

  it("gagal kelima mengakhiri sesi dan menghapus cookie", async () => {
    const panel = readyPanel();
    const attempt = () => panel.send("POST", "/api/apps/tools/key", { code: panel.wrongCode() });
    for (let i = 0; i < 4; i += 1) expect((await attempt()).status).toBe(403);
    expect((await attempt()).status).toBe(401);
    expect((await panel.send("GET", "/api/users")).status).toBe(401);
    expect(panel.state.calls).toEqual([]);
    expect(panel.audits("app-rotate-key")).toHaveLength(5);
  });

  it("nilai rahasia tidak ada di audit maupun jawaban, juga saat pesan galat agent mengulang seluruh permintaan", async () => {
    const secrets = [
      FILE_KEY,
      DNS_TOKEN,
      STORAGE.secretAccessKey,
      PRIVATE_KEY,
      "nilai-env-rahasia",
      "token-webhook",
    ];
    const values = { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/token-webhook" };
    for (const failing of [false, true]) {
      const panel = readyPanel();
      if (failing)
        for (const op of ["job-start", "dns-setup", "backup-setup", "app-register", "env-set-many"])
          panel.state.answers[op] = (request: AgentRequest) => {
            // Token webhook juga pernah muncul sendiri, tanpa URL-nya.
            const alone = request.name === "panel" ? "token-webhook" : "";
            throw new AgentError(`ditolak: ${JSON.stringify(request)} ${alone}`);
          };
      const answers: unknown[] = [];
      for (const route of CODE_ROUTES.filter((r) => r.action !== "user-remove")) {
        const body = route.action === "notifications" ? { values } : route.body;
        const res = await panel.send(route.method, route.path, { ...body, code: panel.code() });
        if (route.action !== "app-register" && route.action !== "app-rotate-key") answers.push(res);
      }
      const env = { values: { A: "nilai-env-rahasia" } };
      answers.push(await panel.send("PUT", "/api/apps/tools/env", env));
      answers.push(
        await panel.send("POST", "/api/backup/tools/verify", {
          key: BACKUP_KEY,
          fileKey: FILE_KEY,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      answers.push(await panel.send("GET", "/api/notifications"));
      const seen = JSON.stringify([
        answers,
        panel.store.db.prepare("SELECT * FROM audit").all(),
        panel.store.db.prepare("SELECT * FROM kv").all(),
      ]);
      for (const secret of secrets) expect(seen).not.toContain(secret);
      expect(seen.includes("ditolak: ")).toBe(failing);
      for (const action of ["env-set", "backup-verify", "dns-setup", "backup-setup"])
        expect(panel.audits(action)[0]).toMatchObject({ ok: !failing });
    }
  });
});

describe("mendaftar dan membuka aplikasi", () => {
  it("mendaftar mengembalikan kunci sekali dan membuka aplikasi itu saja; gagal mendaftar tidak membuka", async () => {
    const panel = readyPanel();
    panel.state.failures["app-register"] = "port 4500 sudah dipakai";
    const failed = await panel.send("POST", "/api/apps", {
      name: "baru",
      port: 4500,
      code: panel.code(),
    });
    expect(failed).toEqual({ status: 424, body: { error: "port 4500 sudah dipakai" } });
    expect(panel.store.isUnlocked(panel.token, "baru")).toBe(false);
    expect(panel.audits("app-register")[0]).toMatchObject({ target: "baru", ok: false });

    panel.state.failures = {};
    const ok = await panel.send("POST", "/api/apps", { name: "baru", code: panel.code() });
    expect(ok).toEqual({ status: 200, body: REGISTERED });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "app-register",
      name: "baru",
      spaces: ["main"],
      actor: "admin",
    });
    expect(panel.store.isUnlocked(panel.token, "baru")).toBe(true);
    expect(panel.store.isUnlocked(panel.token, "tools")).toBe(false);
  });

  it("registering with a domain stores its mode first, with the same code", async () => {
    const panel = readyPanel();
    const dns = { domain: "toko.example.com", mode: "manual" };
    const code = panel.code();
    for (const bad of [{ ...dns, domain: "toko" }, { ...dns, mode: "otomatis" }, "manual"])
      expect(await panel.send("POST", "/api/apps", { name: "baru", dns: bad, code })).toEqual({
        status: 400,
        body: { error: "Domain atau modenya tidak valid." },
      });
    expect(panel.state.calls).toEqual([]);

    expect(await panel.send("POST", "/api/apps", { name: "baru", dns, code })).toEqual({
      status: 200,
      body: REGISTERED,
    });
    expect(panel.state.calls).toEqual([
      { op: "domain-mode", ...dns, spaces: ["main"], actor: "admin" },
      { op: "app-register", name: "baru", spaces: ["main"], actor: "admin" },
    ]);
    expect(panel.audits("domain-mode")[0]).toMatchObject({ target: dns.domain, ok: true });
  });

  it("several domains of one app: every mode with the same code, before registering", async () => {
    const panel = readyPanel();
    const dns = [
      { domain: "toko.example.com", mode: "auto" },
      { domain: "toko.example.net", mode: "manual" },
    ];
    const code = panel.code();
    const twice = [dns[0], { domain: "toko.example.com", mode: "manual" }];
    const many = Array.from({ length: 11 }, (_, i) => ({
      domain: `d${i}.example.com`,
      mode: "auto",
    }));
    for (const bad of [[], twice, many, [dns[0], { domain: "toko", mode: "auto" }]])
      expect((await panel.send("POST", "/api/apps", { name: "baru", dns: bad, code })).status).toBe(
        400,
      );
    expect(panel.state.calls).toEqual([]);

    expect((await panel.send("POST", "/api/apps", { name: "baru", dns, code })).status).toBe(200);
    expect(panel.state.calls).toEqual([
      ...dns.map((mode) => ({ op: "domain-mode", ...mode, spaces: ["main"], actor: "admin" })),
      { op: "app-register", name: "baru", spaces: ["main"], actor: "admin" },
    ]);
    expect(panel.audits("domain-mode").map(({ target }) => target)).toEqual([
      "toko.example.net",
      "toko.example.com",
    ]);
  });

  it("the modes of several domains can be stored with one code", async () => {
    const panel = readyPanel();
    const modes = [
      { domain: "toko.example.com", mode: "auto" },
      { domain: "toko.example.net", mode: "manual" },
    ];
    const code = panel.code();
    expect((await panel.send("PUT", "/api/domains/modes", { modes: [], code })).status).toBe(400);
    expect(
      (await panel.send("PUT", "/api/domains/modes", { modes, code: panel.wrongCode() })).status,
    ).toBe(403);
    expect(panel.state.calls).toEqual([]);
    expect(await panel.send("PUT", "/api/domains/modes", { modes, code })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(panel.state.calls).toEqual(
      modes.map((mode) => ({ op: "domain-mode", ...mode, spaces: ["main"], actor: "admin" })),
    );
  });

  it("several modes: a refusal at the second domain is reported, and what came before it is audited", async () => {
    const panel = readyPanel();
    const modes = [
      { domain: "toko.example.com", mode: "auto" },
      { domain: "toko.example.net", mode: "auto" },
      { domain: "www.example.net", mode: "manual" },
    ];
    panel.state.answers["domain-mode"] = ({ domain, mode }: { domain: string; mode: string }) => {
      if (domain === "toko.example.net") throw new AgentError("zona tidak ada");
      return { domain, mode };
    };
    const code = panel.code();
    const refused = await panel.send("PUT", "/api/domains/modes", { modes, code });
    expect(refused).toEqual({ status: 424, body: { error: "zona tidak ada" } });
    expect(panel.state.calls.map(({ domain }) => domain)).toEqual([
      "toko.example.com",
      "toko.example.net",
    ]);
    expect(panel.audits("domain-mode")).toMatchObject([
      { target: "toko.example.net", ok: false },
      { target: "toko.example.com", ok: true },
    ]);
    // The code belongs to the first attempt, whatever came of it.
    expect((await panel.send("PUT", "/api/domains/modes", { modes, code })).status).toBe(403);
    expect(panel.state.calls).toHaveLength(2);
  });

  it("registering stops before the app exists if the mode cannot be stored", async () => {
    const panel = readyPanel();
    panel.state.failures["domain-mode"] = "mode DNS sedang diubah proses lain; coba lagi nanti";
    const dns = { domain: "toko.example.com", mode: "auto" };
    const res = await panel.send("POST", "/api/apps", { name: "baru", dns, code: panel.code() });
    expect(res.status).toBe(424);
    expect(panel.state.calls.map(({ op }) => op)).toEqual(["domain-mode"]);
  });

  it("mode stored, registration refused: the same request succeeds when repeated", async () => {
    const panel = readyPanel();
    const dns = { domain: "toko.example.com", mode: "manual" };
    const send = () =>
      panel.send("POST", "/api/apps", { name: "baru", port: 4500, dns, code: panel.code() });
    panel.state.failures["app-register"] = "port 4500 sudah dipakai";
    expect(await send()).toEqual({ status: 424, body: { error: "port 4500 sudah dipakai" } });
    expect(panel.store.isUnlocked(panel.token, "baru")).toBe(false);

    panel.state.failures = {};
    expect(await send()).toEqual({ status: 200, body: REGISTERED });
    const mode = { op: "domain-mode", ...dns, spaces: ["main"], actor: "admin" };
    const register = {
      op: "app-register",
      name: "baru",
      port: 4500,
      spaces: ["main"],
      actor: "admin",
    };
    expect(panel.state.calls).toEqual([mode, register, mode, register]);
    expect(panel.audits("app-register").map(({ ok }) => ok)).toEqual([true, false]);
    expect(panel.store.isUnlocked(panel.token, "baru")).toBe(true);
  });

  it("unlock: menjawab waktu berakhirnya, berlaku untuk satu aplikasi di sesi itu", async () => {
    const panel = readyPanel();
    const res = await panel.send("POST", "/api/unlock", { app: "tools", code: panel.code() });
    expect(res).toEqual({
      status: 200,
      body: { until: new Date(panel.state.now + 600_000).toISOString() },
    });
    const values = { values: { A: "1" } };
    expect((await panel.send("PUT", "/api/apps/tools/env", values)).status).toBe(200);
    expect((await panel.send("PUT", "/api/apps/words/env", values)).status).toBe(423);
    expect((await panel.send("PUT", "/api/apps/tools/env", values, panel.signIn())).status).toBe(
      423,
    );
    panel.state.now += 600_000;
    expect((await panel.send("PUT", "/api/apps/tools/env", values)).status).toBe(423);
  });

  it("aplikasi 'panel' ditolak sebelum kode diperiksa", async () => {
    const panel = readyPanel();
    const code = panel.code();
    for (const [method, path, body] of [
      ["POST", "/api/unlock", { app: "panel" }],
      ["POST", "/api/apps", { name: "panel" }],
      ["POST", "/api/apps/panel/key", {}],
      ["POST", "/api/apps/panel/remove", { confirm: "panel", purge: false }],
      ["POST", "/api/apps/panel/exec", { command: "id" }],
      [
        "POST",
        "/api/backup/panel/restore",
        { key: "apps/panel/x", fileKey: FILE_KEY, withEnv: false, confirm: "panel" },
      ],
    ] as const)
      expect(await panel.send(method, path, { ...body, code })).toEqual({
        status: 400,
        body: { error: "Aplikasi panel tidak dapat diubah dari sini." },
      });
    expect(panel.state.calls).toEqual([]);
    expect((await panel.send("POST", "/api/unlock", { app: "tools", code })).status).toBe(200);
  });

  it("manifest/check meneruskan manifest; bukan objek → 400", async () => {
    const panel = readyPanel();
    const answer = { problems: [], port: 4501, runtime: null };
    panel.state.answers["manifest-check"] = answer;
    const manifest = { name: "baru", type: "static", root: "." };
    expect(await panel.send("POST", "/api/manifest/check", { manifest })).toEqual({
      status: 200,
      body: answer,
    });
    expect(panel.state.calls).toEqual([
      { op: "manifest-check", manifest, spaces: ["main"], actor: "admin" },
    ]);
    for (const bad of ["x", null, [], 5])
      expect((await panel.send("POST", "/api/manifest/check", { manifest: bad })).status).toBe(400);

    // Kunci yang tidak dikenal harus sampai ke agent supaya dilaporkan, juga __proto__.
    const odd = JSON.parse('{"name": "baru", "__proto__": {"a": 1}}');
    await panel.send("POST", "/api/manifest/check", { manifest: odd });
    expect(JSON.stringify(panel.state.calls.at(-1)?.manifest)).toBe(JSON.stringify(odd));
  });

  it("hapus aplikasi: pekerjaan app-remove dengan pilihan purge", async () => {
    const panel = readyPanel();
    const res = await panel.send("POST", "/api/apps/tools/remove", {
      confirm: "tools",
      purge: false,
      code: panel.code(),
    });
    expect(res).toEqual({ status: 200, body: { job: jobView() } });
    expect(panel.state.calls).toEqual([
      {
        op: "job-start",
        type: "app-remove",
        name: "tools",
        args: { purge: false },
        spaces: ["main", "panel"],
        actor: "admin",
      },
    ]);
  });
});

describe("variabel lingkungan", () => {
  const unlocked = () => {
    const panel = readyPanel();
    panel.store.unlock(panel.token, "tools");
    return panel;
  };

  it("env dan exec: 423 { error, locked: true } sebelum dibuka", async () => {
    const panel = readyPanel();
    for (const [method, path, body] of [
      ["PUT", "/api/apps/tools/env", { values: { A: "1" } }],
      ["DELETE", "/api/apps/tools/env/A", {}],
      ["POST", "/api/apps/tools/exec", { command: "node cli.js" }],
    ] as const)
      expect(await panel.send(method, path, body)).toEqual({ status: 423, body: LOCKED });
    expect(panel.state.calls).toEqual([]);
  });

  it("PUT: satu env-set-many; jawaban dan audit tanpa nilai, audit menyebut nama", async () => {
    const panel = unlocked();
    const values = { TOKEN: "nilai-satu", KOSONG_: "" };
    const res = await panel.send("PUT", "/api/apps/tools/env", { values });
    expect(res).toEqual({ status: 200, body: { restart: { ok: true } } });
    expect(panel.state.calls).toEqual([
      { op: "env-set-many", name: "tools", values, spaces: ["main", "panel"], actor: "admin" },
    ]);
    expect(panel.audits()).toMatchObject([
      { action: "env-set", target: "tools", ok: true, detail: "TOKEN, KOSONG_: aplikasi sehat" },
    ]);
  });

  it("mulai ulang gagal atau dilewati dilaporkan apa adanya ke halaman dan audit", async () => {
    const panel = unlocked();
    const reverted = { ok: false, reverted: true, error: "tools tidak sehat" };
    panel.state.answers["env-unset"] = { key: "A", restart: reverted };
    expect((await panel.send("DELETE", "/api/apps/tools/env/A")).body).toEqual({
      restart: reverted,
    });
    expect(panel.state.calls.at(-1)).toEqual({
      op: "env-unset",
      name: "tools",
      key: "A",
      restart: true,
      spaces: ["main", "panel"],
      actor: "admin",
    });
    expect(panel.audits("env-unset")[0]).toMatchObject({
      ok: false,
      detail: "A: mulai ulang gagal, nilai lama dikembalikan: tools tidak sehat",
    });
    const skipped = { ok: true, skipped: true };
    panel.state.answers["env-set-many"] = { saved: ["A"], restart: skipped };
    const res = await panel.send("PUT", "/api/apps/tools/env", { values: { A: "1" } });
    expect(res.body).toEqual({ restart: skipped });
    expect(panel.audits("env-set")[0]).toMatchObject({
      ok: true,
      detail: "A: dipakai pada deployment pertama",
    });
  });

  it("nilai yang diulang di hasil mulai ulang disamarkan; nilai di bawah 6 karakter dibiarkan", async () => {
    const panel = unlocked();
    panel.state.answers["env-set-many"] = {
      saved: ["A", "B"],
      restart: {
        ok: false,
        reverted: true,
        error: "tools gagal: rahasia-panjang-sekali, port 45001",
      },
    };
    const values = { A: "rahasia-panjang", B: "rahasia-panjang-sekali", PORT: "45001" };
    const res = await panel.send("PUT", "/api/apps/tools/env", { values });
    const error = "tools gagal: <rahasia>, port 45001";
    expect(res.body).toEqual({ restart: { ok: false, reverted: true, error } });
    expect(panel.audits("env-set")[0]?.detail).toContain(error);
    expect(panel.audits("env-set")[0]?.detail).not.toContain("panjang");
  });

  it.each(["__proto__", "constructor", "prototype", "toString"])(
    "nama %s ditolak dengan jelas, tidak hilang diam-diam",
    async (name) => {
      const panel = unlocked();
      // JSON.parse membuat __proto__ sebagai kolom biasa, seperti isi permintaan sungguhan.
      const values = JSON.parse(`{"${name}": "x", "DAILY_SUMMARY_TIME": "07:00"}`);
      const refused = {
        status: 400,
        body: { error: `Nama variabel ${name} tidak dapat dipakai.` },
      };
      const code = panel.code();
      expect(await panel.send("PUT", "/api/apps/tools/env", { values })).toEqual(refused);
      expect(await panel.send("PUT", "/api/notifications", { values, code })).toEqual(refused);
      expect(
        await panel.send("POST", "/api/notifications/test", { channel: "discord", values }),
      ).toEqual(refused);
      expect(panel.state.calls).toEqual([]);
    },
  );

  it("isi yang tidak sah ditolak 400 tanpa memanggil agent; pesan menyebut nama, bukan nilainya", async () => {
    const panel = unlocked();
    const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`N${i}`, "x"]));
    const big = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`B${i}`, "x".repeat(8000)]),
    );
    const cases: [unknown, RegExp][] = [
      [{}, /1 sampai 200/],
      [many, /1 sampai 200/],
      [big, /32 KB/],
      [{ "1SALAH": "x" }, /Nama variabel/],
      [{ CATATAN: "baris-rahasia\nkedua" }, /^CATATAN: nilai harus satu baris/],
      [{ PANJANG: "x".repeat(8193) }, /^PANJANG: nilai/],
      [{ ANGKA: 5 }, /teks/],
      ["x", /teks/],
    ];
    for (const [values, message] of cases) {
      const res = await panel.send("PUT", "/api/apps/tools/env", { values });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(message);
      expect(res.body.error).not.toContain("baris-rahasia");
    }
    expect((await panel.send("DELETE", "/api/apps/tools/env/1SALAH")).status).toBe(400);
    expect(panel.state.calls).toEqual([]);
  });

  it("variabel panel hanya lewat Pengaturan; PUT per variabel sudah tidak ada", async () => {
    const panel = unlocked();
    panel.store.unlock(panel.token, "panel");
    const refused = { status: 400, body: { error: "Ubah di Sambungan › Notifikasi." } };
    expect(
      await panel.send("PUT", "/api/apps/panel/env", { values: { NODE_OPTIONS: "x" } }),
    ).toEqual(refused);
    expect(await panel.send("DELETE", "/api/apps/panel/env/TELEGRAM_CHAT_ID")).toEqual(refused);
    expect((await panel.send("PUT", "/api/apps/tools/env/A", { value: "x" })).status).toBe(404);
    expect(panel.state.calls).toEqual([]);
  });
});

describe("log, mulai ulang, dan rollback", () => {
  it("log: pilihan worker dan jumlah baris diteruskan; nama worker aneh ditolak", async () => {
    const panel = readyPanel();
    await panel.send("GET", "/api/apps/tools/logs?worker=antrean&lines=50");
    await panel.send("GET", "/api/apps/tools/logs");
    expect(panel.state.calls).toEqual([
      {
        op: "logs",
        name: "tools",
        lines: 50,
        worker: "antrean",
        spaces: ["main", "panel"],
        actor: "admin",
      },
      { op: "logs", name: "tools", lines: 200, spaces: ["main", "panel"], actor: "admin" },
    ]);
    expect((await panel.send("GET", "/api/apps/tools/logs?worker=../x")).status).toBe(400);
  });

  it("restart, rollback, dan pembaruan runtime yang dapat mematikan panel dicatat sebelum agent dipanggil", async () => {
    const panel = readyPanel();
    const during: Record<string, unknown[]> = {};
    const remember = (request: { op: string; type?: string }) => {
      during[request.type ?? request.op] = panel.audits().map((entry) => [entry.action, entry.ok]);
      return jobView({ type: request.type ?? "" });
    };
    for (const op of ["restart", "rollback", "job-start"]) panel.state.answers[op] = remember;
    await panel.send("POST", "/api/apps/panel/restart");
    expect(during.restart).toEqual([["restart", true]]);
    expect(panel.audits()).toHaveLength(1);
    await panel.send("POST", "/api/apps/panel/rollback", { confirm: "panel" });
    expect(during.rollback?.[0]).toEqual(["rollback", true]);
    await panel.send("POST", "/api/runtimes", { action: "update", lang: "node", version: "24" });
    expect(during["runtime-update"]?.[0]).toEqual(["runtime-update", true]);
    expect(panel.audits()).toHaveLength(3);

    // Aplikasi lain: hasilnya yang dicatat, seperti sebelumnya.
    await panel.send("POST", "/api/apps/tools/restart");
    expect(during.restart).toHaveLength(3);
    panel.state.failures.restart = "tidak sehat";
    await panel.send("POST", "/api/apps/panel/restart");
    expect(panel.audits().slice(0, 2)).toMatchObject([
      { action: "restart", target: "panel", ok: false, detail: "tidak sehat" },
      { action: "restart", target: "panel", ok: true },
    ]);
  });
});
